import { mkdtemp, readFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ViewerMessage, WorkerLiveMessage } from '@openvend/contract';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { Services } from '../src/app.js';
import { hashToken, newToken } from '../src/lib/crypto.js';
import { bundledWorkerHash } from '../src/lib/bundled-worker.js';
import { SignInHub } from '../src/live/hub.js';
import { FetchMock, type TestDb, createTestDb, testApp, testServices } from './helpers.js';

let t: TestDb;
let s: Services;
let app: FastifyInstance;
let port: number;
let tokens: { sam: string; robin: string; bundled: string };
const sockets: Client[] = [];

/** A WebSocket that keeps what it receives, so tests can wait for the next message. */
class Client {
  readonly ws: WebSocket;
  private readonly inbox: (Record<string, unknown> | Buffer)[] = [];
  private wake: (() => void) | null = null;
  readonly closed: Promise<number>;
  readonly opened: Promise<number>;

  constructor(path: string, token: string, headers: Record<string, string> = {}) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/api${path}`, { headers: { authorization: `Bearer ${token}`, ...headers } });
    sockets.push(this);
    this.ws.on('message', (data, binary) => {
      this.inbox.push(binary ? (data as Buffer) : JSON.parse(String(data)));
      this.wake?.();
    });
    this.closed = new Promise((r) => this.ws.on('close', (code) => r(code)));
    this.opened = new Promise((r) => {
      this.ws.on('open', () => r(101));
      this.ws.on('unexpected-response', (_req, res) => r(res.statusCode!));
      this.ws.on('error', () => {});
    });
  }

  send(msg: ViewerMessage | WorkerLiveMessage | Record<string, unknown>) {
    this.ws.send(JSON.stringify(msg));
  }

  async next<T = { type: string; [key: string]: unknown }>(): Promise<T> {
    const deadline = Date.now() + 3000;
    while (!this.inbox.length) {
      if (Date.now() > deadline) throw new Error('no message arrived');
      await new Promise<void>((r) => {
        this.wake = r;
        setTimeout(r, 100);
      });
    }
    return this.inbox.shift() as T;
  }

  /** Nothing (more) arrives. */
  async quiet(ms = 150) {
    await new Promise((r) => setTimeout(r, ms));
    expect(this.inbox).toEqual([]);
  }
}

const viewer = (accountId: string, token = tokens.sam, headers = {}) =>
  new Client(`/accounts/${accountId}/sign-in?width=800&height=600`, token, headers);

async function worker(token = tokens.bundled, profiles: string[] = []) {
  const c = new Client('/worker/live', token);
  expect(await c.opened).toBe(101);
  c.send({ type: 'hello', marketplaces: ['facebook'], profiles });
  return c;
}

async function addAccount(label = "Robin's Facebook") {
  const r = await app.inject({
    method: 'POST',
    url: '/api/accounts',
    headers: { authorization: `Bearer ${tokens.sam}` },
    payload: { marketplace: 'facebook', label },
  });
  expect(r.json().status).toBe('needs_auth');
  return r.json().id as string;
}

const account = (id: string) => t.db.selectFrom('marketplace_account').selectAll().where('id', '=', id).executeTakeFirst();

beforeAll(async () => {
  t = await createTestDb();
  s = await testServices(t.db, new FetchMock().fetch);
  tokens = { sam: newToken('ovs'), robin: newToken('ovs'), bundled: newToken('ovw') };
  s.bundledWorkerHash = hashToken(tokens.bundled);
  s.signIns = new SignInHub(t.db, s.jobs, 300);
  ({ app } = await testApp(s));
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
  for (const name of ['sam', 'robin'] as const) {
    const u = await t.db
      .insertInto('app_user')
      .values({ email: `${name}@example.com`, name, password_hash: 'x', is_admin: name === 'sam' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await t.db
      .insertInto('session')
      .values({ user_id: u.id, token_hash: hashToken(tokens[name]), expires_at: new Date(Date.now() + 3600_000) })
      .execute();
  }
});
afterAll(async () => {
  await app.close();
  await t.drop();
});
beforeEach(async () => {
  await t.db.deleteFrom('marketplace_account').execute();
  await t.db.deleteFrom('worker').execute();
});
afterEach(async () => {
  for (const c of sockets.splice(0)) c.ws.terminate();
  // Let the hub see the closed sockets, and the grace period run out.
  await new Promise((r) => setTimeout(r, 400));
});

describe('live sign-in', () => {
  it('registers the built-in worker by itself and connects the account', async () => {
    const id = await addAccount();
    const v = viewer(id);
    expect(await v.next()).toEqual({ type: 'status', status: 'waiting_for_worker' });

    // No setup step: the worker shows up with the token from the shared volume.
    const w = await worker();
    expect(await v.next()).toEqual({ type: 'status', status: 'starting' });
    const open = await w.next();
    expect(open).toMatchObject({ type: 'open', accountId: id, marketplace: 'facebook', externalUserId: null, size: { width: 800, height: 600 } });
    const session = open.session as number;

    w.send({ type: 'live', session });
    expect(await v.next()).toEqual({ type: 'status', status: 'live' });
    expect(await w.next()).toMatchObject({ type: 'resize' });

    // Pictures go to the app without the session tag; one with a stale tag goes nowhere.
    const picture = (tag: number) => {
      const b = Buffer.alloc(11, 7);
      b.writeUInt32BE(tag, 0);
      return b;
    };
    w.ws.send(picture(session + 1));
    w.ws.send(picture(session));
    expect((await v.next<Buffer>()).length).toBe(7);
    await v.quiet();

    w.send({ type: 'field', session, field: 'password', clicked: true });
    expect(await v.next()).toEqual({ type: 'field', field: 'password', clicked: true });

    // Input goes to the worker; junk doesn't.
    v.send({ type: 'input', input: { type: 'text', text: 'robin@example.com' } });
    expect(await w.next()).toEqual({ type: 'input', session, input: { type: 'text', text: 'robin@example.com' } });
    v.send({ type: 'input', input: { type: 'key', key: 'F12' } } as Record<string, unknown>);
    v.send({ type: 'forget', accountId: id });
    await w.quiet();

    w.send({ type: 'signed_in', session, externalUserId: '1000123' });
    expect(await v.next()).toEqual({ type: 'signed_in' });
    const workers = await t.db.selectFrom('worker').selectAll().execute();
    expect(workers).toMatchObject([{ name: 'Built-in worker', kind: 'browser' }]);
    expect(workers[0]!.last_seen_at).not.toBeNull();
    expect(await account(id)).toMatchObject({ status: 'connected', external_user_id: '1000123', worker_id: workers[0]!.id });
    const jobs = await t.db.selectFrom('job').select('type').where('account_id', '=', id).execute();
    expect(jobs).toEqual([{ type: 'import_listings' }]);

    // From here on the browser is a logged-in session: nobody gets to watch it.
    const again = viewer(id, tokens.robin);
    expect(await again.next()).toEqual({ type: 'signed_in' });
    await again.closed;
  });

  it('survives a dropped connection, but not a cancelled one', async () => {
    const id = await addAccount();
    const w = await worker();
    const v = viewer(id);
    await v.next();
    await v.next();
    const { session } = await w.next<{ session: number }>();
    w.send({ type: 'live', session });
    await w.next();
    v.ws.terminate();
    await w.quiet(100);

    const back = viewer(id);
    expect(await back.next()).toEqual({ type: 'status', status: 'live' });
    expect([await w.next(), await w.next()].map((m) => m.type)).toEqual(['resize', 'refresh']);

    // Someone else can't join halfway.
    const other = viewer(id, tokens.robin);
    expect(await other.next()).toMatchObject({ type: 'failed' });

    back.send({ type: 'cancel' });
    expect(await w.next()).toEqual({ type: 'close', session });
    await back.closed;

    // Walking away ends it too, after the grace period.
    const gone = viewer(id);
    const reopened = await w.next<{ session: number }>();
    gone.ws.terminate();
    expect(await w.next()).toEqual({ type: 'close', session: reopened.session });
  });

  it('waits for the worker to come back, and keeps a second account in line', async () => {
    const [a, b] = [await addAccount('A'), await addAccount('B')];
    const w = await worker();
    const va = viewer(a);
    expect(await w.next()).toMatchObject({ type: 'open', accountId: a });
    const vb = viewer(b);
    expect(await vb.next()).toEqual({ type: 'status', status: 'waiting_for_worker' });
    va.send({ type: 'cancel' });
    expect((await w.next()).type).toBe('close');
    expect(await w.next()).toMatchObject({ type: 'open', accountId: b });
    expect(await vb.next()).toEqual({ type: 'status', status: 'starting' });

    w.ws.terminate();
    expect(await vb.next()).toEqual({ type: 'status', status: 'waiting_for_worker' });
    const w2 = await worker();
    expect(await w2.next()).toMatchObject({ type: 'open', accountId: b });
  });

  it('refuses a user that is already connected, and drops that login', async () => {
    const [a, b] = [await addAccount('A'), await addAccount('B')];
    await t.db.updateTable('marketplace_account').set({ external_user_id: '1', status: 'connected' }).where('id', '=', a).execute();
    const w = await worker();
    const v = viewer(b);
    const { session } = await w.next<{ session: number }>();
    w.send({ type: 'signed_in', session, externalUserId: '1' });
    let e = await v.next();
    while (e.type === 'status') e = await v.next();
    expect(e).toMatchObject({ type: 'failed', message: expect.stringContaining('already connected') });
    expect(await w.next()).toEqual({ type: 'forget', accountId: b });
    expect((await account(b))!.status).toBe('needs_auth');
  });

  it('needs a login, an existing account and the right origin', async () => {
    const id = await addAccount();
    expect(await viewer(id, 'ovs_nope').opened).toBe(401);
    expect(await viewer('00000000-0000-4000-8000-000000000000').opened).toBe(404);
    expect(await viewer(id, tokens.sam, { origin: 'https://evil.example' }).opened).toBe(403);
    expect(await viewer(id, tokens.sam, { origin: `http://127.0.0.1:${port}` }).opened).toBe(101);
    expect(await new Client('/worker/live', tokens.sam).opened).toBe(401);
    expect(await new Client('/worker/live', newToken('ovw')).opened).toBe(401);
  });
});

describe('a login lives on one worker', () => {
  async function connectedOn(token: string) {
    const id = await addAccount();
    const w = await worker(token);
    viewer(id);
    const { session } = await w.next<{ session: number }>();
    w.send({ type: 'signed_in', session, externalUserId: '1000123' });
    expect(await w.next()).toMatchObject({ type: 'close' });
    return { id, w };
  }
  const claim = (token: string) =>
    app.inject({
      method: 'POST',
      url: '/api/worker/jobs/claim',
      headers: { authorization: `Bearer ${token}` },
      payload: { capabilities: [{ marketplace: 'facebook', jobTypes: ['import_listings'] }] },
    });
  const sam = () => ({ authorization: `Bearer ${tokens.sam}` });

  it('only that worker gets the account\'s jobs, and removing it asks for a new sign-in', async () => {
    const { id, w } = await connectedOn(tokens.bundled);
    const other = (await app.inject({ method: 'POST', url: '/api/workers', headers: sam(), payload: { name: 'laptop', kind: 'browser' } })).json();
    expect((await claim(other.token)).statusCode).toBe(204);
    expect((await claim(tokens.bundled)).statusCode).toBe(200);

    const { worker_id } = (await account(id))!;
    await app.inject({ method: 'DELETE', url: `/api/workers/${worker_id}`, headers: sam() });
    expect(await w.closed).toBe(4001);
    expect(await account(id)).toMatchObject({ status: 'needs_auth', worker_id: null });
    // Removed means removed: the token on the volume doesn't bring it back.
    expect((await claim(tokens.bundled)).statusCode).toBe(401);
  });

  it('disconnecting an account deletes its login from the worker, now or when it returns', async () => {
    const { id, w } = await connectedOn(tokens.bundled);
    await app.inject({ method: 'DELETE', url: `/api/accounts/${id}`, headers: sam() });
    expect(await w.next()).toEqual({ type: 'forget', accountId: id });
    w.ws.terminate();

    const kept = await addAccount();
    const w2 = await worker(tokens.bundled, [id, kept]);
    expect(await w2.next()).toEqual({ type: 'forget', accountId: id });
    await w2.quiet();
  });
});

it('keeps the built-in worker\'s token across restarts', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'ov-token-')), 'sub', 'token');
  const first = await bundledWorkerHash(path);
  expect(hashToken((await readFile(path, 'utf8')).trim())).toBe(first);
  expect(await bundledWorkerHash(path)).toBe(first);
});

describe('waiting for work', () => {
  // Over a real connection: app.inject() can't show whether the server holds the request open.
  const claimRequest = (waitSeconds: number) => ({
    method: 'POST',
    headers: { authorization: `Bearer ${tokens.bundled}`, 'content-type': 'application/json' },
    body: JSON.stringify({ capabilities: [{ marketplace: 'facebook', jobTypes: ['import_listings'] }], waitSeconds }),
  });
  const claim = (waitSeconds: number, to = port) =>
    fetch(`http://127.0.0.1:${to}/api/worker/jobs/claim`, claimRequest(waitSeconds));

  /** An account that is ready for jobs. */
  async function connected() {
    const id = await addAccount();
    await t.db.updateTable('marketplace_account').set({ status: 'connected' }).where('id', '=', id).execute();
    return id;
  }

  const queueImport = async (accountId: string) => {
    const r = await app.inject({ method: 'POST', url: `/api/accounts/${accountId}/import`, headers: { authorization: `Bearer ${tokens.sam}` } });
    return r.json().id as string;
  };

  it('holds an idle request open for as long as the worker asked', async () => {
    const started = Date.now();
    expect((await claim(2)).status).toBe(204);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
  });

  it('hands over a job that is queued during the wait', async () => {
    const accountId = await connected();
    const waiting = claim(10);
    await new Promise((r) => setTimeout(r, 300));
    const jobId = await queueImport(accountId);
    const res = await waiting;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: jobId, type: 'import_listings' });
  });

  it("doesn't give a job to a worker that hung up", async () => {
    const accountId = await connected();
    // Not fetch(): after an abort it opens a spare connection that keeps the server from closing.
    const { body, ...options } = claimRequest(10);
    let answered = false;
    const req = request(`http://127.0.0.1:${port}/api/worker/jobs/claim`, { ...options, agent: false }, () => (answered = true));
    req.on('error', () => {});
    req.end(body);
    await new Promise((r) => setTimeout(r, 300));
    expect(answered).toBe(false);
    req.destroy();
    await new Promise((r) => setTimeout(r, 100));
    const jobId = await queueImport(accountId);
    await new Promise((r) => setTimeout(r, 1500));
    const job = await t.db.selectFrom('job').select('status').where('id', '=', jobId).executeTakeFirstOrThrow();
    expect(job.status).toBe('queued');
  });
  it('lets the server shut down while a worker is waiting', async () => {
    const { app: other } = await testApp(s);
    await other.listen({ port: 0, host: '127.0.0.1' });
    const waiting = claim(20, (other.server.address() as AddressInfo).port);
    await new Promise((r) => setTimeout(r, 300));
    const started = Date.now();
    await other.close();
    expect(Date.now() - started).toBeLessThan(3000);
    expect((await waiting).status).toBe(204);
  });
});
