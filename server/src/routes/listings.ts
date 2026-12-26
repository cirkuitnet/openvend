import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Services } from '../app.js';
import { requireUser } from '../http/auth.js';
import { IdParams, ItemDto, LinkStateDto, ListingDto, ListingStatusDto, Paging, toItemDto, toListingDto } from '../http/dto.js';
import { listingReviewed } from '../inventory/alerts.js';
import { tagsOf } from '../inventory/tags.js';
import { NotFoundError } from '../inventory/service.js';

const ReviewEntry = ListingDto.extend({
  candidates: z.array(
    z
      .object({ score: z.number(), reasons: z.array(z.string()), item: ItemDto, coverPhotoUrl: z.string().nullable() })
      .meta({ id: 'ReviewCandidate' }),
  ),
}).meta({ id: 'ReviewEntry' });

export const listingRoutes =
  (s: Services): FastifyPluginAsyncZod =>
  async (app) => {
    const { db, inventory, photos } = s;
    app.addHook('preHandler', requireUser(db));

    app.get(
      '/listings',
      {
        schema: {
          operationId: 'listListings',
          tags: ['listings'],
          querystring: Paging.extend({
            accountId: z.uuid().optional(),
            itemId: z.uuid().optional(),
            linkState: LinkStateDto.optional(),
            status: ListingStatusDto.optional(),
            pendingDelist: z.stringbool().optional(),
          }),
          response: { 200: z.object({ listings: z.array(ListingDto), total: z.number().int() }).meta({ id: 'ListingPage' }) },
        },
      },
      async (req) => {
        const { accountId, itemId, linkState, status, pendingDelist, limit, offset } = req.query;
        let q = db.selectFrom('listing');
        if (accountId) q = q.where('account_id', '=', accountId);
        if (itemId) q = q.where('item_id', '=', itemId);
        if (linkState) q = q.where('link_state', '=', linkState);
        if (status) q = q.where('status', '=', status);
        if (pendingDelist) q = q.where('delist_requested_at', 'is not', null);
        const [rows, count] = await Promise.all([
          q.selectAll().orderBy('created_at', 'desc').limit(limit).offset(offset).execute(),
          q.select((eb) => eb.fn.countAll<string>().as('n')).executeTakeFirstOrThrow(),
        ]);
        return { listings: rows.map(toListingDto), total: Number(count.n) };
      },
    );

    app.get(
      '/listings/review',
      {
        schema: {
          operationId: 'listReviewQueue',
          tags: ['listings', 'import'],
          description:
            'Imported listings that look like existing items. For each: link it to a candidate, make it a new item, or ignore it.',
          querystring: Paging.extend({ limit: Paging.shape.limit.default(500) }),
          response: { 200: z.array(ReviewEntry) },
        },
      },
      async (req) => {
        const rows = await db
          .selectFrom('listing')
          .selectAll()
          .where('link_state', '=', 'review')
          .orderBy('created_at')
          .orderBy('id')
          .limit(req.query.limit)
          .offset(req.query.offset)
          .execute();
        const itemIds = [...new Set(rows.flatMap((r) => r.match_candidates.map((c) => c.itemId)))];
        const [items, covers, tags] = itemIds.length
          ? await Promise.all([
              db.selectFrom('item').selectAll().where('id', 'in', itemIds).execute(),
              db
                .selectFrom('photo')
                .select(['id', 'item_id'])
                .where('item_id', 'in', itemIds)
                .where('storage_key', 'is not', null)
                .orderBy('item_id')
                .orderBy('position')
                .distinctOn('item_id')
                .execute(),
              tagsOf(db, itemIds),
            ])
          : [[], [], new Map<string, string[]>()];
        const byId = new Map(items.map((i) => [i.id, i]));
        return rows.map((r) => ({
          ...toListingDto(r),
          candidates: r.match_candidates.flatMap((c) => {
            const item = byId.get(c.itemId);
            if (!item) return [];
            const cover = covers.find((p) => p.item_id === item.id);
            return [
              {
                score: c.score,
                reasons: c.reasons,
                item: toItemDto(item, tags.get(item.id) ?? []),
                coverPhotoUrl: cover ? `/api/photos/${cover.id}/file` : null,
              },
            ];
          }),
        }));
      },
    );

    app.post(
      '/listings/:id/link',
      {
        schema: {
          operationId: 'linkListing',
          tags: ['listings', 'import'],
          description: 'Link a listing to an existing item. If the listing already sold, that counts as the item selling.',
          params: IdParams,
          body: z.object({ itemId: z.uuid() }),
          response: { 200: ListingDto },
        },
      },
      async (req) => {
        const listing = await inventory.linkListing(req.params.id, req.body.itemId);
        await photos.removeCovers([listing.id]);
        return toListingDto(listing);
      },
    );

    app.post(
      '/listings/:id/create-item',
      {
        schema: {
          operationId: 'createItemFromListing',
          tags: ['listings', 'import'],
          description: 'Create a new item from a listing in review (copies title, price, details and photos).',
          params: IdParams,
          response: { 200: z.object({ item: ItemDto, listing: ListingDto }).meta({ id: 'CreatedItem' }) },
        },
      },
      async (req) => {
        const { item, listing } = await inventory.createItemFromListing(req.params.id);
        await photos.removeCovers([listing.id]);
        return { item: toItemDto(item, []), listing: toListingDto(listing) };
      },
    );

    for (const [path, state, description] of [
      ['ignore', 'ignored', 'Stop tracking this listing. OpenVend will not link, import or delist it.'],
      ['unlink', 'review', 'Detach a listing from its item and put it back in the review queue.'],
    ] as const) {
      app.post(
        `/listings/:id/${path}`,
        { schema: { operationId: `${path}Listing`, tags: ['listings'], description, params: IdParams, response: { 200: ListingDto } } },
        async (req) => {
          const l = await db
            .updateTable('listing')
            // Detached from an item, it isn't that one. Brought back, it may still be what it was before.
            .set({
              rejected_items: sql<string[]>`CASE WHEN item_id IS NULL THEN rejected_items ELSE ARRAY[item_id] END`,
              item_id: null,
              link_state: state,
              updated_at: new Date(),
            })
            .where('id', '=', req.params.id)
            .returningAll()
            .executeTakeFirst();
          if (!l) throw new NotFoundError('listing');
          if (state === 'ignored') {
            await photos.removeCovers([l.id]);
            await listingReviewed(db, l);
          } else {
            await inventory.fetchCover(db, l);
          }
          return toListingDto(l);
        },
      );
    }
  };
