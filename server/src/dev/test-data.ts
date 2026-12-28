import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import type { Services } from '../app.js';
import { automaticSku } from '../inventory/skus.js';
import { setItemTags } from '../inventory/tags.js';
import { SAMPLES, type Sample } from './samples.js';

const PHOTO_SIDE = 1000;

/** Add the sample items, the way someone adding them by hand would. */
export async function addSamples({ db, posting, photos, inventory }: Services): Promise<number> {
  // The first one last: lists show the newest on top.
  for (const s of SAMPLES.toReversed()) {
    const { id } = await db.transaction().execute(async (trx) => {
      const item = await trx
        .insertInto('item')
        .values({
          sku: await automaticSku(trx),
          title: s.title,
          description: s.description ?? '',
          price_cents: s.priceCents ?? null,
          cost_cents: s.costCents ?? null,
          quantity: s.quantity ?? 1,
          condition: s.condition ?? null,
          brand: s.brand ?? null,
          size: s.size ?? null,
          category: s.category ?? null,
          status: s.status === 'draft' ? 'draft' : 'active',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      if (s.tags) await setItemTags(trx, item.id, s.tags);
      await posting.choose(trx, item.id, [], { newItem: true });
      return item;
    });
    if (s.photo) {
      const photoId = randomUUID();
      await db.insertInto('photo').values({ id: photoId, item_id: id, position: 0 }).execute();
      await photos.write(id, photoId, await draw(s.photo), 'image/jpeg');
    }
    if (s.status === 'sold') await inventory.recordManualSale(id, { priceCents: s.priceCents ?? null });
  }
  return SAMPLES.length;
}

function draw({ background, drawing, blurry }: NonNullable<Sample['photo']>): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${PHOTO_SIDE}" height="${PHOTO_SIDE}" viewBox="0 0 100 100"><rect width="100" height="100" fill="${background}"/>${drawing}</svg>`;
  const image = sharp(Buffer.from(svg));
  return (blurry ? image.blur(18) : image).jpeg({ quality: 88 }).toBuffer();
}

/**
 * Delete the inventory and everything that came from it. Users, settings, workers and connected
 * accounts stay; the accounts import again like new ones.
 */
export async function wipe({ db, photos }: Services): Promise<void> {
  const { files, covers } = await db.transaction().execute(async (trx) => {
    // Jobs first: whatever is running finds its job gone, and its result is dropped.
    await trx.deleteFrom('job').execute();
    await trx.deleteFrom('alert').execute();
    await trx.deleteFrom('import_run').execute();
    await trx.deleteFrom('sale_event').execute();
    const listings = await trx.deleteFrom('listing').returning(['id', 'cover_stored']).execute();
    const stored = await trx.deleteFrom('photo').returning('storage_key').execute();
    await trx.deleteFrom('item').execute();
    await trx.deleteFrom('tag').execute();
    const now = new Date();
    await trx
      .updateTable('marketplace_account')
      .set({
        last_import_at: null,
        import_started_at: null,
        import_finished_at: null,
        import_scanned: 0,
        import_unconfirmed: null,
        listing_estimate: null,
        // Older sales were of items that are gone.
        sales_checked_until: now,
        updated_at: now,
      })
      .execute();
    return { files: stored, covers: listings.filter((l) => l.cover_stored).map((l) => l.id) };
  });
  for (const f of files) await photos.remove(f.storage_key);
  await photos.removeCovers(covers);
}
