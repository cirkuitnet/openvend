import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { AdapterError } from '@openvend/contract';
import sharp from 'sharp';
import type { Database } from '../db/index.js';
import { sha256Hex } from '../lib/crypto.js';
import { checkPhoto } from './photo-check.js';

export const MAX_PHOTO_BYTES = 25 * 1024 * 1024;

/** Large enough to zoom in on, small enough to upload many. */
const LISTING_SIDE = 2048;

/** For a marketplace that takes files: a JPEG of a sensible size, without what phones add to a photo, like where it was taken. */
export async function photoForListing(file: Buffer, side = LISTING_SIDE): Promise<Buffer> {
  try {
    return await sharp(file)
      .rotate()
      .resize(side, side, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 90 })
      .toBuffer();
  } catch (cause) {
    throw new AdapterError('error', "One of the photos can't be read. Save it as a JPEG and add it again", { cause });
  }
}

/** The short side of a thumbnail: sharp in a list on a phone, at a fraction of the download. */
const THUMBNAIL_SIDE = 480;

const thumbnailKey = (storageKey: string) => `${storageKey.replace(/\.\w+$/, '')}.small.jpg`;

const EXT_BY_TYPE: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/avif': 'avif',
};

export function isSupportedImageType(type: string): boolean {
  return type in EXT_BY_TYPE;
}

/** Photo files on the local volume, under UPLOAD_DIR/items/<itemId>/<photoId>.<ext>, thumbnails next to them. */
export class PhotoStore {
  private readonly root: string;
  /** The thumbnail being made. The next one waits for it, so a long list can't use up the memory. */
  private making: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly db: Database,
    uploadDir: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.root = resolve(uploadDir);
  }

  /** Absolute path for a storage key, refusing anything that escapes the upload dir. */
  path(storageKey: string): string {
    const p = resolve(this.root, storageKey);
    if (!p.startsWith(this.root + sep)) throw new Error('Invalid storage key');
    return p;
  }

  async write(itemId: string, photoId: string, body: Buffer, contentType: string): Promise<void> {
    const ext = EXT_BY_TYPE[contentType];
    if (!ext) throw new Error(`Unsupported image type ${contentType}`);
    const key = join('items', itemId, `${photoId}.${ext}`);
    const path = this.path(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
    await this.thumbnail(key);
    await this.db
      .updateTable('photo')
      .set({ storage_key: key, content_type: contentType, bytes: body.length, sha256: sha256Hex(body), ...(await checkPhoto(body)) })
      .where('id', '=', photoId)
      .execute();
  }

  /**
   * The file with a small version of a stored photo, made the first time someone asks for it.
   * Null: the photo can't be read, or its format isn't supported.
   */
  async thumbnail(storageKey: string): Promise<string | null> {
    const path = this.path(thumbnailKey(storageKey));
    const exists = () => access(path).then(() => true, () => false);
    if (await exists()) return path;
    const made = this.making.then(async () => {
      if (await exists()) return path;
      try {
        await sharp(this.path(storageKey))
          .rotate()
          .resize(THUMBNAIL_SIDE, THUMBNAIL_SIDE, { fit: 'outside', withoutEnlargement: true })
          .flatten({ background: '#ffffff' })
          .jpeg({ quality: 78 })
          .toFile(`${path}.part`);
        await rename(`${path}.part`, path);
        return path;
      } catch {
        await rm(`${path}.part`, { force: true }).catch(() => {});
        return null;
      }
    });
    this.making = made;
    return made;
  }

  /** Check the photos that were stored before OpenVend did that. */
  async checkStored(stop: () => boolean = () => false): Promise<void> {
    const photos = await this.db
      .selectFrom('photo')
      .select(['id', 'storage_key'])
      .where('storage_key', 'is not', null)
      .where('issues', 'is', null)
      .execute();
    for (const p of photos) {
      if (stop()) return;
      const body = await readFile(this.path(p.storage_key!)).catch(() => null);
      if (body) await this.db.updateTable('photo').set(await checkPhoto(body)).where('id', '=', p.id).execute();
    }
  }

  /** The file of a stored photo. Null: gone, or not downloaded yet. */
  async read(photoId: string): Promise<Buffer | null> {
    const p = await this.db.selectFrom('photo').select('storage_key').where('id', '=', photoId).executeTakeFirst();
    return p?.storage_key ? readFile(this.path(p.storage_key)) : null;
  }

  async remove(storageKey: string | null): Promise<void> {
    if (!storageKey) return;
    await Promise.all([storageKey, thumbnailKey(storageKey)].map((key) => rm(this.path(key), { force: true })));
  }

  /** Download an imported photo (job `fetch_photo`). */
  async fetchRemote(photoId: string): Promise<{ bytes: number } | { skipped: string }> {
    const photo = await this.db.selectFrom('photo').selectAll().where('id', '=', photoId).executeTakeFirst();
    if (!photo) return { skipped: 'photo deleted' };
    if (photo.storage_key) return { skipped: 'already stored' };
    if (!photo.source_url) return { skipped: 'no source url' };

    let res: Response;
    try {
      res = await this.fetchImpl(photo.source_url, { signal: AbortSignal.timeout(30_000), redirect: 'follow' });
    } catch (cause) {
      throw new AdapterError('transient', `Photo download failed: ${String(cause)}`, { cause });
    }
    if (res.status === 404 || res.status === 410) throw new AdapterError('not_found', `Photo is gone (${res.status})`);
    if (res.status === 429) {
      throw new AdapterError('rate_limited', 'The photo host asked to slow down', { retryAfterSeconds: 3600 });
    }
    if (res.status >= 500) throw new AdapterError('transient', `Photo host answered ${res.status}`);
    if (!res.ok) throw new AdapterError('error', `Photo host answered ${res.status}`);
    const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (!isSupportedImageType(type)) throw new AdapterError('error', `Not an image: ${type || 'no content type'}`);
    const length = Number(res.headers.get('content-length') ?? 0);
    if (length > MAX_PHOTO_BYTES) throw new AdapterError('error', 'Photo too large');
    const body = Buffer.from(await res.arrayBuffer());
    if (body.length > MAX_PHOTO_BYTES) throw new AdapterError('error', 'Photo too large');
    await this.write(photo.item_id, photo.id, body, type);
    return { bytes: body.length };
  }
}
