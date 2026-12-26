import type { MarketplaceDescriptor } from '@openvend/contract';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Services } from '../app.js';
import { requireUser } from '../http/auth.js';
import { ExecutorDto, PostingDetailsDto } from '../http/dto.js';
import { NotFoundError } from '../inventory/service.js';

const MarketplaceDto = z.object({
  id: z.string(),
  /** Short, for buttons and lists. */
  name: z.string(),
  displayName: z.string(),
  executor: ExecutorDto,
  auth: z.enum(['oauth', 'browser_session']),
  jobTypes: z.array(z.string()),
  salesPollMinutes: z.number(),
  importPollMinutes: z.number(),
  /** Characters a title can have there. */
  titleMax: z.number().int().optional(),
  /** Prices there have no cents, and are rounded. */
  wholePrices: z.boolean(),
  /** The lowest price it takes. */
  minPriceCents: z.number().int().optional(),
  /** What it asks about an item, for a tooltip. Missing: nothing. */
  asks: z.string().optional(),
  /** Where a seller sees everything they have up there. */
  listingsUrl: z.string().optional(),
  /** Old listings can be renewed there, once an account's worker is new enough. */
  canRenew: z.boolean(),
  /** What an account needs before anything can be listed, while its posting hold is `setup`. */
  setupHint: z.string().optional(),
  /** Set when it can't be used until someone changes the server: what is needed. */
  serverSetup: z.string().optional(),
  serverSetupUrl: z.string().optional(),
}).meta({ id: 'Marketplace' });

const toMarketplaceDto = (d: MarketplaceDescriptor): z.infer<typeof MarketplaceDto> => ({
  id: d.id,
  name: d.name,
  displayName: d.displayName,
  executor: d.executor,
  auth: d.auth,
  jobTypes: [...d.jobTypes],
  salesPollMinutes: d.salesPollMinutes,
  importPollMinutes: d.importPollMinutes,
  titleMax: d.text?.titleMax,
  wholePrices: d.price?.wholeUnits ?? false,
  minPriceCents: d.price?.minCents,
  asks: d.asks,
  listingsUrl: d.listingsUrl,
  canRenew: d.renew !== null && d.jobTypes.includes('renew_listings'),
  setupHint: d.setup?.hint,
});

export const ListingFieldDto = z
  .object({
    /** `category` and `condition` are answered in the details of that name, anything else in `aspects`. */
    id: z.string(),
    label: z.string(),
    /** Empty: any text. */
    options: z.array(z.object({ id: z.string(), name: z.string() }).meta({ id: 'ListingOption' })),
    /** What to say when it is still empty, as in "a condition". Missing: it can be left out. */
    needs: z.string().optional(),
  })
  .meta({ id: 'ListingField' });

const PrepareBody = z.object({
  title: z.string().max(500),
  brand: z.string().max(200).nullable().optional(),
  size: z.string().max(100).nullable().optional(),
  condition: z.string().max(200).nullable().optional(),
  category: z.string().max(500).nullable().optional(),
  details: PostingDetailsDto.optional(),
});

export const marketplaceRoutes =
  ({ db, registry }: Services): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook('preHandler', requireUser(db));

    app.get(
      '/marketplaces',
      {
        schema: {
          operationId: 'listMarketplaces',
          tags: ['marketplaces'],
          description:
            'Every marketplace, with what the app has to know about it. One with a `serverSetup` can only be used once that is done.',
          response: { 200: z.array(MarketplaceDto) },
        },
      },
      async () => [
        ...registry.list().map(toMarketplaceDto),
        ...registry.listUnavailable().map(({ descriptor, setup }) => ({
          ...toMarketplaceDto(descriptor),
          serverSetup: setup.text,
          serverSetupUrl: setup.url,
        })),
      ],
    );

    const prepare = (id: string, { details, ...item }: z.infer<typeof PrepareBody>) => {
      const form = registry.prepare(id, item, details ?? {});
      if (!form) throw new NotFoundError('form');
      return form;
    };

    app.post(
      '/marketplaces/:id/prepare',
      {
        schema: {
          operationId: 'prepareListing',
          tags: ['marketplaces'],
          description:
            'What a marketplace asks about an item, with the answers OpenVend would give. Saves nothing and lists nothing. eBay has its own form.',
          params: z.object({ id: z.string() }),
          body: PrepareBody,
          response: {
            200: z
              .object({ fields: z.array(ListingFieldDto), details: PostingDetailsDto, missing: z.array(z.string()) })
              .meta({ id: 'ListingForm' }),
          },
        },
      },
      async (req) => prepare(req.params.id, req.body),
    );

    // Android apps up to build 4 ask here.
    app.post(
      '/marketplaces/facebook/prepare',
      { schema: { hide: true, body: PrepareBody } },
      async (req) => {
        const form = prepare('facebook', req.body);
        const names = (field: string) => form.fields.find((f) => f.id === field)!.options.map((o) => o.name);
        return { ...form, categories: names('category'), conditions: names('condition') };
      },
    );
  };
