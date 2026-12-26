import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Services } from '../app.js';
import { requireUser } from '../http/auth.js';
import { DuplicateReasonDto, IdParams, ItemCardDto, Ok } from '../http/dto.js';

export const duplicateRoutes =
  (s: Services): FastifyPluginAsyncZod =>
  async (app) => {
    const { db, duplicates } = s;
    app.addHook('preHandler', requireUser(db));

    app.get(
      '/duplicates',
      {
        schema: {
          operationId: 'listDuplicates',
          tags: ['items'],
          description:
            'Items for sale that may be in OpenVend twice: the same cover photo, or the same title, size and price. At most 100 pairs.',
          response: {
            200: z
              .object({
                total: z.number().int(),
                pairs: z.array(
                  z
                    .object({
                      reasons: z.array(DuplicateReasonDto),
                      /** Two items, the newer one first. */
                      items: z.array(ItemCardDto),
                    })
                    .meta({ id: 'DuplicatePair' }),
                ),
              })
              .meta({ id: 'Duplicates' }),
          },
        },
      },
      async () => duplicates.list(),
    );

    app.post(
      '/duplicates/dismiss',
      {
        schema: {
          operationId: 'dismissDuplicate',
          tags: ['items'],
          description: 'These two are different items: stop suggesting that they are one.',
          body: z.object({ itemId: z.uuid(), otherId: z.uuid() }),
          response: { 200: Ok },
        },
      },
      async (req) => {
        await duplicates.dismiss(req.body.itemId, req.body.otherId);
        s.matches.forget();
        return { ok: true as const };
      },
    );

    app.post(
      '/items/:id/merge',
      {
        schema: {
          operationId: 'mergeItems',
          tags: ['items'],
          description:
            'These two are one item. Keeps this one, moves the listings, sales, tags and other photos of the other one to it, ' +
            'fills in details it lacks, and deletes the other one. Nothing changes on a marketplace.',
          params: IdParams,
          body: z.object({ otherId: z.uuid() }),
          response: { 200: Ok },
        },
      },
      async (req) => {
        await duplicates.merge(req.params.id, req.body.otherId);
        s.matches.forget();
        return { ok: true as const };
      },
    );
  };
