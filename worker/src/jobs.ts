import { AdapterError, ClaimedJob, type JobError, JobPayloads } from '@openvend/contract';
import { errors } from 'playwright';
import type { Browsers } from './browsers.js';
import type { Config } from './config.js';
import { errorText, log } from './log.js';
import type { BrowserAdapter, PageContext } from './marketplaces/adapter.js';

/** The server took the job back: it was cancelled, or its account paused. */
class CalledOff extends Error {}

const HEARTBEAT_MS = 60_000;
/** The server normally holds an idle claim open; if it doesn't, still ask no more often than this. */
const MIN_IDLE_MS = 1000;

/** Claims jobs from the server's queue and runs them, one at a time. */
export class JobLoop {
  private readonly stopping = new AbortController();
  private visit: AbortController | null = null;

  constructor(
    private readonly config: Config,
    private readonly browsers: Browsers,
    private readonly adapters: ReadonlyMap<string, BrowserAdapter>,
    /** Don't take work while someone is signing in: it would only wait for the browser. */
    private readonly paused: () => boolean,
  ) {}

  stop(): void {
    this.stopping.abort();
    this.visit?.abort(new AdapterError('transient', 'The worker was stopped.'));
  }

  /** End the current job early, and take it up again later. */
  makeWay(): void {
    this.visit?.abort(new AdapterError('transient', 'Interrupted by a sign-in.', { retryAfterSeconds: 600 }));
  }

  async start(): Promise<void> {
    let retryMs = 2000;
    while (!this.stopping.signal.aborted) {
      try {
        if (this.paused()) {
          await this.sleep(2000);
          continue;
        }
        const asked = Date.now();
        const job = await this.claim();
        retryMs = 2000;
        if (job) await this.run(job);
        else await this.sleep(Math.max(0, asked + MIN_IDLE_MS - Date.now()));
      } catch (err) {
        if (this.stopping.signal.aborted) return;
        log(`couldn't get work: ${errorText(err)}`);
        await this.sleep(retryMs);
        retryMs = Math.min(retryMs * 2, 60_000);
      }
    }
  }

  private async claim(): Promise<ClaimedJob | null> {
    const capabilities = [...this.adapters.values()].map((a) => ({ marketplace: a.id, jobTypes: a.jobTypes }));
    const res = await this.post('/claim', { capabilities, waitSeconds: 25 });
    return res.status === 204 ? null : ClaimedJob.parse(await res.json());
  }

  private async run(job: ClaimedJob): Promise<void> {
    const started = Date.now();
    const visit = new AbortController();
    this.visit = visit;
    // Claimed just before the worker was stopped: hand it back.
    if (this.stopping.signal.aborted) this.stop();
    const callOff = (err: unknown) => {
      if (err instanceof HttpError && err.status === 409) visit.abort(new CalledOff('called off'));
    };
    const heartbeat = setInterval(() => {
      this.post(`/${job.id}/heartbeat`, { extendSeconds: 300 }).catch(callOff);
    }, HEARTBEAT_MS);
    const save = async (part: unknown) => {
      try {
        await this.post(`/${job.id}/progress`, part);
        return true;
      } catch (err) {
        callOff(err);
        log(`couldn't save progress: ${errorText(err)}`);
        return false;
      }
    };
    const report: PageContext['report'] = (listings, scanned) => save({ listings, scanned });
    const reportDetails: PageContext['reportDetails'] = (details, unread) => save({ details, unread });
    let acted = false;
    const acting = () => {
      visit.signal.throwIfAborted();
      acted = true;
    };
    try {
      const adapter = this.adapters.get(job.marketplace)!;
      const result = await this.browsers.use(job.accountId, async (context) => {
        visit.signal.throwIfAborted();
        const page = context.pages()[0] ?? (await context.newPage());
        return perform(adapter, job, { context, page, signal: visit.signal, report, reportDetails, acting });
      });
      await this.post(`/${job.id}/complete`, { result });
      log(`${job.type} on ${job.marketplace} done in ${Math.round((Date.now() - started) / 1000)}s`);
    } catch (thrown) {
      // Whatever broke when the visit was cut short, the reason is what cut it.
      const err: unknown = visit.signal.aborted ? visit.signal.reason : thrown;
      if (err instanceof CalledOff) return log(`${job.type} on ${job.marketplace} was called off`);
      const error: JobError = { ...toJobError(err), ...(acted ? { acted } : {}) };
      log(`${job.type} on ${job.marketplace} failed: ${error.code}: ${error.message}`);
      await this.post(`/${job.id}/fail`, { error });
    } finally {
      clearInterval(heartbeat);
      this.visit = null;
    }
  }

  private async post(path: string, body: unknown): Promise<Response> {
    const res = await fetch(`${this.config.serverUrl}/api/worker/jobs${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await this.config.token()}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new HttpError(res.status, (await res.text()).slice(0, 300));
    return res;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => {
      const { signal } = this.stopping;
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        r();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener('abort', done, { once: true });
    });
  }
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    text: string,
  ) {
    super(`HTTP ${status} ${text}`);
  }
}

async function perform(adapter: BrowserAdapter, job: ClaimedJob, ctx: PageContext): Promise<unknown> {
  switch (job.type) {
    case 'import_listings':
      if (adapter.importListings) return adapter.importListings(ctx, JobPayloads.import_listings.parse(job.payload));
      break;
    case 'check_sales':
      if (adapter.checkSales) return adapter.checkSales(ctx, JobPayloads.check_sales.parse(job.payload));
      break;
    case 'delist':
      if (adapter.delist) return adapter.delist(ctx, JobPayloads.delist.parse(job.payload));
      break;
    case 'post_listing':
      if (adapter.postListing) return adapter.postListing(ctx, JobPayloads.post_listing.parse(job.payload));
      break;
    case 'read_details':
      if (adapter.readDetails) return adapter.readDetails(ctx, JobPayloads.read_details.parse(job.payload));
  }
  throw new AdapterError('unsupported', `This worker can't do ${job.type} on ${job.marketplace}`);
}

function toJobError(err: unknown): JobError {
  if (err instanceof AdapterError) return err.toJobError();
  return { code: err instanceof errors.TimeoutError ? 'transient' : 'error', message: errorText(err).slice(0, 1000) };
}
