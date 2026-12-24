import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { hashToken, newToken } from './crypto.js';

/**
 * The worker that ships in compose.yaml needs no setup: the server leaves a token for it on a
 * volume only the two of them mount, and registers it the first time it calls. Returns the
 * token's hash. An existing token is kept, so restarts don't lock the worker out.
 */
export async function bundledWorkerHash(path: string): Promise<string> {
  const existing = await readFile(path, 'utf8').catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return '';
    throw err;
  });
  if (existing.trim().startsWith('ovw_')) return hashToken(existing.trim());
  const token = newToken('ovw');
  await mkdir(dirname(path), { recursive: true });
  // Readable by the worker's own user, which has a different uid. The volume is the boundary.
  await writeFile(`${path}.tmp`, `${token}\n`, { mode: 0o644 });
  await rename(`${path}.tmp`, path);
  return hashToken(token);
}
