import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { Services } from '../src/app.js';
import { hashToken } from '../src/lib/crypto.js';
import { LogFiles } from '../src/lib/log-files.js';
import { FetchMock, type TestDb, createTestDb, testApp, testServices } from './helpers.js';

const folder = () => mkdtemp(join(tmpdir(), 'ov-log-'));
let t: TestDb;
let s: Services;
let dir: string;

beforeAll(async () => {
  dir = await folder();
  t = await createTestDb();
  s = await testServices(t.db, new FetchMock().fetch, { LOG_LEVEL: 'info', LOG_DIR: dir });
});
afterAll(() => t.drop());

it('says who asked for what, with which app, and leaves out what was typed', async () => {
  const quiet = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const { app } = await testApp(s);
  const u = await t.db.insertInto('app_user').values({ email: 'robin@example.com', name: 'Robin', password_hash: 'x' }).returning('id').executeTakeFirstOrThrow();
  await t.db.insertInto('session').values({ user_id: u.id, token_hash: hashToken('ovs_user'), expires_at: new Date(Date.now() + 3600_000) }).execute();
  const headers = { authorization: 'Bearer ovs_user', 'user-agent': 'OpenVend/0.1.0+9 (iOS)' };
  await app.inject({ url: '/api/items?q=secret-gift', headers });
  await app.inject({ url: '/api/items' });
  await app.inject({ url: '/api/health' });
  await app.close();
  quiet.mockRestore();

  const [file] = await readdir(dir);
  const text = await readFile(join(dir, file!), 'utf8');
  const lines = text.trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.msg === 'request');
  expect(lines).toMatchObject([
    { method: 'GET', path: '/api/items', status: 200, app: 'OpenVend/0.1.0+9 (iOS)', user: { id: u.id, name: 'Robin' } },
    { path: '/api/items', status: 401 },
  ]);
  expect(lines[1].user).toBeUndefined();
  expect(text).not.toMatch(/secret-gift|ovs_user|robin@/);
});

it('keeps two weeks, and not too much of one day', async () => {
  const at = await folder();
  for (let d = 10; d < 28; d++) await writeFile(join(at, `server-2026-11-${d}.log`), 'x\n');
  await writeFile(join(at, 'notes.txt'), 'mine');
  const out: string[] = [];
  let now = new Date(2026, 10, 28, 12);
  const log = new LogFiles(at, { write: (l) => out.push(l) }, () => now, 20);
  for (let i = 0; i < 9; i++) log.write('12345678\n');
  const files = (await readdir(at)).sort();
  expect(files).toHaveLength(15);
  expect(files.slice(0, 2)).toEqual(['notes.txt', 'server-2026-11-15.log']);
  expect((await readFile(join(at, 'server-2026-11-28.log'), 'utf8')).split('\n').filter((l) => l === '12345678')).toHaveLength(3);
  now = new Date(2026, 10, 29);
  log.write('next\n');
  expect(await readFile(join(at, 'server-2026-11-29.log'), 'utf8')).toBe('next\n');
  expect(out).toHaveLength(10);
});

it('goes on without files where it can’t write any', async () => {
  const at = join(await folder(), 'file');
  await writeFile(at, '');
  const out: string[] = [];
  const log = new LogFiles(at, { write: (l) => out.push(l) });
  log.write('a\n');
  log.write('b\n');
  expect(out).toEqual(['a\n', expect.stringContaining('could not write the log file'), 'b\n']);
});
