import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Services } from '../app.js';
import { requireUser } from '../http/auth.js';
import { PostingHoldDto, TagName } from '../http/dto.js';
import { type AccountSummary, ItemSelection } from '../inventory/bulk.js';

const count = () => z.number().int();

const SummaryDto = z
  .object({
    items: count(),
    accounts: z.array(
      z
        .object({
          accountId: z.uuid(),
          marketplace: z.string(),
          label: z.string(),
          /** It is connected, and something can post there. */
          canList: z.boolean(),
          hold: PostingHoldDto,
          /** Items that List puts in line, or leaves there. */
          toList: count(),
          alreadyUp: count(),
          /** Was live there and ended. List leaves those alone. */
          endedBefore: count(),
          /** Drafts, sold and archived items. */
          notForSale: count(),
          /** A post failed half way, and nobody has looked yet. List leaves those alone. */
          mayBeUp: count(),
          /** Listings that Take down ends. */
          toTakeDown: count(),
          /** Listings that OpenVend can't end there by itself. */
          staysUp: count(),
          /** Items in line that Take down calls off. */
          inLine: count(),
        })
        .meta({ id: 'SelectionAccount' }),
    ),
    tags: z.array(z.object({ name: z.string(), items: count() }).meta({ id: 'SelectionTag' })),
  })
  .meta({ id: 'SelectionSummary' });

const toSummaryDto = ({ account, ...counts }: AccountSummary) => ({
  accountId: account.id,
  marketplace: account.marketplace,
  label: account.label,
  ...counts,
});

/** Actions on many items at once. */
export const bulkRoutes =
  ({ db, bulk }: Services): FastifyPluginAsyncZod =>
  async (app) => {
    app.addHook('preHandler', requireUser(db));

    app.post(
      '/items/bulk/summary',
      {
        schema: {
          operationId: 'summarizeItems',
          tags: ['bulk'],
          description: 'What listing or taking down these items would do on each account, and their tags. Changes nothing.',
          body: z.object({ selection: ItemSelection }),
          response: { 200: SummaryDto },
        },
      },
      async (req) => {
        const { accounts, ...rest } = await bulk.summary(await bulk.resolve(req.body.selection));
        return { ...rest, accounts: accounts.map(toSummaryDto) };
      },
    );

    app.post(
      '/items/bulk/list',
      {
        schema: {
          operationId: 'listItemsOn',
          tags: ['bulk'],
          description:
            'Put items in line on these accounts. They go up at the pace and in the hours of the account, never at once. ' +
            'What is up already, was up before, or may be up stays as it is.',
          body: z.object({ selection: ItemSelection, accountIds: z.array(z.uuid()).min(1).max(100) }),
          response: { 200: z.object({ listings: count(), skipped: count() }).meta({ id: 'BulkListResult' }) },
        },
      },
      async (req) => bulk.list(await bulk.resolve(req.body.selection), [...new Set(req.body.accountIds)]),
    );

    app.post(
      '/items/bulk/take-down',
      {
        schema: {
          operationId: 'takeItemsDown',
          tags: ['bulk'],
          description:
            'End the live listings of these items where OpenVend can do that by itself, and take the items out of line where ' +
            'they aren\'t up yet. `skipped`: listings that stay up.',
          body: z.object({ selection: ItemSelection }),
          response: {
            200: z.object({ listings: count(), calledOff: count(), skipped: count() }).meta({ id: 'BulkTakeDownResult' }),
          },
        },
      },
      async (req) => bulk.takeDown(await bulk.resolve(req.body.selection)),
    );

    app.post(
      '/items/bulk/tags',
      {
        schema: {
          operationId: 'tagItems',
          tags: ['bulk'],
          description: 'Add tags to these items and take others off. Their other tags stay.',
          body: z.object({
            selection: ItemSelection,
            add: z.array(TagName).max(50).default([]),
            remove: z.array(TagName).max(500).default([]),
          }),
          response: { 200: z.object({ items: count() }).meta({ id: 'BulkTagResult' }) },
        },
      },
      async (req) => {
        const ids = await bulk.resolve(req.body.selection);
        await bulk.tag(ids, req.body.add, req.body.remove);
        return { items: ids.length };
      },
    );
  };
