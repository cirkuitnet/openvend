import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Services } from '../app.js';
import { addSamples, wipe } from '../dev/test-data.js';
import { requireAdmin } from '../http/auth.js';
import { Ok } from '../http/dto.js';

/** Only registered in dev mode (app.ts). */
export const devRoutes =
  (s: Services): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook('preHandler', requireAdmin(s.db));

    app.post(
      '/dev/samples',
      {
        schema: {
          operationId: 'addSampleItems',
          tags: ['dev'],
          description: 'Dev mode only: add made-up items to test with.',
          response: { 200: z.object({ added: z.number().int() }).meta({ id: 'SamplesAdded' }) },
        },
      },
      async () => ({ added: await addSamples(s) }),
    );

    app.post(
      '/dev/wipe',
      {
        schema: {
          operationId: 'wipeTestData',
          tags: ['dev'],
          description: 'Dev mode only: delete all items, photos, listings, sales, alerts and jobs. Users, settings and connected accounts stay.',
          response: { 200: Ok },
        },
      },
      async () => {
        await wipe(s);
        return { ok: true as const };
      },
    );
  };
