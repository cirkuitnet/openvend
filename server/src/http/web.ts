import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance, FastifyReply } from 'fastify';

/**
 * Serve the built Flutter web app at `/`. Unknown paths outside /api that a browser
 * navigates to get index.html, so deep links like /items/<id> survive a reload.
 *
 * Flutter's file names have no content hash, and "no-cache" doesn't settle it: Cloudflare, for one,
 * tells browsers to keep scripts for hours anyway. So the page loads the app from /v/<version>/,
 * which changes with the app, and only the page itself has to be fresh.
 */
export async function serveWebApp(app: FastifyInstance, webDir: string): Promise<void> {
  if (!existsSync(join(webDir, 'index.html'))) {
    throw new Error(`WEB_DIR ${webDir} has no index.html. Build the app first (see app/README.md) or unset WEB_DIR.`);
  }
  const base = `/v/${await versionOf(webDir)}/`;
  const index = (await readFile(join(webDir, 'index.html'), 'utf8')).replace('src="flutter_bootstrap.js"', `src="${base}flutter_bootstrap.js"`);
  const page = (reply: FastifyReply) => reply.header('cache-control', 'no-cache').type('text/html; charset=utf-8').send(index);

  const files = { root: webDir, wildcard: false, preCompressed: true, index: false as const, cacheControl: false };
  await app.register(fastifyStatic, {
    ...files,
    setHeaders: (reply) => void reply.header('cache-control', 'no-cache'),
  });
  await app.register(fastifyStatic, {
    ...files,
    prefix: base,
    decorateReply: false,
    setHeaders: (reply) => void reply.header('cache-control', 'public, max-age=31536000, immutable'),
  });
  app.get('/', { schema: { hide: true } }, (_, reply) => page(reply));
  app.setNotFoundHandler((req, reply) => {
    const navigation = req.method === 'GET' && (req.headers.accept ?? '').includes('text/html');
    if (navigation && !/^\/api(\/|\?|$)/.test(req.url)) return page(reply);
    // Kept by a cache, it would hide the file once a server that has it is back.
    return reply.code(404).header('cache-control', 'no-store').send({ error: 'not_found', message: `${req.method} ${req.url.split('?')[0]} not found` });
  });
}

/** A hash over every file of the app. */
async function versionOf(webDir: string): Promise<string> {
  const hash = createHash('sha256');
  const files = (await readdir(webDir, { recursive: true, withFileTypes: true }))
    .filter((f) => f.isFile() && !f.name.endsWith('.gz'))
    .map((f) => join(f.parentPath, f.name))
    .sort();
  for (const file of files) hash.update(file.slice(webDir.length)).update(await readFile(file));
  return hash.digest('hex').slice(0, 16);
}
