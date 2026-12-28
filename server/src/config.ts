import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
  /**
   * dev: a separate instance for testing. It only connects to sandboxes, says DEV on every screen,
   * and has its own database, which this setting is checked against (db/mode.ts).
   */
  OPENVEND_MODE: z.enum(['normal', 'dev']).default('normal'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** Where to keep the log of the last two weeks as well. Unset: it only goes to the container's output. */
  LOG_DIR: z.string().optional(),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().positive().default(8080),
  /** Base URL the browser uses to reach this server, e.g. https://openvend.example.com. */
  PUBLIC_URL: z.url().optional(),
  /**
   * Which peers may say who the client is (X-Forwarded-For, -Proto, -Host): addresses, CIDR ranges
   * or loopback, linklocal, uniquelocal, separated by commas. The default covers a proxy on the
   * same machine, Docker network or LAN. Everyone else's headers are ignored.
   */
  TRUSTED_PROXIES: z.string().min(1).default('loopback,linklocal,uniquelocal'),

  DATABASE_URL: z.string().min(1),
  /** Encrypts marketplace tokens at rest. Any string of 32+ characters; keep it stable. */
  SECRET_KEY: z.string().min(32),
  UPLOAD_DIR: z.string().default('/data/uploads'),
  /** Where to leave the token for the worker that runs beside this server (compose.yaml). Unset: no such worker. */
  WORKER_TOKEN_FILE: z.string().optional(),
  /** The built web app, served at `/`. Unset: API only. */
  WEB_DIR: z.string().optional(),

  /** Run the in-process job runner and scheduler (off in tests). */
  JOBS_ENABLED: bool.default(true),
  JOB_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  SESSION_TTL_DAYS: z.coerce.number().int().positive().default(90),

  EBAY_ENV: z.enum(['sandbox', 'production']).default('sandbox'),
  EBAY_CLIENT_ID: z.string().optional(),
  EBAY_CLIENT_SECRET: z.string().optional(),
  /** The RuName from the developer portal; eBay calls it redirect_uri. */
  EBAY_RUNAME: z.string().optional(),
  /** Trading API site id. 0 = US. */
  EBAY_SITE_ID: z.coerce.number().int().nonnegative().default(0),
  /** Fallback currency when eBay omits one. */
  EBAY_CURRENCY: z.string().length(3).default('USD'),
  /** Optional Marketplace Account Deletion endpoint (only for publicly reachable servers). */
  EBAY_DELETION_VERIFICATION_TOKEN: z
    .string()
    .regex(/^[A-Za-z0-9_-]{32,80}$/, '32-80 characters: letters, digits, _ and -')
    .optional(),
  /** The exact endpoint URL registered with eBay (it is part of the challenge hash). */
  EBAY_DELETION_ENDPOINT: z.url().optional(),
});

export type Config = z.infer<typeof EnvSchema> & {
  dev: boolean;
  ebay: EbayConfig | null;
};

export interface EbayConfig {
  env: 'sandbox' | 'production';
  clientId: string;
  clientSecret: string;
  ruName: string;
  siteId: number;
  currency: string;
  deletion: { verificationToken: string; endpoint: string } | null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const c = parsed.data;
  const ebayKeys = [c.EBAY_CLIENT_ID, c.EBAY_CLIENT_SECRET, c.EBAY_RUNAME];
  if (ebayKeys.some(Boolean) && !ebayKeys.every(Boolean)) {
    throw new Error('Invalid configuration: set all of EBAY_CLIENT_ID, EBAY_CLIENT_SECRET and EBAY_RUNAME, or none');
  }
  if (Boolean(c.EBAY_DELETION_VERIFICATION_TOKEN) !== Boolean(c.EBAY_DELETION_ENDPOINT)) {
    throw new Error('Invalid configuration: EBAY_DELETION_VERIFICATION_TOKEN and EBAY_DELETION_ENDPOINT go together');
  }
  const dev = c.OPENVEND_MODE === 'dev';
  if (dev && (c.EBAY_ENV !== 'sandbox' || /-PRD-/i.test(c.EBAY_CLIENT_ID ?? '') || /^PRD-/i.test(c.EBAY_CLIENT_SECRET ?? ''))) {
    throw new Error('Invalid configuration: dev mode only works with the eBay sandbox. Set EBAY_ENV=sandbox and use the sandbox keys');
  }
  return {
    ...c,
    dev,
    ebay: c.EBAY_CLIENT_ID
      ? {
          env: c.EBAY_ENV,
          clientId: c.EBAY_CLIENT_ID,
          clientSecret: c.EBAY_CLIENT_SECRET!,
          ruName: c.EBAY_RUNAME!,
          siteId: c.EBAY_SITE_ID,
          currency: c.EBAY_CURRENCY,
          deletion: c.EBAY_DELETION_VERIFICATION_TOKEN
            ? { verificationToken: c.EBAY_DELETION_VERIFICATION_TOKEN, endpoint: c.EBAY_DELETION_ENDPOINT! }
            : null,
        }
      : null,
  };
}
