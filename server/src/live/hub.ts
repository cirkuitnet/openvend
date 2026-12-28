import {
  type LiveSize,
  type ServerLiveMessage,
  type ViewerEvent,
  type ViewerMessage,
  ViewerMessage as ViewerMessageSchema,
  type WorkerLiveMessage,
  WorkerLiveMessage as WorkerLiveMessageSchema,
} from '@openvend/contract';
import type { WebSocket } from 'ws';
import type { Database } from '../db/index.js';
import type { Account, Worker } from '../db/schema.js';
import { resolveAlerts } from '../inventory/alerts.js';
import { ASKED_FOR } from '../jobs/pacing.js';
import type { JobService } from '../jobs/service.js';

/** Long enough to switch apps on a phone for a login code, which drops the connection. */
const RECONNECT_GRACE_MS = 5 * 60_000;
const MAX_SESSION_MS = 30 * 60_000;
const PING_MS = 20_000;

interface WorkerLink {
  worker: Worker;
  socket: WebSocket;
  marketplaces: ReadonlySet<string>;
  session: SignIn | null;
}

interface SignIn {
  id: number;
  account: Account;
  userId: string;
  size: LiveSize;
  viewer: WebSocket | null;
  link: WorkerLink | null;
  live: boolean;
  notice: string | null;
  /** Ends the sign-in when nobody comes back to it. */
  abandoned: NodeJS.Timeout | null;
  expiry: NodeJS.Timeout;
}

/**
 * Joins the person signing in (a socket from the app) with the browser they sign in with (a
 * socket from a worker). Lives in memory: with several server processes, both sockets must
 * reach the same one.
 */
export class SignInHub {
  private readonly links = new Set<WorkerLink>();
  private readonly signIns = new Map<string, SignIn>();
  private nextId = 1;

  constructor(
    private readonly db: Database,
    private readonly jobs: JobService,
    private readonly graceMs = RECONNECT_GRACE_MS,
  ) {}

  // ---- the app's side ---------------------------------------------------------------------

  connectViewer(socket: WebSocket, account: Account, userId: string, size: LiveSize): void {
    // Already signed in (perhaps while the phone was away). A connected account's browser is
    // never shown: it is someone's logged-in session.
    if (account.status === 'connected') return finish(socket, { type: 'signed_in' });

    let s = this.signIns.get(account.id);
    if (s && s.userId !== userId) {
      return finish(socket, { type: 'failed', message: 'Someone else is signing in to this account right now.' });
    }
    if (s) {
      const old = s.viewer;
      s.viewer = socket;
      s.size = size;
      if (old) finish(old, { type: 'failed', message: 'The sign-in continues in another window.' });
      if (s.abandoned) clearTimeout(s.abandoned);
      s.abandoned = null;
      if (s.live && s.link) {
        send(s.link, { type: 'resize', session: s.id, size });
        send(s.link, { type: 'refresh', session: s.id });
      }
    } else {
      const created: SignIn = {
        id: this.nextId++,
        account,
        userId,
        size,
        viewer: socket,
        link: null,
        live: false,
        notice: null,
        abandoned: null,
        expiry: setTimeout(() => this.fail(created, 'This sign-in took too long. Start it again.'), MAX_SESSION_MS),
      };
      s = created;
      this.signIns.set(account.id, s);
    }
    const signIn = s;
    keepAlive(socket);
    socket.on('message', (data, isBinary) => {
      if (isBinary || signIn.viewer !== socket) return;
      const msg = parse(ViewerMessageSchema, data);
      if (msg) this.onViewerMessage(signIn, msg);
    });
    socket.on('close', () => {
      if (signIn.viewer !== socket) return;
      signIn.viewer = null;
      signIn.abandoned = setTimeout(() => this.end(signIn), this.graceMs);
    });
    this.tellStatus(signIn);
    if (signIn.notice) tell(signIn, { type: 'notice', message: signIn.notice });
    this.assign();
  }

  private onViewerMessage(s: SignIn, msg: ViewerMessage): void {
    if (msg.type === 'cancel') return this.end(s);
    if (msg.type === 'resize') s.size = { width: msg.width, height: msg.height };
    if (!s.link || !s.live) return;
    if (msg.type === 'resize') send(s.link, { type: 'resize', session: s.id, size: s.size });
    else if (msg.type === 'ack') send(s.link, { type: 'ack', session: s.id });
    else send(s.link, { type: 'input', session: s.id, input: msg.input });
  }

  // ---- the worker's side ------------------------------------------------------------------

  connectWorker(socket: WebSocket, worker: Worker): void {
    let link: WorkerLink | null = null;
    const seen = () =>
      void this.db
        .updateTable('worker')
        .set({ last_seen_at: new Date() })
        .where('id', '=', worker.id)
        .execute()
        .catch(() => {});
    keepAlive(socket, seen);
    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        if (link) this.onPicture(link, data as Buffer);
        return;
      }
      const msg = parse(WorkerLiveMessageSchema, data);
      if (!msg) return;
      if (msg.type === 'hello') {
        if (link) return;
        // The same worker again: its old connection just hasn't timed out yet.
        for (const l of this.links) {
          if (l.worker.id !== worker.id) continue;
          this.links.delete(l);
          l.socket.terminate();
        }
        link = { worker, socket, marketplaces: new Set(msg.marketplaces), session: null };
        this.links.add(link);
        seen();
        void this.forgetStale(link, msg.profiles).catch(() => {});
        this.assign();
      } else if (link) {
        void this.onWorkerMessage(link, msg);
      }
    });
    socket.on('close', () => {
      if (!link) return;
      this.links.delete(link);
      const s = link.session;
      link.session = null;
      if (!s) return;
      s.link = null;
      s.live = false;
      s.notice = null;
      this.tellStatus(s);
      this.assign();
    });
  }

  private onPicture(link: WorkerLink, data: Buffer): void {
    const s = link.session;
    // The tag keeps a picture still in flight from reaching whoever signs in next.
    if (!s?.viewer || !s.live || data.length < 8 || data.readUInt32BE(0) !== s.id) return;
    s.viewer.send(data.subarray(4), { binary: true });
  }

  private async onWorkerMessage(link: WorkerLink, msg: Exclude<WorkerLiveMessage, { type: 'hello' }>): Promise<void> {
    const s = link.session;
    if (!s || s.id !== msg.session) return;
    switch (msg.type) {
      case 'live':
        s.live = true;
        this.tellStatus(s);
        // The app may have changed size while the browser started.
        send(link, { type: 'resize', session: s.id, size: s.size });
        return;
      case 'notice':
        s.notice = msg.message;
        tell(s, { type: 'notice', message: msg.message });
        return;
      case 'field':
        tell(s, { type: 'field', field: msg.field, clicked: msg.clicked });
        return;
      case 'failed':
        return this.fail(s, msg.message);
      case 'signed_in': {
        try {
          await this.connected(s, link.worker, msg.externalUserId);
        } catch (err) {
          const taken = (err as { code?: string }).code === '23505';
          if (taken) send(link, { type: 'forget', accountId: s.account.id });
          return this.fail(
            s,
            taken ? 'You signed in as a user that is already connected here.' : "Couldn't save the sign-in. Try again.",
          );
        }
        return this.end(s, { type: 'signed_in' });
      }
    }
  }

  private async connected(s: SignIn, worker: Worker, externalUserId: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('marketplace_account')
        .set({
          status: 'connected',
          status_reason: null,
          external_user_id: externalUserId,
          worker_id: worker.id,
          updated_at: new Date(),
        })
        .where('id', '=', s.account.id)
        .execute();
      await resolveAlerts(trx, { kinds: ['auth_required', 'checkpoint'], accountId: s.account.id });
    });
    if (!(await this.jobs.importWaitsUntil(s.account.id))) {
      await this.jobs.enqueueForAccount(s.account.id, 'import_listings', { priority: ASKED_FOR });
    }
  }

  /** Browser profiles of accounts that are gone, or that moved to another worker. */
  private async forgetStale(link: WorkerLink, profiles: string[]): Promise<void> {
    if (!profiles.length) return;
    const rows = await this.db
      .selectFrom('marketplace_account')
      .select(['id', 'worker_id'])
      .where('id', 'in', profiles)
      .execute();
    const keep = new Set(rows.filter((r) => !r.worker_id || r.worker_id === link.worker.id).map((r) => r.id));
    for (const id of profiles) if (!keep.has(id)) send(link, { type: 'forget', accountId: id });
  }

  // ---- called by routes -------------------------------------------------------------------

  accountDeleted(accountId: string): void {
    const s = this.signIns.get(accountId);
    if (s) this.fail(s, 'This account was disconnected.');
    // Workers that are offline catch up from the profile list in their hello.
    for (const l of this.links) send(l, { type: 'forget', accountId });
  }

  workerRevoked(workerId: string): void {
    for (const l of this.links) if (l.worker.id === workerId) l.socket.close(4001, 'revoked');
  }

  /** End everything, so shutdown doesn't wait on timers. */
  close(): void {
    for (const s of [...this.signIns.values()]) this.fail(s, 'The server is restarting.');
  }

  // ---- internals --------------------------------------------------------------------------

  /** Give waiting sign-ins to idle workers, first come first served. */
  private assign(): void {
    for (const s of this.signIns.values()) {
      if (s.link) continue;
      const link = [...this.links].find(
        (l) =>
          !l.session &&
          l.marketplaces.has(s.account.marketplace) &&
          (!s.account.worker_id || s.account.worker_id === l.worker.id) &&
          (!l.worker.account_ids || l.worker.account_ids.includes(s.account.id)),
      );
      if (!link) continue;
      link.session = s;
      s.link = link;
      this.tellStatus(s);
      send(link, {
        type: 'open',
        session: s.id,
        accountId: s.account.id,
        marketplace: s.account.marketplace,
        externalUserId: s.account.external_user_id,
        size: s.size,
      });
    }
  }

  private tellStatus(s: SignIn): void {
    tell(s, { type: 'status', status: s.live ? 'live' : s.link ? 'starting' : 'waiting_for_worker' });
  }

  private fail(s: SignIn, message: string): void {
    this.end(s, { type: 'failed', message });
  }

  private end(s: SignIn, last?: ViewerEvent): void {
    if (this.signIns.get(s.account.id) !== s) return;
    this.signIns.delete(s.account.id);
    clearTimeout(s.expiry);
    if (s.abandoned) clearTimeout(s.abandoned);
    const viewer = s.viewer;
    s.viewer = null;
    if (viewer) last ? finish(viewer, last) : viewer.close(1000);
    if (s.link) {
      send(s.link, { type: 'close', session: s.id });
      s.link.session = null;
      s.link = null;
    }
    this.assign();
  }
}

function tell(s: SignIn, event: ViewerEvent): void {
  s.viewer?.send(JSON.stringify(event));
}

function finish(socket: WebSocket, event: ViewerEvent): void {
  socket.send(JSON.stringify(event));
  socket.close(1000);
}

function send(link: WorkerLink, msg: ServerLiveMessage): void {
  link.socket.send(JSON.stringify(msg));
}

function parse<T>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } }, data: unknown): T | null {
  try {
    const r = schema.safeParse(JSON.parse(String(data)));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

/** Notice dead connections (a phone that slept, a killed container) within two pings. */
function keepAlive(socket: WebSocket, onAlive?: () => void): void {
  let alive = true;
  socket.on('pong', () => {
    alive = true;
    onAlive?.();
  });
  const timer = setInterval(() => {
    if (!alive) return socket.terminate();
    alive = false;
    socket.ping();
  }, PING_MS);
  socket.on('close', () => clearInterval(timer));
  // Without a listener a protocol error would crash the process; `close` follows it.
  socket.on('error', () => {});
}
