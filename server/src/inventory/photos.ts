import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { AdapterError } from '@openvend/contract';
import sharp from 'sharp';
import { type Database, json } from '../db/index.js';
import type { Photo } from '../db/schema.js';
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
    throw new AdapterError('unsupported', "One of the photos can't be read. Save it as a JPEG and add it again", { cause });
  }
}

/** Smaller versions of a stored photo, for the app. */
export const PHOTO_SIZES = {
  /** The short side: sharp in a list on a phone, at a fraction of the download. */
  small: { side: 480, fit: 'outside', quality: 78 },
  /** The long side: fills a phone, or an item's page on a computer. */
  medium: { side: 1600, fit: 'inside', quality: 82 },
} as const;
export type PhotoSize = keyof typeof PHOTO_SIZES;

const sizedKey = (storageKey: string, size: PhotoSize) => `${storageKey.replace(/\.\w+$/, '')}.${size}.jpg`;

const coverKey = (listingId: string) => join('covers', `${listingId}.jpg`);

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

/** Where to get the first photo of each item, by item. */
export async function coversOf(db: Database, itemIds: readonly string[]): Promise<Map<string, string>> {
  if (!itemIds.length) return new Map();
  const rows = await db
    .selectFrom('photo')
    .select(['id', 'item_id'])
    .where('item_id', 'in', [...itemIds])
    .where('storage_key', 'is not', null)
    .distinctOn('item_id')
    .orderBy('item_id')
    .orderBy('position')
    .execute();
  return new Map(rows.map((p) => [p.item_id, `/api/photos/${p.id}/file`]));
}

/**
 * Photo files on the local volume, under UPLOAD_DIR/items/<itemId>/<photoId>.<ext>, thumbnails next to
 * them. The covers of listings under review are in UPLOAD_DIR/covers, only as a small version.
 */
export class PhotoStore {
  private readonly root: string;
  /** The version being made. The next one waits for it, so a long list can't use up the memory. */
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
    const values = await this.save(itemId, photoId, body, contentType);
    await this.db.updateTable('photo').set(values).where('id', '=', photoId).execute();
  }

  /** Only the files. Returns what the database keeps about them. */
  private async save(itemId: string, photoId: string, body: Buffer, contentType: string) {
    const ext = EXT_BY_TYPE[contentType];
    if (!ext) throw new Error(`Unsupported image type ${contentType}`);
    const key = join('items', itemId, `${photoId}.${ext}`);
    const path = this.path(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
    await this.sized(key, 'small');
    return { storage_key: key, content_type: contentType, bytes: body.length, sha256: sha256Hex(body), ...(await checkPhoto(body)) };
  }

  /**
   * The file with a smaller version of a stored photo, made the first time someone asks for it.
   * Null: show the photo itself. It is no larger than that, or it can't be read.
   */
  async sized(storageKey: string, size: PhotoSize): Promise<string | null> {
    const path = this.path(sizedKey(storageKey, size));
    const exists = () => access(path).then(() => true, () => false);
    if (await exists()) return path;
    const made = this.making.then(async () => {
      if (await exists()) return path;
      try {
        if (size === 'medium' && (await fitsAsItIs(this.path(storageKey)))) return null;
        await writeSmall(this.path(storageKey), path, size);
        return path;
      } catch {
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
      .where((eb) => eb.or([eb('issues', 'is', null), eb('long_side', 'is', null)]))
      .execute();
    for (const p of photos) {
      if (stop()) return;
      const body = await readFile(this.path(p.storage_key!)).catch(() => null);
      // Without a file there is nothing to wait for.
      await this.db.updateTable('photo').set(body ? await checkPhoto(body) : { issues: [], fingerprint: null, long_side: null }).where('id', '=', p.id).execute();
    }
    const covers = await this.db.selectFrom('listing').select('id').where('cover_stored', '=', true).where('cover_fingerprint', 'is', null).execute();
    for (const { id } of covers) {
      if (stop()) return;
      const body = await readFile(this.coverPath(id)).catch(() => null);
      if (!body) continue;
      const { fingerprint } = await checkPhoto(body);
      // Still there: someone may have decided meanwhile.
      await this.db.updateTable('listing').set({ cover_fingerprint: fingerprint }).where('id', '=', id).where('cover_stored', '=', true).execute();
    }
  }

  /** The file of a stored photo. Null: gone, or not downloaded yet. */
  async read(photoId: string): Promise<Buffer | null> {
    const p = await this.db.selectFrom('photo').select('storage_key').where('id', '=', photoId).executeTakeFirst();
    return p?.storage_key ? readFile(this.path(p.storage_key)) : null;
  }

  /** The file of an item's first stored photo. */
  async cover(itemId: string): Promise<Buffer | null> {
    const p = await this.db
      .selectFrom('photo')
      .select('storage_key')
      .where('item_id', '=', itemId)
      .where('storage_key', 'is not', null)
      .orderBy('position')
      .executeTakeFirst();
    return p ? readFile(this.path(p.storage_key!)).catch(() => null) : null;
  }

  async remove(storageKey: string | null): Promise<void> {
    if (!storageKey) return;
    await Promise.all([storageKey, sizedKey(storageKey, 'small'), sizedKey(storageKey, 'medium')].map((key) => rm(this.path(key), { force: true })));
  }

  /** Download an imported photo (job `fetch_photo`). With `url`: a larger version of one that is here already. */
  async fetchRemote(photoId: string, url?: string): Promise<{ bytes: number } | { skipped: string }> {
    const photo = await this.db.selectFrom('photo').selectAll().where('id', '=', photoId).executeTakeFirst();
    if (!photo) return { skipped: 'photo deleted' };
    if (photo.storage_key) return url ? this.replaceSmall(photo, url) : { skipped: 'already stored' };
    if (!photo.source_url) return { skipped: 'no source url' };
    const { body, type } = await this.download(photo.source_url);
    await this.write(photo.item_id, photo.id, body, type);
    return { bytes: body.length };
  }

  /** The larger one gets an id of its own, because apps keep a photo they have seen for good. */
  private async replaceSmall(old: Photo, url: string): Promise<{ bytes: number } | { skipped: string }> {
    const { body, type } = await this.download(url);
    const { long_side } = await checkPhoto(body);
    if (!long_side || long_side <= (old.long_side ?? 0)) return { skipped: 'no larger than what is here' };
    const id = randomUUID();
    const values = await this.save(old.item_id, id, body, type);
    const { numUpdatedRows } = await this.db.updateTable('photo').set({ ...values, id, source_url: url }).where('id', '=', old.id).executeTakeFirst();
    // Someone may have deleted it meanwhile.
    await this.remove(numUpdatedRows ? old.storage_key : values.storage_key);
    return numUpdatedRows ? { bytes: body.length } : { skipped: 'photo deleted' };
  }

  /**
   * Download the cover of a listing under review (job `fetch_photo`), to compare it with the photos of
   * the items, and to show it: the marketplace's address for it may expire before someone looks.
   */
  async fetchCover(listingId: string): Promise<{ bytes: number } | { skipped: string }> {
    const listing = await this.db.selectFrom('listing').selectAll().where('id', '=', listingId).executeTakeFirst();
    if (!listing || listing.link_state !== 'review') return { skipped: 'no longer under review' };
    if (listing.cover_stored) return { skipped: 'already stored' };
    const [url] = (listing.data.photoUrls as string[] | undefined) ?? [];
    if (!url) return { skipped: 'no photo' };
    const { body } = await this.download(url);
    await this.writeCover(listingId, body);
    return { bytes: body.length };
  }

  private async writeCover(listingId: string, body: Buffer): Promise<void> {
    const { fingerprint } = await checkPhoto(body);
    const path = this.path(coverKey(listingId));
    await mkdir(dirname(path), { recursive: true });
    await writeSmall(body, path);
    const kept = await this.db
      .updateTable('listing')
      .set({ cover_stored: true, cover_fingerprint: fingerprint })
      .where('id', '=', listingId)
      .where('link_state', '=', 'review')
      .executeTakeFirst();
    // Someone decided while it was on its way.
    if (!kept.numUpdatedRows) await rm(path, { force: true });
  }

  /** The first photo of a listing, which a worker's browser had already loaded. Then nobody has to download it. */
  async keepCover(accountId: string, externalId: string, url: string, body: Buffer): Promise<boolean> {
    const listing = await this.db
      .selectFrom('listing')
      .selectAll()
      .where('account_id', '=', accountId)
      .where('external_id', '=', externalId)
      .executeTakeFirst();
    if (!listing || (listing.data.photoUrls as string[] | undefined)?.[0] !== url) return false;
    const type = await sharp(body).metadata().then((m) => `image/${m.format}`, () => '');
    if (!isSupportedImageType(type)) return false;
    let waiting: string;
    if (listing.link_state === 'review') {
      if (listing.cover_stored) return false;
      await this.writeCover(listing.id, body);
      waiting = `cover:${listing.id}`;
    } else {
      const photo = await this.db
        .selectFrom('photo')
        .select(['id', 'item_id'])
        .where('item_id', '=', listing.item_id)
        .where('source_url', '=', url)
        .where('storage_key', 'is', null)
        .executeTakeFirst();
      if (!photo) return false;
      await this.write(photo.item_id, photo.id, body, type);
      waiting = `photo:${photo.id}`;
    }
    // Its `error` and `updated_at` stay: they say when the photo host asked us to slow down.
    const now = new Date();
    await this.db
      .updateTable('job')
      .set({ status: 'succeeded', result: json({ bytes: body.length }), finished_at: now })
      .where('type', '=', 'fetch_photo')
      .where('dedupe_key', '=', waiting)
      .where('status', '=', 'queued')
      .execute();
    return true;
  }

  coverPath(listingId: string): string {
    return this.path(coverKey(listingId));
  }

  /** For listings that were decided on, or are gone. */
  async removeCovers(listingIds: readonly string[]): Promise<void> {
    if (!listingIds.length) return;
    await this.db.updateTable('listing').set({ cover_stored: false, cover_fingerprint: null }).where('id', 'in', listingIds).execute();
    await Promise.all(listingIds.map((id) => rm(this.coverPath(id), { force: true })));
  }

  private async download(url: string): Promise<{ body: Buffer; type: string }> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, { signal: AbortSignal.timeout(30_000), redirect: 'follow' });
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
    return { body, type };
  }
}

/** Marketplace photos often are: another copy would only take room. */
async function fitsAsItIs(path: string): Promise<boolean> {
  const { width, height, format } = await sharp(path).metadata();
  return ['jpeg', 'webp'].includes(format) && Math.max(width, height) <= PHOTO_SIZES.medium.side;
}

/** Written next to its place first, so nobody gets half a file. */
async function writeSmall(from: string | Buffer, to: string, size: PhotoSize = 'small'): Promise<void> {
  const { side, fit, quality } = PHOTO_SIZES[size];
  const part = `${to}.${randomUUID()}.part`;
  try {
    await sharp(from)
      .rotate()
      .resize(side, side, { fit, withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality })
      .toFile(part);
    await rename(part, to);
  } catch (cause) {
    await rm(part, { force: true }).catch(() => {});
    throw new AdapterError('error', "The photo can't be read", { cause });
  }
}
