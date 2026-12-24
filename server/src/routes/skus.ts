import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Services } from '../app.js';
import { requireAdmin, requireUser } from '../http/auth.js';
import { nextSku, skuSettings } from '../inventory/skus.js';

const SkuSettingsDto = z
  .object({
    prefix: z.string(),
    automatic: z.boolean(),
    /** What the next item gets. */
    next: z.string(),
  })
  .meta({ id: 'SkuSettings' });

export const skuRoutes =
  (s: Services): FastifyPluginAsyncZod =>
  async (app) => {
    const { db } = s;
    const settings = async () => {
      const current = await skuSettings(db);
      return { ...current, next: await nextSku(db, current.prefix) };
    };

    app.get(
      '/sku-settings',
      { schema: { operationId: 'getSkuSettings', tags: ['items'], response: { 200: SkuSettingsDto } }, preHandler: requireUser(db) },
      settings,
    );

    app.put(
      '/sku-settings',
      {
        schema: {
          operationId: 'setSkuSettings',
          tags: ['items'],
          description: 'How OpenVend numbers items: a prefix, then a number that counts up.',
          body: z.object({ prefix: z.string().trim().max(20), automatic: z.boolean() }),
          response: { 200: SkuSettingsDto },
        },
        preHandler: requireAdmin(db),
      },
      async (req) => {
        const values = { ...req.body, updated_at: new Date() };
        await db
          .insertInto('sku_settings')
          .values(values)
          .onConflict((oc) => oc.column('id').doUpdateSet(values))
          .execute();
        return settings();
      },
    );
  };
