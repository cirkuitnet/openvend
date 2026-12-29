import { createReadStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Services } from '../app.js';
import { json } from '../db/index.js';
import type { ItemUpdate, NewItem } from '../db/schema.js';
import { HttpError, requireUser } from '../http/auth.js';
import {
  IdParams,
  ItemDto,
  ItemMarketplaceDto,
  ItemStatusDto,
  ListingDto,
  Ok,
  Paging,
  ItemCardDto,
  PhotoDto,
  PhotoIssueDto,
  PostingDetailsDto,
  SaleDto,
  TagName,
  toItemDto,
  toItemMarketplaceDto,
  toListingDto,
  toPhotoDto,
  toSaleDto,
  isPending,
} from '../http/dto.js';
import { alertsFor } from '../inventory/alerts.js';
import { checkPhoto } from '../inventory/photo-check.js';
import { coversOf, isSupportedImageType } from '../inventory/photos.js';
import { ItemQuery, ItemSort, itemOrder, matching } from '../inventory/search.js';
import { NotFoundError } from '../inventory/service.js';
import { automaticSku } from '../inventory/skus.js';
import { setItemTags, tagsOf } from '../inventory/tags.js';

const ItemInput = z.object({
  sku: z.string().trim().min(1).max(100).nullable().optional(),
  title: z.string().trim().min(1).max(500),
  description: z.string().max(100_000).optional(),
  priceCents: z.number().int().nonnegative().nullable().optional(),
  costCents: z.number().int().nonnegative().nullable().optional(),
  currency: z.string().length(3).optional(),
  quantity: z.number().int().nonnegative().optional(),
  condition: z.string().max(200).nullable().optional(),
  brand: z.string().max(200).nullable().optional(),
  size: z.string().max(100).nullable().optional(),
  category: z.string().max(500).nullable().optional(),
  notes: z.string().max(10_000).optional(),
  tags: z.array(TagName).max(50).optional(),
  status: ItemStatusDto.optional(),
  /** Where to list it. Accounts left out keep what they had. */
  marketplaces: z
    .array(
      z
        .object({
          accountId: z.uuid(),
          enabled: z.boolean(),
          /** Its own price there. Null: the item's price plus the account's markup. */
          priceCents: z.number().int().nonnegative().nullable().optional(),
          /** Its own text there. Null: the item's. Left out: as it was. */
          title: z.string().trim().min(1).max(500).nullable().optional(),
          description: z.string().max(100_000).nullable().optional(),
          /** What the marketplace asks beyond the item's fields. Replaces what was there. Left out: as it was. */
          details: PostingDetailsDto.optional(),
        })
        .meta({ id: 'MarketplaceChoice' }),
    )
    .max(100)
    .optional(),
}).meta({ id: 'ItemFields' });

const ItemSummary = ItemDto.extend({
  coverPhotoUrl: z.string().nullable(),
  listings: z.array(
    ListingDto.pick({ id: true, marketplace: true, status: true, pending: true, url: true, delistRequestedAt: true }).meta({
      id: 'ListingBadge',
    }),
  ),
}).meta({ id: 'ItemSummary' });

/** What a list shows of an item. Not its description or notes, which can be long. */
const SUMMARY_COLUMNS = [
  'item.id',
  'item.sku',
  'item.title',
  'item.price_cents',
  'item.cost_cents',
  'item.currency',
  'item.quantity',
  'item.condition',
  'item.brand',
  'item.size',
  'item.category',
  'item.status',
  'item.sold_at',
  'item.created_at',
  'item.updated_at',
] as const;

const ItemPage = z
  .object({
    items: z.array(ItemSummary),
    total: z.number().int(),
    /** Nothing matched the search exactly: these are spelled alike. */
    similar: z.boolean(),
  })
  .meta({ id: 'ItemPage' });

const ItemDetail = ItemDto.extend({
  photos: z.array(PhotoDto),
  listings: z.array(ListingDto),
  sales: z.array(SaleDto),
  marketplaces: z.array(ItemMarketplaceDto),
}).meta({ id: 'ItemDetail' });

/** What a listing shows. Changing one of these gives a failed post another try. */
const LISTED_FIELDS = ['title', 'description', 'priceCents', 'currency', 'quantity', 'condition', 'brand', 'size', 'category', 'status'] as const;

function toRow(b: z.infer<typeof ItemInput> | Partial<z.infer<typeof ItemInput>>): ItemUpdate {
  const row: ItemUpdate = {};
  if (b.sku !== undefined) row.sku = b.sku;
  if (b.title !== undefined) row.title = b.title;
  if (b.description !== undefined) row.description = b.description;
  if (b.priceCents !== undefined) row.price_cents = b.priceCents;
  if (b.costCents !== undefined) row.cost_cents = b.costCents;
  if (b.currency !== undefined) row.currency = b.currency.toUpperCase();
  if (b.quantity !== undefined) row.quantity = b.quantity;
  if (b.condition !== undefined) row.condition = b.condition;
  if (b.brand !== undefined) row.brand = b.brand;
  if (b.size !== undefined) row.size = b.size;
  if (b.category !== undefined) row.category = b.category;
  if (b.notes !== undefined) row.notes = b.notes;
  if (b.status !== undefined) row.status = b.status;
  return row;
}

export const itemRoutes =
  (s: Services): FastifyPluginAsyncZod =>
  async (app) => {
    const { db, duplicates, inventory, photos, posting } = s;
    app.addHook('preHandler', requireUser(db));

    app.get(
      '/items',
      {
        schema: {
          operationId: 'listItems',
          tags: ['items'],
          description:
            'Finds similar spellings when nothing matches exactly. `description` and `notes` are always empty here: getItem has them.',
          querystring: Paging.extend({
            ...ItemQuery.shape,
            sort: ItemSort.optional().describe('Default: the best match for `q`, or else the newest.'),
          }),
          response: { 200: ItemPage },
        },
      },
      async (req) => {
        const { sort, limit, offset, ...filter } = req.query;
        const { items, total, similar } = await matching(s, filter);
        const rows = await items.select(SUMMARY_COLUMNS).orderBy(itemOrder(sort, filter.q)).limit(limit).offset(offset).execute();
        const ids = rows.map((r) => r.id);
        const [covers, listings, tags] = ids.length
          ? await Promise.all([
              coversOf(db, ids),
              db
                .selectFrom('listing')
                .select(['id', 'item_id', 'marketplace', 'status', 'pending', 'url', 'delist_requested_at'])
                .where('item_id', 'in', ids)
                .execute(),
              tagsOf(db, ids),
            ])
          : [new Map<string, string>(), [], new Map<string, string[]>()];
        const byItem = new Map(ids.map((id) => [id, [] as typeof listings]));
        for (const l of listings) byItem.get(l.item_id!)!.push(l);
        return {
          total,
          similar,
          items: rows.map((r) => ({
            ...toItemDto({ ...r, description: '', notes: '' }, tags.get(r.id) ?? []),
            coverPhotoUrl: covers.get(r.id) ?? null,
            listings: byItem.get(r.id)!.map((l) => ({
              id: l.id,
              marketplace: l.marketplace,
              status: l.status,
              pending: isPending(l),
              url: l.url,
              delistRequestedAt: l.delist_requested_at?.toISOString() ?? null,
            })),
          })),
        };
      },
    );

    app.post(
      '/items',
      { schema: { operationId: 'createItem', tags: ['items'], body: ItemInput, response: { 200: ItemDto } } },
      async (req) => {
        const row = toRow(req.body);
        return db.transaction().execute(async (trx) => {
          row.sku ??= await automaticSku(trx);
          const item = await trx
            .insertInto('item')
            .values({ ...row, title: req.body.title } as NewItem)
            .returningAll()
            .executeTakeFirstOrThrow();
          if (req.body.tags) await setItemTags(trx, item.id, req.body.tags);
          await posting.choose(trx, item.id, req.body.marketplaces ?? [], { newItem: true });
          return toItemDto(item, (await tagsOf(trx, [item.id])).get(item.id) ?? []);
        });
      },
    );

    app.get(
      '/items/:id',
      { schema: { operationId: 'getItem', tags: ['items'], params: IdParams, response: { 200: ItemDetail } } },
      async (req) => {
        const item = await db.selectFrom('item').selectAll().where('id', '=', req.params.id).executeTakeFirst();
        if (!item) throw new NotFoundError('item');
        const [ps, ls, ss, tags, cs] = await Promise.all([
          db.selectFrom('photo').selectAll().where('item_id', '=', item.id).orderBy('position').execute(),
          db.selectFrom('listing').selectAll().where('item_id', '=', item.id).orderBy('created_at').execute(),
          db.selectFrom('sale_event').selectAll().where('item_id', '=', item.id).orderBy('sold_at', 'desc').execute(),
          tagsOf(db, [item.id]),
          posting.choices(item.id),
        ]);
        return {
          ...toItemDto(item, tags.get(item.id) ?? []),
          photos: ps.map(toPhotoDto),
          listings: ls.map(toListingDto),
          sales: ss.map(toSaleDto),
          marketplaces: cs.map((c) => toItemMarketplaceDto(c)),
        };
      },
    );

    app.patch(
      '/items/:id',
      { schema: { operationId: 'updateItem', tags: ['items'], params: IdParams, body: ItemInput.partial().meta({ id: 'ItemPatch' }), response: { 200: ItemDto } } },
      async (req) => {
        return db.transaction().execute(async (trx) => {
          const item = await trx
            .updateTable('item')
            .set({ ...toRow(req.body), updated_at: new Date() })
            .where('id', '=', req.params.id)
            .returningAll()
            .executeTakeFirst();
          if (!item) throw new NotFoundError('item');
          if (req.body.tags) await setItemTags(trx, item.id, req.body.tags);
          await posting.choose(trx, item.id, req.body.marketplaces ?? [], { newItem: false });
          if (LISTED_FIELDS.some((f) => req.body[f] !== undefined)) await posting.edited(trx, item.id);
          return toItemDto(item, (await tagsOf(trx, [item.id])).get(item.id) ?? []);
        });
      },
    );

    app.delete(
      '/items/:id',
      {
        schema: {
          operationId: 'deleteItem',
          tags: ['items'],
          description: 'Delete an item. Its marketplace listings stay tracked and go back to the review queue.',
          params: IdParams,
          response: { 200: Ok },
        },
      },
      async (req) => {
        const removed = await db.transaction().execute(async (trx) => {
          await trx
            .updateTable('listing')
            .set({ item_id: null, link_state: 'review', match_candidates: json([]), updated_at: new Date() })
            .where('item_id', '=', req.params.id)
            .execute();
          const ps = await trx.selectFrom('photo').select('storage_key').where('item_id', '=', req.params.id).execute();
          const deleted = await trx.deleteFrom('item').where('id', '=', req.params.id).executeTakeFirst();
          if (!deleted.numDeletedRows) throw new NotFoundError('item');
          return ps;
        });
        await Promise.all(removed.map((p) => photos.remove(p.storage_key)));
        return { ok: true as const };
      },
    );

    app.post(
      '/items/:id/sold',
      {
        schema: {
          operationId: 'markItemSold',
          tags: ['items'],
          description:
            'Record a sale by hand (in person, an untracked marketplace, or a tracked listing). When the item sells out, every other live listing is queued for delisting. So is the one it sold on, where OpenVend marks things sold through a browser: the marketplace may not know yet.',
          params: IdParams,
          body: z.object({
            quantity: z.number().int().positive().default(1),
            priceCents: z.number().int().nonnegative().nullable().optional(),
            soldAt: z.iso.datetime({ offset: true }).optional(),
            listingId: z.uuid().nullable().optional(),
          }),
          response: {
            200: z.object({ itemSoldOut: z.boolean(), delistJobs: z.number().int() }).meta({ id: 'SoldResult' }),
          },
        },
      },
      async (req) => {
        const out = await inventory.recordManualSale(req.params.id, {
          quantity: req.body.quantity,
          priceCents: req.body.priceCents ?? null,
          ...(req.body.soldAt ? { soldAt: new Date(req.body.soldAt) } : {}),
          listingId: req.body.listingId ?? null,
        });
        return { itemSoldOut: out.itemSoldOut, delistJobs: out.delistJobs };
      },
    );

    app.post(
      '/sales/:id/cancel',
      {
        schema: {
          operationId: 'cancelSale',
          tags: ['items'],
          description:
            'The sale fell through (the buyer never paid, or backed out): make the item available again. ' +
            'Puts back the quantity the sale took, sets a sold item back to active, calls off delists that ' +
            'have not run yet, and returns the listings that came down for it so they can be relisted. ' +
            'OpenVend does the same by itself when a marketplace reports the order cancelled. Cancelling ' +
            'an already cancelled sale changes nothing.',
          params: IdParams,
          response: {
            200: z
              .object({
                cancelled: z.boolean(),
                restoredQuantity: z.number().int(),
                itemAvailable: z.boolean(),
                delistsCalledOff: z.number().int(),
                relistOn: z.array(
                  z
                    .object({
                      listingId: z.uuid(),
                      marketplace: z.string(),
                      title: z.string(),
                      url: z.string().nullable(),
                      byHand: z
                        .boolean()
                        .describe('You were asked to take it down by hand: relist it only if you did.'),
                    })
                    .meta({ id: 'RelistTarget' }),
                ),
              })
              .meta({ id: 'CancelSaleResult' }),
          },
        },
      },
      async (req) => inventory.cancelSale(req.params.id),
    );

    app.post(
      '/items/:id/delist',
      {
        schema: {
          operationId: 'delistItem',
          tags: ['items'],
          description: 'Take the item down from its live listings (all, or the ones given).',
          params: IdParams,
          body: z.object({ listingIds: z.array(z.uuid()).optional() }),
          response: { 200: z.object({ delistJobs: z.number().int() }).meta({ id: 'DelistRequested' }) },
        },
      },
      async (req) => {
        const delistJobs = await db.transaction().execute(async (trx) => {
          const item = await trx.selectFrom('item').select(['id', 'title']).where('id', '=', req.params.id).executeTakeFirst();
          if (!item) throw new NotFoundError('item');
          return inventory.requestDelists(trx, item, {
            reason: 'manual',
            ...(req.body.listingIds ? { listingIds: req.body.listingIds } : {}),
          });
        });
        return { delistJobs };
      },
    );

    app.post(
      '/items/:id/list-now',
      {
        schema: {
          operationId: 'listItemNow',
          tags: ['items'],
          description:
            'Put the item up on this account before everything else in line, and switch it on there if it was off. Through an ' +
            'official API it goes up right away. Through a browser it keeps to the posting hours. It doesn\'t ' +
            'count toward the daily maximum. The answer says where it stands: when something else is in the way, nothing is remembered.',
          params: IdParams,
          body: z.object({ accountId: z.uuid() }),
          response: { 200: ItemMarketplaceDto },
        },
      },
      async (req) => {
        const item = await db.selectFrom('item').selectAll().where('id', '=', req.params.id).executeTakeFirst();
        if (!item) throw new NotFoundError('item');
        const account = await db.selectFrom('marketplace_account').selectAll().where('id', '=', req.body.accountId).executeTakeFirst();
        if (!account) throw new NotFoundError('account');
        await posting.listNow(item.id, account);
        const choice = await posting.choice(item.id, account);
        if (!choice) throw new NotFoundError('item');
        return toItemMarketplaceDto(choice);
      },
    );

    app.post(
      '/items/:id/photos',
      {
        schema: {
          operationId: 'uploadPhotos',
          tags: ['photos'],
          description: 'Upload photos (multipart/form-data, one or more `file` parts).',
          params: IdParams,
          consumes: ['multipart/form-data'],
          response: { 200: z.array(PhotoDto) },
        },
      },
      async (req) => {
        const item = await db.selectFrom('item').select('id').where('id', '=', req.params.id).executeTakeFirst();
        if (!item) throw new NotFoundError('item');
        const max = await db
          .selectFrom('photo')
          .select((eb) => eb.fn.max('position').as('max'))
          .where('item_id', '=', item.id)
          .executeTakeFirst();
        let position = (max?.max ?? -1) + 1;
        const created: string[] = [];
        for await (const part of req.files()) {
          if (!isSupportedImageType(part.mimetype)) throw new HttpError(415, `Unsupported image type ${part.mimetype}`);
          const body = await part.toBuffer();
          const id = randomUUID();
          await db.insertInto('photo').values({ id, item_id: item.id, position: position++ }).execute();
          try {
            await photos.write(item.id, id, body, part.mimetype);
          } catch (err) {
            await db.deleteFrom('photo').where('id', '=', id).execute();
            throw err;
          }
          created.push(id);
        }
        if (!created.length) throw new HttpError(400, 'No files in the upload');
        await posting.edited(db, item.id);
        const rows = await db.selectFrom('photo').selectAll().where('id', 'in', created).orderBy('position').execute();
        return rows.map(toPhotoDto);
      },
    );

    app.post(
      '/photos/check',
      {
        schema: {
          operationId: 'checkPhoto',
          tags: ['photos'],
          description:
            'Look at a photo (multipart/form-data, one `file` part) before it is uploaded: is it dark or blurry, and does an ' +
            'item have the same cover photo? Saves nothing.',
          consumes: ['multipart/form-data'],
          response: {
            200: z.object({ issues: z.array(PhotoIssueDto), sameCover: z.array(ItemCardDto) }).meta({ id: 'PhotoCheck' }),
          },
        },
      },
      async (req) => {
        const part = await req.file();
        if (!part) throw new HttpError(400, 'No file in the upload');
        const { issues, fingerprint } = await checkPhoto(await part.toBuffer());
        return { issues, sameCover: fingerprint ? await duplicates.withCover(fingerprint) : [] };
      },
    );

    app.put(
      '/items/:id/photos/order',
      {
        schema: {
          operationId: 'reorderPhotos',
          tags: ['photos'],
          description: 'Reorder photos: the given ids, first is the cover.',
          params: IdParams,
          body: z.object({ photoIds: z.array(z.uuid()).min(1) }),
          response: { 200: Ok },
        },
      },
      async (req) => {
        await db.transaction().execute(async (trx) => {
          for (const [i, id] of req.body.photoIds.entries()) {
            await trx
              .updateTable('photo')
              .set({ position: i })
              .where('id', '=', id)
              .where('item_id', '=', req.params.id)
              .execute();
          }
        });
        return { ok: true as const };
      },
    );

    app.delete(
      '/photos/:id',
      { schema: { operationId: 'deletePhoto', tags: ['photos'], params: IdParams, response: { 200: Ok } } },
      async (req) => {
        const p = await db.deleteFrom('photo').where('id', '=', req.params.id).returning('storage_key').executeTakeFirst();
        if (!p) throw new NotFoundError('photo');
        await photos.remove(p.storage_key);
        return { ok: true as const };
      },
    );

    app.get(
      '/photos/:id/file',
      {
        // A photo is compressed already.
        compress: false,
        schema: {
          operationId: 'getPhotoFile',
          tags: ['photos'],
          description: 'The photo as it was stored, or a smaller version: `small` for lists, `medium` to fill a screen.',
          params: IdParams,
          querystring: z.object({ size: z.enum(['small', 'medium']).optional() }),
        },
      },
      async (req, reply) => {
        const p = await db.selectFrom('photo').selectAll().where('id', '=', req.params.id).executeTakeFirst();
        if (!p?.storage_key) throw new NotFoundError('photo');
        reply.header('cache-control', 'private, max-age=31536000, immutable');
        const small = req.query.size ? await photos.sized(p.storage_key, req.query.size) : null;
        if (small) return reply.header('content-type', 'image/jpeg').send(createReadStream(small));
        reply.header('content-type', p.content_type ?? 'application/octet-stream');
        if (p.sha256) reply.header('etag', `"${p.sha256}"`);
        return reply.send(createReadStream(photos.path(p.storage_key)));
      },
    );

    // Dashboard counts for the app's home screen.
    app.get(
      '/stats',
      {
        schema: {
          operationId: 'getStats',
          tags: ['items'],
          response: {
            200: z.object({
              itemsByStatus: z.record(z.string(), z.number().int()),
              listingsNeedingReview: z.number().int(),
              possibleDuplicates: z.number().int(),
              pendingDelists: z.number().int(),
              openAlerts: z.number().int(),
              /** Items under "To fix". */
              itemsToFix: z.number().int(),
              /** Sold, and not with the buyer yet. */
              salesToHandOver: z.number().int(),
              /** Items with a listing to renew, where that doesn't happen by itself. 0 once the day's limit is used up. */
              itemsToRenew: z.number().int(),
              /** Always 0: older apps renewed all of these with one tap. */
              listingsToRenew: z.number().int(),
            }).meta({ id: 'Stats' }),
          },
        },
      },
      async (req) => {
        const [byStatus, toDecide, pending, alerts, itemsToFix, salesToHandOver, itemsToRenew] = await Promise.all([
          db.selectFrom('item').select(['status', sql<string>`count(*)`.as('n')]).groupBy('status').execute(),
          s.matches.counts(),
          db
            .selectFrom('listing')
            .select(sql<string>`count(*)`.as('n'))
            .where('delist_requested_at', 'is not', null)
            .executeTakeFirstOrThrow(),
          db.selectFrom('alert').select(sql<string>`count(*)`.as('n')).where('resolved_at', 'is', null).where(alertsFor(req.user)).executeTakeFirstOrThrow(),
          s.toFix.count(),
          s.sales.count(),
          s.renew.countToDo(),
        ]);
        return {
          itemsByStatus: Object.fromEntries(byStatus.map((r) => [r.status, Number(r.n)])),
          listingsNeedingReview: toDecide.listings,
          possibleDuplicates: toDecide.pairs,
          pendingDelists: Number(pending.n),
          openAlerts: Number(alerts.n),
          itemsToFix,
          salesToHandOver,
          itemsToRenew,
          listingsToRenew: 0,
        };
      },
    );
  };
