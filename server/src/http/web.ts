import { existsSync } from 'node:fs';
import { join } from 'node:path';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance } from 'fastify';

/**
 * Serve the built Flutter web app at `/`. Unknown paths outside /api that a browser
 * navigates to get index.html, so deep links like /items/<id> survive a reload.
 */
export async function serveWebApp(app: FastifyInstance, webDir: string): Promise<void> {
  if (!existsSync(join(webDir, 'index.html'))) {
    throw new Error(`WEB_DIR ${webDir} has no index.html. Build the app first (see app/README.md) or unset WEB_DIR.`);
  }
  await app.register(fastifyStatic, {
    root: webDir,
    wildcard: false,
    preCompressed: true,
    // Flutter's file names have no content hash: always revalidate (cheap, by ETag).
    cacheControl: false,
    setHeaders(reply) {
      reply.header('cache-control', 'no-cache');
      reply.header('x-content-type-options', 'nosniff');
      reply.header('content-security-policy', "frame-ancestors 'none'");
    },
  });
  app.setNotFoundHandler((req, reply) => {
    const navigation = req.method === 'GET' && (req.headers.accept ?? '').includes('text/html');
    if (navigation && !/^\/api(\/|\?|$)/.test(req.url)) return reply.sendFile('index.html');
    return reply.code(404).send({ error: 'not_found', message: `${req.method} ${req.url.split('?')[0]} not found` });
  });
}
