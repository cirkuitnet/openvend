import { AdapterError, ClaimRequest, ClaimedJob, CompleteRequest, CoversRequest, FailRequest, HeartbeatRequest, type PostListingPayload, ProgressRequest } from '@openvend/contract';
import type { FastifyPluginAsyncZod, ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Services } from '../app.js';
import { json } from '../db/index.js';
import type { Job, Worker } from '../db/schema.js';
import { HttpError, requireAdmin, requireWorker } from '../http/auth.js';
import { IdParams, Ok, WorkerDto, WorkerKindDto, toWorkerDto } from '../http/dto.js';
import { hashToken, newToken } from '../lib/crypto.js';
import { raiseAlert } from '../inventory/alerts.js';
import { NotFoundError } from '../inventory/service.js';
import { photoForListing } from '../inventory/photos.js';
import { readable } from '../jobs/queue.js';
import { isQuiet, pacingOf } from '../jobs/pacing.js';
import { InvalidResultError } from '../jobs/service.js';

const LEASE_SECONDS = 300;

/** Visits that change nothing on a marketplace, so ending one early loses only time. */
const READS_ONLY: ReadonlySet<string> = new Set(['import_listings', 'check_sales', 'read_details']);
/** Such a visit starts again after this long. Its try isn't counted. */
const MAKE_WAY_SECONDS = 600;

export const workerRoutes =
  (s: Services): FastifyPluginAsyncZod =>
  async (app) => {
    const { db, queue, jobs, registry } = s;

    // ---- admin: manage worker tokens -----------------------------------------------------

    app.get(
      '/workers',
      { schema: { operationId: 'listWorkers', tags: ['workers'], response: { 200: z.array(WorkerDto) } }, preHandler: requireAdmin(db) },
      async () => (await db.selectFrom('worker').selectAll().orderBy('created_at').execute()).map(toWorkerDto),
    );

    app.post(
      '/workers',
      {
        schema: {
          operationId: 'createWorker',
          tags: ['workers'],
          description:
            'Register a browser worker or extension. The token is shown once. Limit it to accounts to keep, say, the extension in your browser from picking up jobs for someone else.',
          body: z.object({
            name: z.string().min(1).max(100),
            kind: WorkerKindDto,
            accountIds: z.array(z.uuid()).nullable().default(null),
          }),
          response: { 200: z.object({ worker: WorkerDto, token: z.string() }).meta({ id: 'RegisteredWorker' }) },
        },
        preHandler: requireAdmin(db),
      },
      async (req) => {
        const token = newToken('ovw');
        const w = await db
          .insertInto('worker')
          .values({
            name: req.body.name,
            kind: req.body.kind,
            token_hash: hashToken(token),
            account_ids: req.body.accountIds,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        return { worker: toWorkerDto(w), token };
      },
    );

    app.delete(
      '/workers/:id',
      { schema: { operationId: 'revokeWorker', tags: ['workers'], params: IdParams, response: { 200: Ok } }, preHandler: requireAdmin(db) },
      async (req) => {
        const r = await db
          .updateTable('worker')
          .set({ revoked_at: new Date() })
          .where('id', '=', req.params.id)
          .where('revoked_at', 'is', null)
          .executeTakeFirst();
        if (!r.numUpdatedRows) throw new NotFoundError('worker');
        s.signIns.workerRevoked(req.params.id);
        // The logins it held went with it.
        const orphans = await db
          .updateTable('marketplace_account')
          .set({
            worker_id: null,
            status: 'needs_auth',
            status_reason: 'The worker that was signed in to this account was removed. Sign in again to use another one.',
            updated_at: new Date(),
          })
          .where('worker_id', '=', req.params.id)
          .returning(['id', 'label'])
          .execute();
        for (const a of orphans) {
          await raiseAlert(db, { kind: 'auth_required', message: `${a.label} needs you to sign in again.`, accountId: a.id });
        }
        return { ok: true as const };
      },
    );

    // ---- worker protocol -----------------------------------------------------------------

    await app.register(async (plain) => {
      const w = plain.withTypeProvider<ZodTypeProvider>();
      w.addHook('preHandler', requireWorker(s));
      const owner = (id: string) => `worker:${id}`;

      async function ownedRunningJob(jobId: string, workerId: string): Promise<Job> {
        const job = await db.selectFrom('job').selectAll().where('id', '=', jobId).executeTakeFirst();
        if (!job) throw new NotFoundError('job');
        if (job.status !== 'running' || job.lease_owner !== owner(workerId)) {
          throw new HttpError(409, 'Lease lost: the job was reassigned, cancelled or already finished');
        }
        return job;
      }

      w.get(
        '/worker/me',
        { schema: { operationId: 'workerMe', tags: ['worker protocol'], response: { 200: WorkerDto } } },
        async (req) => toWorkerDto(req.worker!),
      );

      async function quietAccounts(): Promise<string[]> {
        const accounts = await db.selectFrom('marketplace_account').select(['id', 'marketplace', 'settings']).execute();
        const now = new Date();
        return accounts.filter((a) => isQuiet(pacingOf(registry.get(a.marketplace), a)?.quietHours ?? null, now)).map((a) => a.id);
      }

      async function accountsDoneTakingDown(): Promise<string[]> {
        const accounts = await db.selectFrom('marketplace_account').select(['id', 'marketplace', 'settings']).execute();
        const done = [];
        for (const a of accounts) {
          const pacing = pacingOf(registry.get(a.marketplace), a);
          if (pacing && (await queue.delistsTooSoon(a.id, pacing.delistsPerDay, pacing.delistMinutes))) done.push(a.id);
        }
        return done;
      }

      /** Is a take-down that can't wait held up by this visit, and could this worker do it? */
      async function takeDownWaitsFor(job: Job, worker: Pick<Worker, 'id' | 'capabilities' | 'account_ids'>): Promise<boolean> {
        // Where it can take listings down, as it said when it last asked for work.
        const said = z.array(ClaimRequest.shape.capabilities.element).safeParse(worker.capabilities);
        const can = new Set((said.data ?? []).flatMap((c) => (c.jobTypes.includes('delist') ? c.marketplace : [])));
        const marketplaces = registry.list().flatMap((d) => (d.executor === 'worker' && d.pacing?.urgentTakeDowns && can.has(d.id) ? d.id : []));
        if (!marketplaces.length) return false;
        return queue.urgentTakeDownWaits(job.id, { marketplaces, workerId: worker.id, accountIds: worker.account_ids, delistsWaitFor: await accountsDoneTakingDown() });
      }

      // Waiting workers would hold up a shutdown, so send them away; they ask again once the server is back.
      let closing = false;
      app.addHook('preClose', async () => {
        closing = true;
      });

      w.post(
        '/worker/jobs/claim',
        {
          schema: {
            operationId: 'workerClaimJob',
            tags: ['worker protocol'],
            description:
              'Claim the next job this worker can do. Long-polls up to waitSeconds; 204 when there is nothing. The lease lasts 5 minutes; heartbeat to extend it.',
            body: ClaimRequest,
            response: { 200: ClaimedJob, 204: z.null() },
          },
        },
        async (req, reply) => {
          const worker = req.worker!;
          // Only marketplaces the server routes to workers.
          const capabilities = req.body.capabilities.filter((c) => registry.get(c.marketplace)?.executor === 'worker');
          await db
            .updateTable('worker')
            .set({ capabilities: json(req.body.capabilities), last_seen_at: new Date() })
            .where('id', '=', worker.id)
            .execute();
          if (!capabilities.length) return reply.code(204).send(null);

          const deadline = Date.now() + req.body.waitSeconds * 1000;
          for (;;) {
            const job = await queue.claim({
              executor: 'worker',
              owner: owner(worker.id),
              leaseSeconds: LEASE_SECONDS,
              capabilities,
              accountIds: worker.account_ids,
              workerId: worker.id,
              quietAccountIds: await quietAccounts(),
              salesChecksAtNight: registry.list().flatMap((d) => (d.pacing?.salesChecksAtNight ? d.id : [])),
              delistsWaitFor: await accountsDoneTakingDown(),
            });
            if (job) {
              let payload: ClaimedJob['payload'];
              try {
                payload = await jobs.hydratePayload(job);
              } catch (err) {
                // No longer needed since it was queued. On to the next one.
                if (!(err instanceof AdapterError)) throw err;
                await jobs.fail(job, owner(worker.id), err.toJobError());
                continue;
              }
              return {
                id: job.id,
                type: job.type as ClaimedJob['type'],
                marketplace: job.marketplace!,
                accountId: job.account_id!,
                payload,
                attempt: job.attempts,
                leaseExpiresAt: job.lease_expires_at!.toISOString(),
              };
            }
            if (Date.now() >= deadline) return reply.code(204).send(null);
            await new Promise((r) => setTimeout(r, 1000));
            // Stop if the worker hung up. Not req.raw.destroyed: that is also true once the body has been read.
            if (reply.raw.destroyed) return reply.code(204).send(null);
            if (closing) return reply.code(204).header('connection', 'close').send(null);
          }
        },
      );

      w.post(
        '/worker/jobs/:id/heartbeat',
        {
          schema: {
            operationId: 'workerHeartbeat',
            tags: ['worker protocol'],
            params: IdParams,
            body: HeartbeatRequest,
            response: { 200: z.object({ leaseExpiresAt: z.iso.datetime({ offset: true }) }) },
          },
        },
        async (req) => {
          const worker = req.worker!;
          const job = await queue.heartbeat(req.params.id, owner(worker.id), req.body.extendSeconds);
          if (!job) throw new HttpError(409, 'Lease lost');
          if (READS_ONLY.has(job.type) && (await takeDownWaitsFor(job, worker)) && (await queue.release(job.id, owner(worker.id), MAKE_WAY_SECONDS))) {
            throw new HttpError(409, 'A take-down needs the browser. This visit starts again later.');
          }
          return { leaseExpiresAt: job.lease_expires_at!.toISOString() };
        },
      );

      w.post(
        '/worker/jobs/:id/progress',
        {
          schema: {
            operationId: 'workerJobProgress',
            tags: ['worker protocol'],
            description:
              'Save part of a running import, or of a visit that reads details. Or say that a new listing is about to be published, and publish only after a 200. 409 when the job was cancelled or its account paused: stop, and report nothing more.',
            params: IdParams,
            body: ProgressRequest,
            response: { 200: Ok },
          },
        },
        async (req) => {
          const job = await ownedRunningJob(req.params.id, req.worker!.id);
          if ('publishing' in req.body) {
            if (!(await jobs.publishing(job, owner(req.worker!.id)))) throw new HttpError(409, "Don't publish: the item isn't wanted any more, or may be up already");
            return { ok: true as const };
          }
          if (!(await jobs.progress(job, owner(req.worker!.id), req.body))) throw new HttpError(409, 'Lease lost');
          return { ok: true as const };
        },
      );

      w.post(
        '/worker/jobs/:id/covers',
        {
          bodyLimit: 32 * 1024 * 1024,
          schema: {
            operationId: 'workerJobCovers',
            tags: ['worker protocol'],
            description: 'First photos of listings that a running import has saved, as the browser showed them. Optional: the server downloads what is missing.',
            params: IdParams,
            body: CoversRequest,
            response: { 200: Ok },
          },
        },
        async (req) => {
          const job = await ownedRunningJob(req.params.id, req.worker!.id);
          if (job.type !== 'import_listings') throw new HttpError(422, 'Only for imports');
          for (const { externalId, url, data } of req.body.covers) {
            // One that can't be read is downloaded like any other.
            await s.photos.keepCover(job.account_id!, externalId, url, Buffer.from(data, 'base64')).catch((err: unknown) => req.log.warn(err, 'cover not kept'));
          }
          return { ok: true as const };
        },
      );

      w.get(
        '/worker/jobs/:id/photos/:photoId',
        {
          schema: {
            operationId: 'workerJobPhoto',
            tags: ['worker protocol'],
            description: 'A photo of the item that a running post_listing job is about, as a JPEG without location or other camera data.',
            params: IdParams.extend({ photoId: z.uuid() }),
          },
        },
        async (req, reply) => {
          const job = await ownedRunningJob(req.params.id, req.worker!.id);
          const ids = job.type === 'post_listing' ? ((job.payload as Partial<PostListingPayload>).photoIds ?? []) : [];
          const body = ids.includes(req.params.photoId) ? await s.photos.read(req.params.photoId) : null;
          if (!body) throw new NotFoundError('photo');
          try {
            return await reply.type('image/jpeg').send(await photoForListing(body));
          } catch (err) {
            if (err instanceof AdapterError) throw new HttpError(422, err.message);
            throw err;
          }
        },
      );

      w.post(
        '/worker/jobs/:id/complete',
        {
          schema: {
            operationId: 'workerCompleteJob',
            tags: ['worker protocol'],
            description: 'Report a result. It must match the job type\'s result schema in @openvend/contract.',
            params: IdParams,
            body: CompleteRequest,
            response: { 200: Ok },
          },
        },
        async (req) => {
          const job = await ownedRunningJob(req.params.id, req.worker!.id);
          try {
            const done = await jobs.complete(job, owner(req.worker!.id), req.body.result, 'worker');
            if (!done) throw new HttpError(409, 'Lease lost');
          } catch (err) {
            if (err instanceof InvalidResultError) {
              // A malformed result is a worker bug: fail the job so it doesn't hang until lease expiry.
              await jobs.fail(job, owner(req.worker!.id), { code: 'error', message: err.message, retryable: false });
              throw new HttpError(422, err.message);
            }
            throw err;
          }
          return { ok: true as const };
        },
      );

      w.post(
        '/worker/jobs/:id/fail',
        {
          schema: {
            operationId: 'workerFailJob',
            tags: ['worker protocol'],
            description:
              'Report a failure. auth_required and checkpoint pause the account and alert the user; transient and rate_limited retry with backoff.',
            params: IdParams,
            body: FailRequest,
            response: { 200: Ok },
          },
        },
        async (req) => {
          const job = await ownedRunningJob(req.params.id, req.worker!.id);
          const failed = await jobs.fail(job, owner(req.worker!.id), readable(req.body.error));
          if (!failed) throw new HttpError(409, 'Lease lost');
          return { ok: true as const };
        },
      );
    });
  };
