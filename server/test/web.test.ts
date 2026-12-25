import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FetchMock, type TestDb, createTestDb, testApp, testServices } from './helpers.js';

let t: TestDb;
let app: FastifyInstance;
let dir: string;
const html = { accept: 'text/html,application/xhtml+xml' };

beforeAll(async () => {
  t = await createTestDb();
  dir = await mkdtemp(join(tmpdir(), 'ov-web-'));
  await writeFile(join(dir, 'index.html'), '<title>OpenVend</title><script src="flutter_bootstrap.js" async></script>');
  await writeFile(join(dir, 'flutter_bootstrap.js'), '// start');
  await writeFile(join(dir, 'main.dart.js'), '// app');
  ({ app } = await testApp(await testServices(t.db, new FetchMock().fetch, { WEB_DIR: dir })));
});
afterAll(async () => {
  await app.close();
  await t.drop();
});

describe('web app', () => {
  it('serves the app and its deep links', async () => {
    for (const url of ['/', '/items/123', '/settings/users?x=1', '/apiary']) {
      const r = await app.inject({ method: 'GET', url, headers: html });
      expect(r.statusCode, url).toBe(200);
      expect(r.body, url).toContain('OpenVend');
      expect(r.headers['cache-control']).toBe('no-cache');
    }
    expect((await app.inject({ method: 'GET', url: '/main.dart.js' })).headers['content-type']).toContain('javascript');
  });

  it('loads the app from an address of its own version, which caches can keep', async () => {
    const script = async (server: FastifyInstance) =>
      /src="(\/v\/[0-9a-f]+\/)flutter_bootstrap\.js"/.exec((await server.inject({ method: 'GET', url: '/items/123', headers: html })).body)![1]!;
    const base = await script(app);
    for (const file of ['flutter_bootstrap.js', 'main.dart.js']) {
      const r = await app.inject({ method: 'GET', url: base + file });
      expect(r.statusCode).toBe(200);
      expect(r.headers['cache-control']).toContain('immutable');
    }
    // A caching proxy must not keep today's files under the address of another version.
    const other = await app.inject({ method: 'GET', url: '/v/0123456789abcdef/main.dart.js' });
    expect(other.statusCode).toBe(404);
    expect(other.headers['cache-control']).toBe('no-store');

    await writeFile(join(dir, 'main.dart.js'), '// another version');
    const { app: updated } = await testApp(await testServices(t.db, new FetchMock().fetch, { WEB_DIR: dir }));
    expect(await script(updated)).not.toBe(base);
    await updated.close();
  });

  it('keeps API and missing-file 404s as 404s', async () => {
    const api = await app.inject({ method: 'GET', url: '/api/nope', headers: html });
    expect(api.statusCode).toBe(404);
    expect(api.json().error).toBe('not_found');
    expect((await app.inject({ method: 'GET', url: '/missing.js', headers: { accept: '*/*' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/docs/json' })).statusCode).toBe(200);
  });

  it('refuses to start with a WEB_DIR that has no build in it', async () => {
    await expect(testServices(t.db, new FetchMock().fetch, { WEB_DIR: '/nonexistent' }).then(testApp)).rejects.toThrow('WEB_DIR');
  });
});
