import { ServerLiveMessage, type WorkerLiveMessage } from '@openvend/contract';
import WebSocket from 'ws';
import type { Browsers } from './browsers.js';
import { type Config, serverHeaders } from './config.js';
import { errorText, log } from './log.js';
import type { BrowserAdapter } from './marketplaces/adapter.js';
import { LiveSignIn } from './sign-in.js';

/** The server pings every 20 seconds. */
const SILENCE_MS = 60_000;

/** The standing connection to the server, over which people sign in. Reconnects forever. */
export class LiveLink {
  private socket: WebSocket | null = null;
  private active: { session: number; signIn: LiveSignIn } | null = null;
  private stopped = false;
  private retryMs = 1000;

  constructor(
    private readonly config: Config,
    private readonly browsers: Browsers,
    private readonly adapters: ReadonlyMap<string, BrowserAdapter>,
    /** Someone is waiting to sign in, and there is one browser: a job in progress should make way. */
    private readonly makeWay: () => void = () => {},
  ) {}

  /** Someone is signing in, or waiting for a browser to do so. */
  get busy(): boolean {
    return this.active !== null;
  }

  async start(): Promise<void> {
    while (!this.stopped) {
      try {
        await this.connect(await serverHeaders(this.config));
      } catch (err) {
        log(`no connection to ${this.config.serverUrl}: ${errorText(err)}`);
      }
      this.active?.signIn.abort();
      this.active = null;
      if (this.stopped) return;
      await new Promise((r) => setTimeout(r, this.retryMs));
      this.retryMs = Math.min(this.retryMs * 2, 30_000);
    }
  }

  stop(): void {
    this.stopped = true;
    this.active?.signIn.abort();
    this.socket?.close();
  }

  /** Resolves when an established connection ends. */
  private connect(headers: Record<string, string>): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`${this.config.serverUrl.replace(/^http/, 'ws')}/api/worker/live`, {
        headers,
        handshakeTimeout: 15_000,
      });
      this.socket = socket;
      let silence: NodeJS.Timeout;
      const heard = () => {
        clearTimeout(silence);
        silence = setTimeout(() => socket.terminate(), SILENCE_MS);
      };
      socket.on('open', async () => {
        log(`connected to ${this.config.serverUrl}`);
        this.retryMs = 1000;
        heard();
        const profiles = await this.browsers.profiles();
        this.send({ type: 'hello', marketplaces: [...this.adapters.keys()], profiles });
      });
      socket.on('ping', heard);
      socket.on('message', (data) => {
        const msg = ServerLiveMessage.safeParse(JSON.parse(String(data)));
        if (msg.success) this.onMessage(msg.data);
      });
      socket.on('unexpected-response', (_req, res) => {
        socket.terminate();
        const why: Record<number, string> = {
          401: 'the server does not accept this token',
          403: 'only one of the server and this worker is in dev mode (OPENVEND_MODE)',
        };
        reject(new Error(why[res.statusCode ?? 0] ?? `HTTP ${res.statusCode}`));
      });
      socket.on('error', reject);
      socket.on('close', () => {
        clearTimeout(silence);
        resolve();
      });
    });
  }

  private onMessage(msg: ServerLiveMessage): void {
    if (msg.type === 'forget') {
      this.browsers.forget(msg.accountId).catch((err: unknown) => log(`couldn't delete a profile: ${errorText(err)}`));
      return;
    }
    if (msg.type === 'open') {
      this.active?.signIn.abort();
      void this.signIn(msg);
      return;
    }
    if (this.active?.session !== msg.session) return;
    const { signIn } = this.active;
    switch (msg.type) {
      case 'input':
        return signIn.input(msg.input);
      case 'ack':
        return signIn.ack();
      case 'resize':
        return signIn.resize(msg.size);
      case 'refresh':
        return signIn.refresh();
      case 'close':
        signIn.abort();
        this.active = null;
    }
  }

  private async signIn(msg: Extract<ServerLiveMessage, { type: 'open' }>): Promise<void> {
    const { session } = msg;
    const adapter = this.adapters.get(msg.marketplace);
    if (!adapter) return this.send({ type: 'failed', session, message: "This worker can't use that marketplace." });
    const signIn = new LiveSignIn(
      adapter,
      {
        live: () => this.send({ type: 'live', session }),
        notice: (message) => this.send({ type: 'notice', session, message }),
        field: (field, clicked) => this.send({ type: 'field', session, field, clicked }),
        picture: (width, height, jpeg) => {
          const head = Buffer.alloc(8);
          head.writeUInt32BE(session, 0);
          head.writeUInt16BE(width, 4);
          head.writeUInt16BE(height, 6);
          if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(Buffer.concat([head, jpeg]));
        },
      },
      msg.externalUserId,
      msg.size,
    );
    const active = { session, signIn };
    this.active = active;
    this.makeWay();
    try {
      const user = await this.browsers.use(msg.accountId, (context) => signIn.run(context));
      // Only now, with the browser closed and the session on disk, can jobs use it.
      if (user) this.send({ type: 'signed_in', session, externalUserId: user });
      log(user ? `signed in to ${adapter.id}` : `sign-in to ${adapter.id} was cancelled`);
    } catch (err) {
      log(`sign-in to ${adapter.id} failed: ${errorText(err)}`);
      this.send({ type: 'failed', session, message: "The worker's browser had a problem. Try again." });
    } finally {
      if (this.active === active) this.active = null;
    }
  }

  private send(msg: WorkerLiveMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(msg));
  }
}
