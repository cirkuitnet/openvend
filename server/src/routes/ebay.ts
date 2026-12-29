import { randomBytes } from 'node:crypto';
import { AdapterError } from '@openvend/contract';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Services } from '../app.js';
import type { EbayConfig } from '../config.js';
import type { Account } from '../db/schema.js';
import { HttpError, requireUser } from '../http/auth.js';
import { AccountDto, IdParams, PostingDetailsDto, toAccountDto } from '../http/dto.js';
import { page } from '../http/page.js';
import { NotFoundError } from '../inventory/service.js';
import { resolveAlerts } from '../inventory/alerts.js';
import { sha256Hex } from '../lib/crypto.js';
import { EbayAdapter, ebayDescriptor } from '../marketplaces/ebay/adapter.js';
import { EbayClient, EbayRestError } from '../marketplaces/ebay/client.js';
import { type PreparedListing, prepareListing } from '../marketplaces/ebay/listing.js';
import { EbayPolicy, EbayPolicyDraft, EbayShippingService, PolicyChangedError, createPolicy, listPolicies, suggestPolicies, updatePolicy } from '../marketplaces/ebay/policies.js';
import { authorizeUrl, exchangeCode, parsePastedAuthResponse } from '../marketplaces/ebay/oauth.js';

const STATE_TTL_MS = 30 * 60_000;

/** eBay's challenge: hex SHA-256 of challengeCode + verificationToken + endpoint, in that order. */
export function deletionChallengeResponse(challengeCode: string, verificationToken: string, endpoint: string): string {
  return sha256Hex(challengeCode + verificationToken + endpoint);
}

const EbayCategoryDto = z.object({ id: z.string(), name: z.string(), path: z.string() }).meta({ id: 'EbayCategory' });

const EbayFormDto = z.object({
  /** The details as sent, completed with what the item and eBay's suggestions say. */
  details: PostingDetailsDto,
  /** What eBay won't do without, in words. */
  missing: z.array(z.string()),
  conditions: z.array(z.object({ id: z.string(), name: z.string() }).meta({ id: 'EbayCondition' })),
  aspects: z.array(
    z
      .object({
        name: z.string(),
        required: z.boolean(),
        multiple: z.boolean(),
        /** Takes values that aren't in the list. */
        freeText: z.boolean(),
        maxLength: z.number().int(),
        values: z.array(z.string()),
      })
      .meta({ id: 'EbayAspect' }),
  ),
}).meta({ id: 'EbayForm' });

const toFormDto = ({ form, details, missing }: PreparedListing): z.infer<typeof EbayFormDto> => ({
  details,
  missing,
  conditions: form?.conditions ?? [],
  aspects: form?.aspects ?? [],
});

const PrepareBody = z
  .object({
    /** An item that is here already: its photos, and what it was copied from, say more about it. */
    itemId: z.uuid().optional(),
    title: z.string().max(500),
    /** Only for the AI. */
    description: z.string().max(100_000).optional(),
    brand: z.string().max(200).nullable().optional(),
    size: z.string().max(100).nullable().optional(),
    condition: z.string().max(200).nullable().optional(),
    category: z.string().max(500).nullable().optional(),
    details: PostingDetailsDto.optional(),
  })
  .meta({ id: 'PrepareEbayListingBody' });

/** eBay's trouble, in words the app can show. Not 502: Cloudflare puts its own error page in place of those. */
async function asking<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof PolicyChangedError) throw new HttpError(409, 'This policy has changed on eBay. Close this and tap Refresh.');
    if (!(err instanceof AdapterError)) throw err;
    if (err.code === 'auth_required') throw new HttpError(409, 'eBay signed OpenVend out. Sign in again under Marketplaces.');
    if (err.code === 'transient') throw new HttpError(424, "eBay doesn't answer right now. Try again in a minute.");
    throw new HttpError(424, err instanceof EbayRestError ? `eBay: ${err.explanation}` : err.message);
  }
}

/** One policy says one thing: shipping, payment or returns. */
function checkDraft(d: EbayPolicyDraft): void {
  if ([d.shipping, d.payment, d.returns].filter(Boolean).length !== 1) throw new HttpError(400, 'Give either shipping, payment or returns');
  if (d.shipping?.cost === 'flat' && !d.shipping.priceCents) throw new HttpError(400, 'A flat rate needs a price');
}

export const ebayRoutes =
  (s: Services): FastifyPluginAsyncZod =>
  async (app) => {
    const { db, sealer, jobs } = s;

    function config(): EbayConfig {
      if (!s.config.ebay) {
        throw new HttpError(503, 'eBay is not configured: set EBAY_CLIENT_ID, EBAY_CLIENT_SECRET and EBAY_RUNAME');
      }
      return s.config.ebay;
    }

    /** Exchange the code, find out whose account it is, store the tokens, start an import. */
    async function finish(state: string, code: string): Promise<Account> {
      const cfg = config();
      const pending = await db
        .deleteFrom('oauth_state')
        .where('state', '=', state)
        .where('marketplace', '=', 'ebay')
        .returningAll()
        .executeTakeFirst();
      if (!pending || pending.expires_at < new Date()) {
        throw new HttpError(400, 'This eBay sign-in link expired or was already used. Start again from OpenVend.');
      }
      const creds = await exchangeCode(cfg, code, s.fetch);
      const client = new EbayClient(cfg, creds, async () => {}, s.fetch);
      const ebayUserId = await EbayAdapter.whoAmI(client);

      const account = await db.transaction().execute(async (trx) => {
        if (pending.account_id) {
          const target = await trx
            .selectFrom('marketplace_account')
            .selectAll()
            .where('id', '=', pending.account_id)
            .executeTakeFirst();
          if (target?.external_user_id && target.external_user_id !== ebayUserId) {
            throw new HttpError(409, `You signed in to eBay as ${ebayUserId}, but this account is ${target.external_user_id}.`);
          }
        }
        return trx
          .insertInto('marketplace_account')
          .values({
            marketplace: 'ebay',
            label: `eBay: ${ebayUserId}${cfg.env === 'sandbox' ? ' (sandbox)' : ''}`,
            external_user_id: ebayUserId,
            status: 'connected',
            credentials: sealer.seal(creds),
          })
          .onConflict((oc) =>
            oc.columns(['marketplace', 'external_user_id']).doUpdateSet({
              status: 'connected',
              status_reason: null,
              credentials: sealer.seal(creds),
              updated_at: new Date(),
            }),
          )
          .returningAll()
          .executeTakeFirstOrThrow();
      });
      await resolveAlerts(db, { kinds: ['auth_required', 'checkpoint'], accountId: account.id });
      await jobs.enqueueForAccount(account.id, 'import_listings', { priority: 5 });
      await jobs.enqueueForAccount(account.id, 'check_sales');
      await s.posting.remindOfSetup(db, account);
      return account;
    }

    app.post(
      '/marketplaces/ebay/connect',
      {
        schema: {
          operationId: 'connectEbay',
          tags: ['ebay'],
          description:
            'Start connecting an eBay seller account. Open authorizeUrl in a browser where the seller can sign in to eBay.',
          body: z.object({ accountId: z.uuid().optional() }).default({}),
          response: {
            200: z
              .object({ authorizeUrl: z.url(), state: z.string(), expiresAt: z.iso.datetime({ offset: true }) })
              .meta({ id: 'EbayConnect' }),
          },
        },
        preHandler: requireUser(db),
      },
      async (req) => {
        const cfg = config();
        const state = randomBytes(24).toString('base64url');
        const expiresAt = new Date(Date.now() + STATE_TTL_MS);
        await db
          .insertInto('oauth_state')
          .values({
            state,
            marketplace: 'ebay',
            user_id: req.user!.id,
            account_id: req.body.accountId ?? null,
            expires_at: expiresAt,
          })
          .execute();
        return { authorizeUrl: authorizeUrl(cfg, state), state, expiresAt: expiresAt.toISOString() };
      },
    );

    // The "auth accepted URL" of the RuName points here when the server has HTTPS.
    app.get(
      '/marketplaces/ebay/oauth/callback',
      {
        schema: {
          operationId: 'ebayOauthCallback',
          tags: ['ebay'],
          description: "eBay redirects here after consent (set as the RuName's auth accepted URL).",
          querystring: z.object({
            code: z.string().optional(),
            state: z.string().optional(),
            error: z.string().optional(),
            error_description: z.string().optional(),
          }),
        },
      },
      async (req, reply) => {
        reply.type('text/html; charset=utf-8');
        const { code, state, error, error_description } = req.query;
        if (error || !code || !state) {
          return reply
            .code(400)
            .send(page('eBay not connected', error_description ?? error ?? 'eBay did not send an authorization code.'));
        }
        try {
          const account = await finish(state, code);
          return reply.send(page('eBay connected', `${account.label} is connected. OpenVend is importing its listings; you can close this window.`));
        } catch (err) {
          const message = err instanceof HttpError || err instanceof AdapterError ? err.message : 'Something went wrong.';
          if (!(err instanceof HttpError)) req.log.error({ err }, 'eBay OAuth callback failed');
          return reply.code(err instanceof HttpError ? err.statusCode : 502).send(page('eBay not connected', message));
        }
      },
    );

    app.post(
      '/marketplaces/ebay/oauth/complete',
      {
        schema: {
          operationId: 'completeEbayConnect',
          tags: ['ebay'],
          description:
            "For servers without HTTPS: leave the RuName on eBay's default success page, then paste the URL of that page (or just the code) here.",
          body: z.object({ response: z.string().min(1).max(4000), state: z.string().optional() }),
          response: { 200: AccountDto },
        },
        preHandler: requireUser(db),
      },
      async (req) => {
        const parsed = parsePastedAuthResponse(req.body.response);
        if (!parsed) throw new HttpError(400, 'No authorization code in what was pasted');
        let state = parsed.state ?? req.body.state ?? null;
        if (!state) {
          // eBay's default page may drop the state; take this user's latest pending sign-in.
          const latest = await db
            .selectFrom('oauth_state')
            .select('state')
            .where('user_id', '=', req.user!.id)
            .where('marketplace', '=', 'ebay')
            .where('expires_at', '>', new Date())
            .orderBy('created_at', 'desc')
            .executeTakeFirst();
          state = latest?.state ?? null;
        }
        if (!state) throw new HttpError(400, 'No pending eBay sign-in. Start again from OpenVend.');
        return toAccountDto(await finish(state, parsed.code), ebayDescriptor);
      },
    );

    /** What the calls about an account's policies need. */
    async function policyContext(accountId: string) {
      const cfg = config();
      const account = await db.selectFrom('marketplace_account').selectAll().where('id', '=', accountId).where('marketplace', '=', 'ebay').executeTakeFirst();
      if (!account) throw new NotFoundError('account');
      const { client } = await s.ebay!.context(account);
      return { client, site: { marketplaceId: s.ebay!.catalog.marketplaceId, currency: cfg.currency } };
    }

    app.get(
      '/accounts/:id/ebay-policies',
      {
        schema: {
          operationId: 'listEbayPolicies',
          tags: ['ebay'],
          description: 'The business policies of an eBay account: how its listings can be shipped, paid and returned.',
          params: IdParams,
          response: {
            200: z
              .object({
                /** False: the seller doesn't use business policies yet. Adding one switches them on. */
                available: z.boolean(),
                shipping: z.array(EbayPolicy),
                payment: z.array(EbayPolicy),
                returns: z.array(EbayPolicy),
                /** Common ones the seller doesn't have, ready to add. */
                suggestions: z
                  .object({ shipping: z.array(EbayPolicyDraft), payment: z.array(EbayPolicyDraft), returns: z.array(EbayPolicyDraft) })
                  .meta({ id: 'EbayPolicySuggestions' }),
                /** What a shipping policy can ship with. Empty when eBay doesn't say. */
                services: z.array(EbayShippingService),
                currency: z.string(),
                /** eBay's page to manage them. */
                manageUrl: z.url(),
              })
              .meta({ id: 'EbayPolicies' }),
          },
        },
        preHandler: requireUser(db),
      },
      async (req) =>
        asking(async () => {
          const { client, site } = await policyContext(req.params.id);
          const [policies, services] = await Promise.all([
            listPolicies(client, site),
            s.ebay!.shippingServices.list(client).catch((err: unknown) => {
              // The policies there are can still be chosen.
              req.log.warn({ err }, "couldn't get eBay's shipping services");
              return [];
            }),
          ]);
          return {
            ...policies,
            suggestions: suggestPolicies(policies, services, site),
            services,
            currency: site.currency,
            manageUrl: client.policiesUrl(policies.available),
          };
        }),
    );

    app.post(
      '/accounts/:id/ebay-policies',
      {
        schema: {
          operationId: 'createEbayPolicy',
          tags: ['ebay'],
          description: "Add a business policy to the seller's eBay account. Switches business policies on first when they are off.",
          params: IdParams,
          body: EbayPolicyDraft,
          response: { 200: EbayPolicy },
        },
        preHandler: requireUser(db),
      },
      async (req) => {
        checkDraft(req.body);
        return asking(async () => {
          const { client, site } = await policyContext(req.params.id);
          const services = req.body.shipping ? await s.ebay!.shippingServices.list(client) : [];
          return createPolicy(client, req.body, services, site);
        });
      },
    );

    app.put(
      '/accounts/:id/ebay-policies/:policyId',
      {
        schema: {
          operationId: 'updateEbayPolicy',
          tags: ['ebay'],
          description: 'Change what a business policy says. eBay applies it to the live listings that use it too. Its name stays.',
          params: IdParams.extend({ policyId: z.string().regex(/^\d+$/) }),
          body: z.object({
            /** What it said when someone started to change it. Refused when that is no longer so. */
            before: EbayPolicyDraft,
            after: EbayPolicyDraft,
          }),
          response: { 200: EbayPolicy },
        },
        preHandler: requireUser(db),
      },
      async (req) => {
        const { before, after } = req.body;
        checkDraft(after);
        return asking(async () => {
          const { client, site } = await policyContext(req.params.id);
          const services = after.shipping ? await s.ebay!.shippingServices.list(client) : [];
          return updatePolicy(client, req.params.policyId, before, after, services, site);
        });
      },
    );

    app.get(
      '/marketplaces/ebay/categories',
      {
        schema: {
          operationId: 'findEbayCategories',
          tags: ['ebay'],
          description: "eBay's best categories for some words. A category number finds itself.",
          querystring: z.object({ q: z.string().max(500) }),
          response: { 200: z.array(EbayCategoryDto) },
        },
        preHandler: requireUser(db),
      },
      async (req) => {
        config();
        return asking(() => s.ebay!.catalog.suggest(req.query.q));
      },
    );

    app.post(
      '/marketplaces/ebay/prepare',
      {
        schema: {
          operationId: 'prepareEbayListing',
          tags: ['ebay'],
          description: 'What eBay asks about an item, with the answers OpenVend would give. Saves nothing and lists nothing.',
          body: PrepareBody,
          response: { 200: EbayFormDto },
        },
        preHandler: requireUser(db),
      },
      async (req) => {
        config();
        const { details, itemId, description: _, ...facts } = req.body;
        const attributes = itemId ? await s.ebay!.filler.attributes(itemId) : undefined;
        return toFormDto(await asking(() => prepareListing(s.ebay!.catalog, { ...facts, attributes }, details ?? {})));
      },
    );

    app.post(
      '/marketplaces/ebay/fill',
      {
        schema: {
          operationId: 'fillEbayListing',
          tags: ['ebay'],
          description:
            'Like prepareEbayListing, but the connected AI also answers what is still empty, from the text and the photos the item has, ' +
            'and estimates the weight. Its answers are named in `details.suggested`. Saves nothing and lists nothing.',
          body: PrepareBody,
          response: { 200: EbayFormDto },
        },
        preHandler: requireUser(db),
      },
      async (req) => {
        config();
        const { details, itemId, description, ...facts } = req.body;
        const { filler } = s.ebay!;
        const [attributes, photoIds] = itemId ? await Promise.all([filler.attributes(itemId), filler.photoIds(itemId)]) : [undefined, []];
        return toFormDto(await asking(() => filler.fill({ ...facts, description, attributes }, details ?? {}, photoIds)));
      },
    );

    // Marketplace Account Deletion notifications, for servers reachable from the internet.
    // OpenVend stores no data about eBay buyers, so there is nothing to delete: acknowledge.
    const deletion = s.config.ebay?.deletion;
    if (deletion) {
      app.get(
        '/marketplaces/ebay/account-deletion',
        { schema: { tags: ['ebay'], hide: true, querystring: z.object({ challenge_code: z.string().min(1) }) } },
        async (req, reply) =>
          reply
            .type('application/json')
            .send(
              JSON.stringify({
                challengeResponse: deletionChallengeResponse(
                  req.query.challenge_code,
                  deletion.verificationToken,
                  deletion.endpoint,
                ),
              }),
            ),
      );
      app.post(
        '/marketplaces/ebay/account-deletion',
        { schema: { tags: ['ebay'], hide: true } },
        async (req, reply) => {
          req.log.info('eBay marketplace account deletion notification received (no buyer data stored)');
          return reply.code(204).send();
        },
      );
    }
  };
