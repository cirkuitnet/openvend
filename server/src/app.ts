import compress from '@fastify/compress';
import multipart from '@fastify/multipart';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, LogController } from 'fastify';
import {
  type ZodTypeProvider,
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';
import { AiError } from './ai/models.js';
import { AiService } from './ai/service.js';
import type { Config } from './config.js';
import type { Database } from './db/index.js';
import { HttpError, requireSameOrigin, sessionCookie } from './http/auth.js';
import { openApiTransformObject } from './http/openapi.js';
import { LoginLimiter } from './http/login-limiter.js';
import { serveWebApp } from './http/web.js';
import { Importer } from './inventory/importer.js';
import { BulkService } from './inventory/bulk.js';
import { Sales } from './inventory/sales.js';
import { ToFix } from './inventory/to-fix.js';
import { Duplicates } from './inventory/duplicates.js';
import { Matches } from './inventory/matches.js';
import { MAX_PHOTO_BYTES, PhotoStore } from './inventory/photos.js';
import { DetailsService } from './inventory/details.js';
import { PostingService } from './inventory/posting.js';
import { RenewService } from './inventory/renew.js';
import { ConflictError, InventoryService, NotFoundError } from './inventory/service.js';
import { JobQueue } from './jobs/queue.js';
import { ServerJobRunner } from './jobs/runner.js';
import { Scheduler } from './jobs/scheduler.js';
import { JobService } from './jobs/service.js';
import { SignInHub } from './live/hub.js';
import { Sealer } from './lib/crypto.js';
import { LogFiles } from './lib/log-files.js';
import { LoginProviders } from './login/provider.js';
import { EbayAdapter, ebayDescriptor } from './marketplaces/ebay/adapter.js';
import { ebayAnswerer } from './marketplaces/ebay/answerer.js';
import { facebookDetails } from './marketplaces/facebook/details.js';
import { facebookForm } from './marketplaces/facebook/listing.js';
import { mercariForm } from './marketplaces/mercari/listing.js';
import { facebookDescriptor } from './marketplaces/facebook/descriptor.js';
import { mercariDescriptor } from './marketplaces/mercari/descriptor.js';
import { MarketplaceRegistry } from './marketplaces/registry.js';
import { PushBusyError, PushSetupError } from './push/firebase.js';
import { PushService } from './push/service.js';
import { accountRoutes } from './routes/accounts.js';
import { aiRoutes } from './routes/ai.js';
import { authRoutes } from './routes/auth.js';
import { devRoutes } from './routes/dev.js';
import { ebayRoutes } from './routes/ebay.js';
import { itemRoutes } from './routes/items.js';
import { duplicateRoutes } from './routes/duplicates.js';
import { AnswerService, type Answerer, formAnswerer } from './inventory/answering.js';
import { SecondLook } from './inventory/second-look.js';
import { matchRoutes } from './routes/matches.js';
import { tagRoutes } from './routes/tags.js';
import { jobRoutes } from './routes/jobs.js';
import { bulkRoutes } from './routes/bulk.js';
import { saleRoutes } from './routes/sales.js';
import { toFixRoutes } from './routes/to-fix.js';
import { marketplaceRoutes } from './routes/marketplaces.js';
import { oidcRoutes } from './routes/oidc.js';
import { pushRoutes } from './routes/push.js';
import { liveRoutes } from './routes/live.js';
import { listingRoutes } from './routes/listings.js';
import { skuRoutes } from './routes/skus.js';
import { workerRoutes } from './routes/workers.js';

export interface Services {
  config: Config;
  db: Database;
  sealer: Sealer;
  queue: JobQueue;
  registry: MarketplaceRegistry;
  inventory: InventoryService;
  importer: Importer;
  posting: PostingService;
  details: DetailsService;
  renew: RenewService;
  jobs: JobService;
  photos: PhotoStore;
  duplicates: Duplicates;
  matches: Matches;
  secondLook: SecondLook;
  answering: AnswerService;
  bulk: BulkService;
  toFix: ToFix;
  sales: Sales;
  ebay: EbayAdapter | null;
  signIns: SignInHub;
  loginProviders: LoginProviders;
  ai: AiService;
  push: PushService;
  /** Token hash of the worker that runs beside this server, if any (see lib/bundled-worker.ts). */
  bundledWorkerHash: string | null;
  fetch: typeof fetch;
}

const EBAY_SETUP = {
  text: "Needs your own eBay API keys in the server's .env file first.",
  url: 'https://github.com/cirkuitnet/openvend/blob/main/docs/ebay.md',
};

export function createServices(
  config: Config,
  db: Database,
  fetchImpl: typeof fetch = fetch,
  bundledWorkerHash: string | null = null,
): Services {
  const sealer = new Sealer(config.SECRET_KEY);
  const queue = new JobQueue(db);
  const registry = new MarketplaceRegistry();
  const photos = new PhotoStore(db, config.UPLOAD_DIR, fetchImpl);
  const ai = new AiService(db, sealer, fetchImpl);
  const ebay = config.ebay ? new EbayAdapter({ config: config.ebay, db, sealer, photos, ai, fetch: fetchImpl }) : null;
  if (ebay) registry.registerServerAdapter(ebay);
  else registry.registerUnavailable(ebayDescriptor, EBAY_SETUP);
  registry.registerWorkerMarketplace(facebookDescriptor, facebookForm, facebookDetails);
  registry.registerWorkerMarketplace(mercariDescriptor, mercariForm);
  const inventory = new InventoryService(db, queue, registry);
  const importer = new Importer(inventory);
  const details = new DetailsService(db, queue, registry, inventory);
  const duplicates = new Duplicates(db, photos);
  const matches = new Matches(db, inventory, duplicates, photos);
  const posting = new PostingService(db, queue, registry, inventory, details, matches);
  const renew = new RenewService(db, queue, registry);
  const jobs = new JobService(db, queue, registry, inventory, importer, posting, details, renew);
  // Facebook has so few categories that the item's own words do.
  const answerers = new Map<string, Answerer>([[mercariDescriptor.id, formAnswerer(ai, registry, photos, mercariDescriptor.id)]]);
  if (ebay) answerers.set(ebayDescriptor.id, ebayAnswerer(ebay.filler, ebay.catalog));
  const answering = new AnswerService(db, ai, registry, answerers);
  const signIns = new SignInHub(db, jobs);
  const sales = new Sales(db);
  return {
    config,
    db,
    sealer,
    queue,
    registry,
    inventory,
    importer,
    posting,
    details,
    renew,
    jobs,
    photos,
    duplicates,
    matches,
    secondLook: new SecondLook(db, ai, matches, photos),
    answering,
    bulk: new BulkService(db, registry, inventory, posting, renew, answering),
    toFix: new ToFix(db, registry, posting, matches, renew),
    sales,
    ebay,
    signIns,
    loginProviders: new LoginProviders(db, sealer, fetchImpl),
    ai,
    push: new PushService(db, sealer, registry, sales, fetchImpl),
    bundledWorkerHash,
    fetch: fetchImpl,
  };
}


export async function buildApp(services: Services): Promise<{
  app: FastifyInstance;
  runner: ServerJobRunner;
  scheduler: Scheduler;
}> {
  const { config } = services;
  const app = Fastify({
    logger: config.LOG_LEVEL === 'silent' ? false : { level: config.LOG_LEVEL, ...(config.LOG_DIR ? { stream: new LogFiles(config.LOG_DIR) } : {}) },
    // One line per request instead, below.
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: config.TRUSTED_PROXIES,
    bodyLimit: 5 * 1024 * 1024,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate('sessionCookie', sessionCookie(config));
  app.decorateRequest('user', null);
  app.decorateRequest('sessionId', null);
  app.decorateRequest('worker', null);
  app.decorateRequest('account', null);

  app.addHook('onResponse', async (req, reply) => {
    // Asked all day long, and nothing came of it.
    const idle = (req.url === '/api/health' && reply.statusCode === 200) || (req.url === '/api/worker/jobs/claim' && reply.statusCode === 204);
    req.log[idle ? 'debug' : 'info'](
      {
        method: req.method,
        // Without the query: it can hold sign-in codes and what someone searched for.
        path: req.url.split('?')[0],
        status: reply.statusCode,
        ms: Math.round(reply.elapsedTime),
        ip: req.ip,
        app: req.headers['user-agent']?.slice(0, 200),
        ...(req.user ? { user: { id: req.user.id, name: req.user.name } } : {}),
      },
      'request',
    );
  });

  app.setErrorHandler((error, req, reply) => {
    const err = error as Error & { statusCode?: number; code?: string };
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.code(400).send({
        error: 'validation',
        message: 'Request is invalid',
        issues: err.validation.map((v) => ({ path: v.instancePath, message: v.message })),
      });
    }
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: 'http', message: err.message });
    if (err instanceof NotFoundError) return reply.code(404).send({ error: 'not_found', message: err.message });
    if (err instanceof ConflictError) return reply.code(409).send({ error: 'conflict', message: err.message });
    if (err instanceof AiError) {
      // Only the message: the error itself can hold what was sent.
      req.log.warn({ reason: err.message }, 'AI request failed');
      // Not 502: Cloudflare puts its own error page in place of those.
      return reply.code(424).send({ error: 'ai', message: err.message });
    }
    if (err instanceof PushSetupError || err instanceof PushBusyError) {
      req.log.warn({ reason: err.message }, 'Firebase request failed');
      return reply.code(424).send({ error: 'push', message: err.message });
    }
    const pgCode = err.code;
    if (pgCode === '23505') return reply.code(409).send({ error: 'conflict', message: 'Already exists' });
    if (pgCode === '23503') return reply.code(409).send({ error: 'conflict', message: 'Still referenced' });
    const status = err.statusCode;
    if (status && status < 500) return reply.code(status).send({ error: 'http', message: err.message });
    req.log.error({ err }, 'request failed');
    return reply.code(500).send({ error: 'internal', message: 'Internal error' });
  });

  const sameOrigin = requireSameOrigin(config);
  app.addHook('onRequest', async (req, reply) => {
    reply.headers({
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex',
      'referrer-policy': 'same-origin',
      'content-security-policy': "frame-ancestors 'none'",
    });
    // A token in the header can't come from a tricked browser.
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !req.headers.authorization) await sameOrigin(req);
  });

  // Before the compression, which it doesn't need: its files come with a compressed copy.
  if (config.WEB_DIR) await serveWebApp(app, config.WEB_DIR);
  await app.register(compress, { encodings: ['br', 'gzip'], threshold: 1024, globalDecompression: false });
  // Lists can run a few seconds behind an import, but not behind what someone just did.
  app.addHook('onSend', async (req) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.worker) return;
    services.matches.forget();
    services.toFix.forget();
  });
  await app.register(multipart, { limits: { fileSize: MAX_PHOTO_BYTES, files: 20 } });
  // Before the plugin's own hook, which cuts the sockets.
  app.addHook('preClose', async () => services.signIns.close());
  await app.register(websocket, { options: { maxPayload: 8 * 1024 * 1024 } });
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'OpenVend API',
        version: '0.1.0',
        description: 'Self-hosted crosslisting inventory. Clients are generated from this spec.',
      },
      components: {
        securitySchemes: {
          session: { type: 'http', scheme: 'bearer', description: 'Session token (ovs_...) from /api/auth/login' },
          worker: { type: 'http', scheme: 'bearer', description: 'Worker token (ovw_...) from /api/workers' },
        },
      },
    },
    transform: jsonSchemaTransform,
    // DTOs with an id (`.meta({ id })`) become named components, so clients get named classes.
    transformObject: openApiTransformObject,
  });
  await app.register(swaggerUi, { routePrefix: '/api/docs' });

  app.get('/api/health', { schema: { hide: true } }, async () => ({ ok: true }));

  const limiter = new LoginLimiter();
  await app.register(authRoutes(services, limiter), { prefix: '/api' });
  await app.register(oidcRoutes(services, limiter), { prefix: '/api' });
  await app.register(itemRoutes(services), { prefix: '/api' });
  await app.register(tagRoutes(services), { prefix: '/api' });
  await app.register(duplicateRoutes(services), { prefix: '/api' });
  await app.register(matchRoutes(services), { prefix: '/api' });
  await app.register(listingRoutes(services), { prefix: '/api' });
  await app.register(accountRoutes(services), { prefix: '/api' });
  await app.register(jobRoutes(services), { prefix: '/api' });
  await app.register(workerRoutes(services), { prefix: '/api' });
  await app.register(liveRoutes(services), { prefix: '/api' });
  await app.register(aiRoutes(services), { prefix: '/api' });
  await app.register(skuRoutes(services), { prefix: '/api' });
  await app.register(ebayRoutes(services), { prefix: '/api' });
  await app.register(marketplaceRoutes(services), { prefix: '/api' });
  await app.register(bulkRoutes(services), { prefix: '/api' });
  await app.register(toFixRoutes(services), { prefix: '/api' });
  await app.register(saleRoutes(services), { prefix: '/api' });
  await app.register(pushRoutes(services), { prefix: '/api' });
  if (config.dev) await app.register(devRoutes(services), { prefix: '/api' });

  const runner = new ServerJobRunner(
    services.db,
    services.jobs,
    services.registry,
    services.photos,
    services.push,
    app.log,
    config.JOB_CONCURRENCY,
  );
  const scheduler = new Scheduler(services.db, services.jobs, services.registry, services.posting, services.inventory, services.details, services.renew, services.secondLook, services.answering, app.log);
  return { app, runner, scheduler };
}
