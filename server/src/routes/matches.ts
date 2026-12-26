import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { createReadStream } from 'node:fs';
import { z } from 'zod';
import type { Services } from '../app.js';
import { requireUser } from '../http/auth.js';
import { DuplicateReasonDto, IdParams, ListingStatusDto, Paging } from '../http/dto.js';
import { NotFoundError } from '../inventory/service.js';

const MatchFrom = z
  .object({ kind: z.enum(['listing', 'item']).meta({ id: 'MatchKind' }), id: z.uuid() })
  .meta({ id: 'MatchFrom' });

const MatchSide = z
  .object({
    ...MatchFrom.shape,
    title: z.string(),
    photoUrl: z.string().nullable(),
    sku: z.string().nullable(),
    size: z.string().nullable(),
    sold: z.boolean(),
    priceCents: z.number().int().nullable(),
    currency: z.string().nullable(),
    listings: z.array(
      z
        .object({
          marketplace: z.string(),
          status: ListingStatusDto,
          priceCents: z.number().int().nullable(),
          currency: z.string().nullable(),
          url: z.string().nullable(),
        })
        .meta({ id: 'MatchListing' }),
    ),
  })
  .meta({ id: 'MatchSide' });

export const matchRoutes =
  (s: Services): FastifyPluginAsyncZod =>
  async (app) => {
    const { db, matches, photos } = s;
    app.addHook('preHandler', requireUser(db));

    app.get(
      '/matches',
      {
        schema: {
          operationId: 'listMatches',
          tags: ['matches'],
          description:
            'What may be the same: imported listings that look like an item, and items that look alike. Those that are ' +
            'safe to link (the same photo, and nothing speaks against it) come first, as `suggested`. Nothing is linked ' +
            'until someone says so.',
          querystring: Paging,
          response: {
            200: z
              .object({
                total: z.number().int(),
                matches: z.array(
                  z
                    .object({
                      from: MatchSide,
                      /** The items it may be, best first. The one chosen stays. None: nothing looks like it any more. */
                      items: z.array(MatchSide),
                      /** What speaks for the first one. */
                      reasons: z.array(DuplicateReasonDto),
                      suggested: z.boolean(),
                    })
                    .meta({ id: 'Match' }),
                ),
              })
              .meta({ id: 'Matches' }),
          },
        },
      },
      async (req) => matches.list(req.query),
    );

    app.post(
      '/matches/link',
      {
        schema: {
          operationId: 'linkMatches',
          tags: ['matches'],
          description:
            'These are the same. A listing is linked to the item. An item is merged into the other one, which takes over its ' +
            'listings, sales, tags, photos and missing details. Whatever has changed in the meantime is skipped.',
          body: z.object({
            matches: z.array(z.object({ from: MatchFrom, itemId: z.uuid() }).meta({ id: 'MatchChoice' })).min(1).max(500),
          }),
          response: { 200: z.object({ linked: z.number().int(), skipped: z.number().int() }).meta({ id: 'LinkedMatches' }) },
        },
      },
      async (req) => matches.link(req.body.matches),
    );

    app.post(
      '/matches/different',
      {
        schema: {
          operationId: 'separateMatch',
          tags: ['matches'],
          description:
            "Not the same: don't ask again. A listing moves on to the next item it may be. After the last one, or without " +
            '`itemId`, it becomes a new item.',
          body: z.object({ from: MatchFrom, itemId: z.uuid().nullable() }),
          response: {
            200: z
              .object({ createdItem: z.object({ id: z.uuid(), title: z.string() }).nullable() })
              .meta({ id: 'SeparatedMatch' }),
          },
        },
      },
      async (req) => matches.different(req.body),
    );

    app.get(
      '/listings/:id/cover',
      {
        schema: {
          operationId: 'getListingCover',
          tags: ['matches'],
          description: 'A small copy of the cover of a listing under review.',
          params: IdParams,
          // The app adds it to every photo it shows small.
          querystring: z.object({ size: z.enum(['small']).optional() }),
        },
      },
      async (req, reply) => {
        const l = await db.selectFrom('listing').select('cover_stored').where('id', '=', req.params.id).executeTakeFirst();
        if (!l?.cover_stored) throw new NotFoundError('cover');
        return reply
          .headers({ 'cache-control': 'private, max-age=86400', 'content-type': 'image/jpeg' })
          .send(createReadStream(photos.coverPath(req.params.id)));
      },
    );
  };
