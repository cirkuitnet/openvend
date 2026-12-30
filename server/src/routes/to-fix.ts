import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Services } from '../app.js';
import { requireUser } from '../http/auth.js';
import { IdParams, ItemMarketplaceDto, Paging, PostingDetailsDto, toItemMarketplaceDto } from '../http/dto.js';
import { coversOf } from '../inventory/photos.js';
import { ItemQuery, ItemSort } from '../inventory/search.js';
import { NotFoundError } from '../inventory/service.js';
import { FIX_KINDS, type Problem } from '../inventory/to-fix.js';
import { ASKED_FOR } from '../jobs/pacing.js';
import { ListingFieldDto } from './marketplaces.js';

const ProblemDto = z
  .object({
    /**
     * `photo`: none, or none large enough, see `message`. `title`: longer than `titleMax`. `field`: an answer the marketplace needs, see `field`. `item`: turned down, see
     * `message`. `failed`: anything else, which trying again may solve. `may_be_up`: someone has to look there first.
     */
    kind: z.enum(FIX_KINDS).meta({ id: 'FixKind' }),
    accounts: z.array(
      z
        .object({
          accountId: z.uuid(),
          marketplace: z.string(),
          label: z.string(),
          /** The answers so far. Send them along when adding one. */
          details: PostingDetailsDto,
          /** Written for this marketplace. Null: the item's own. */
          ownTitle: z.string().nullable(),
        })
        .meta({ id: 'FixAccount' }),
    ),
    /** At most one: the field to fill in. */
    fields: z.array(ListingFieldDto),
    titleMax: z.number().int().optional(),
    message: z.string().optional(),
    /** For `item`: the marketplace asks something that nobody answered yet. */
    needsDetails: z.boolean().default(false),
    /** For `failed`: the account isn't ready, and this page of the marketplace settles it. */
    accountUrl: z.string().optional(),
  })
  .meta({ id: 'Fix' });

const toProblemDto = (p: Problem): z.infer<typeof ProblemDto> => ({
  kind: p.kind,
  accounts: p.accounts.map(({ account, details, title }) => ({
    accountId: account.id,
    marketplace: account.marketplace,
    label: account.label,
    details,
    ownTitle: title,
  })),
  fields: p.field ? [p.field] : [],
  titleMax: p.kind === 'title' ? (p.titleMax ?? undefined) : undefined,
  message: p.message ?? undefined,
  needsDetails: p.needsDetails,
  accountUrl: p.accountUrl ?? undefined,
});

const ToFixPage = z
  .object({
    total: z.number().int(),
    /** Items that "Try again" puts back in line, on this page or not. */
    failed: z.number().int(),
    items: z.array(
      z
        .object({
          id: z.uuid(),
          title: z.string(),
          currency: z.string(),
          coverPhotoUrl: z.string().nullable(),
          fixes: z.array(ProblemDto),
        })
        .meta({ id: 'ItemToFix' }),
    ),
  })
  .meta({ id: 'ToFixPage' });

/** Items that can't go up until a person does something. */
export const toFixRoutes =
  ({ db, jobs, posting, toFix }: Services): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook('preHandler', requireUser(db));

    app.get(
      '/items/to-fix',
      {
        schema: {
          operationId: 'listItemsToFix',
          tags: ['to-fix'],
          description:
            'Items that are meant to go up somewhere but lack something, or failed. Once it is filled in with updateItem or a ' +
            'photo upload, an item is back in line.',
          querystring: Paging.extend({ ...ItemQuery.shape, sort: ItemSort.optional() }),
          response: { 200: ToFixPage },
        },
      },
      async (req) => {
        const { sort, limit, offset, ...query } = req.query;
        const { total, failed, items } = await toFix.page(query, sort, limit, offset);
        const covers = await coversOf(db, items.map((i) => i.item.id));
        return {
          total,
          failed,
          items: items.map(({ item, problems }) => ({
            id: item.id,
            title: item.title,
            currency: item.currency.trim(),
            coverPhotoUrl: covers.get(item.id) ?? null,
            fixes: problems.map(toProblemDto),
          })),
        };
      },
    );

    app.post(
      '/items/to-fix/retry',
      {
        schema: {
          operationId: 'retryFailedItems',
          tags: ['to-fix'],
          description: "Put back in line what failed for no fault of the item. What may be up already isn't tried again.",
          response: { 200: z.object({ items: z.number().int() }).meta({ id: 'RetryResult' }) },
        },
      },
      async () => ({ items: await toFix.retry() }),
    );

    app.post(
      '/items/:id/settle',
      {
        schema: {
          operationId: 'settleListing',
          tags: ['to-fix'],
          description:
            'Someone looked whether an item that failed is up on an account. If it isn\'t, it goes back in line. If it is, it is not ' +
            'listed again, and an import brings the listing in.',
          params: IdParams,
          body: z.object({ accountId: z.uuid(), isUp: z.boolean() }),
          response: { 200: ItemMarketplaceDto },
        },
      },
      async (req) => {
        const { accountId, isUp } = req.body;
        const account = await db.selectFrom('marketplace_account').selectAll().where('id', '=', accountId).executeTakeFirst();
        if (!account) throw new NotFoundError('account');
        if (!(await posting.choice(req.params.id, account))) throw new NotFoundError('item');
        await posting.settle(req.params.id, account, isUp);
        if (isUp && account.status === 'connected' && !(await jobs.importWaitsUntil(account.id))) {
          await jobs.enqueueForAccount(account.id, 'import_listings', { priority: ASKED_FOR });
        }
        return toItemMarketplaceDto((await posting.choice(req.params.id, account))!);
      },
    );
  };
