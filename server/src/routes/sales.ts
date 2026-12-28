import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Services } from '../app.js';
import { requireUser } from '../http/auth.js';
import { IdParams, Ok, Paging } from '../http/dto.js';

const SaleToHandOver = z
  .object({
    id: z.uuid(),
    /** Null until the listing it sold on is linked to an item. */
    itemId: z.uuid().nullable(),
    title: z.string(),
    coverPhotoUrl: z.string().nullable(),
    /** Null: sold somewhere OpenVend doesn't know. */
    marketplace: z.string().nullable(),
    quantity: z.number().int(),
    /** What it went for, or was listed for where the marketplace doesn't say. */
    priceCents: z.number().int().nullable(),
    currency: z.string().nullable(),
    /** The buyer committed but hasn't paid. */
    awaitingPayment: z.boolean(),
    soldAt: z.iso.datetime({ offset: true }),
    /** The other places it was up when it sold. Empty when there were none, or when some are left to sell. */
    elsewhere: z.array(
      z.object({ marketplace: z.string(), state: z.enum(['down', 'coming_down', 'up']).meta({ id: 'ElsewhereState' }) }).meta({ id: 'Elsewhere' }),
    ),
  })
  .meta({ id: 'SaleToHandOver' });

export const saleRoutes =
  (s: Services): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook('preHandler', requireUser(s.db));

    app.get(
      '/sales/to-hand-over',
      {
        schema: {
          operationId: 'listSalesToHandOver',
          tags: ['sales'],
          description: 'What sold and still has to be sent or handed to its buyer, the newest first.',
          querystring: Paging,
          response: { 200: z.object({ total: z.number().int(), sales: z.array(SaleToHandOver) }).meta({ id: 'SalesToHandOver' }) },
        },
      },
      async (req) => {
        const [total, sales] = await Promise.all([s.sales.count(), s.sales.list(req.query)]);
        return {
          total,
          sales: sales.map(({ sale, ...shown }) => ({
            id: sale.id,
            marketplace: sale.marketplace,
            quantity: sale.quantity,
            awaitingPayment: sale.awaiting_payment,
            soldAt: sale.sold_at.toISOString(),
            ...shown,
          })),
        };
      },
    );

    app.put(
      '/sales/:id/handed-over',
      {
        schema: {
          operationId: 'setSaleHandedOver',
          tags: ['sales'],
          description: 'The buyer has it, or it is on its way. `false` takes that back.',
          params: IdParams,
          body: z.object({ handedOver: z.boolean() }),
          response: { 200: Ok },
        },
      },
      async (req) => {
        await s.sales.setHandedOver(req.params.id, req.body.handedOver);
        return { ok: true as const };
      },
    );

    app.post(
      '/renewals/due',
      {
        schema: {
          operationId: 'renewDue',
          tags: ['listings'],
          description:
            'Put the listings that are old enough in line to be renewed, on accounts that do not renew by themselves, ' +
            "as many as each account's daily limit has room for. The oldest first.",
          response: { 200: z.object({ listings: z.number().int() }).meta({ id: 'RenewDueResult' }) },
        },
      },
      async () => ({ listings: await s.renew.requestDue() }),
    );
  };
