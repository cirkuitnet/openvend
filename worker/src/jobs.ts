import { AdapterError, ClaimedJob, type JobError, JobPayloads } from '@openvend/contract';
import { type Page, errors } from 'playwright';
import type { Browsers } from './browsers.js';
import { type Config, serverHeaders } from './config.js';
import { errorText, log } from './log.js';
import type { BrowserAdapter, PageContext } from './marketplaces/adapter.js';

/** The browser is what broke, not anything on the page. */
class PageLost extends AdapterError {}

/** The server took the job back: it was cancelled, or its account paused. */
class CalledOff extends Error {}

const HEARTBEAT_MS = 60_000;
/** Ask the page for a sign of life this often, and give up on it after this long without one. */
const PULSE = { everyMs: 15_000, givesUpMs: 120_000 };
/** How long a visit gets to end once it was told to. Longer when a click of ours may still be going through. */
const LEAVE_MS = 20_000;
const LEAVE_AFTER_ACTING_MS = 120_000;
/** Reading thousands of listings from the top again: not more often than this. */
const IMPORT_TRIES = 3;
/** A result is worth a few tries: without it, nobody knows what became of the visit. */
const RESULT_TRIES = 5;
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
    private readonly pulse = PULSE,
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
    const report: PageContext['report'] = (listings, scanned, expected) =>
      save({ listings, scanned, ...(expected === undefined ? {} : { expected }) });
    const reportDetails: PageContext['reportDetails'] = (details, unread) => save({ details, unread });
    const reportRenewed: PageContext['reportRenewed'] = (renewed, refused) => save({ renewed, refused });
    const reportCovers: PageContext['reportCovers'] = async (covers) => {
      try {
        await this.post(`/${job.id}/covers`, { covers: covers.map(({ body, ...c }) => ({ ...c, data: body.toString('base64') })) });
        return true;
      } catch (err) {
        callOff(err);
        log(`couldn't hand over photos: ${errorText(err)}`);
        return false;
      }
    };
    let acted = false;
    const acting = () => {
      visit.signal.throwIfAborted();
      acted = true;
    };
    const publishing: PageContext['publishing'] = async () => {
      visit.signal.throwIfAborted();
      try {
        await this.post(`/${job.id}/progress`, { publishing: true });
      } catch (cause) {
        callOff(cause);
        visit.signal.throwIfAborted();
        throw new AdapterError('transient', "Couldn't ask the OpenVend server before publishing.", { cause });
      }
      acted = true;
      visit.signal.throwIfAborted();
    };
    const photo: PageContext['photo'] = async (id) => {
      try {
        const res = await this.request(`/${job.id}/photos/${id}`);
        return Buffer.from(await res.arrayBuffer());
      } catch (cause) {
        callOff(cause);
        visit.signal.throwIfAborted();
        const bad = cause instanceof HttpError && cause.status < 500;
        throw new AdapterError(bad ? 'unsupported' : 'transient', "Couldn't get the item's photos.", { cause });
      }
    };
    try {
      const adapter = this.adapters.get(job.marketplace)!;
      const result = await this.browsers.use(job.accountId, async (context) => {
        visit.signal.throwIfAborted();
        const page = context.pages()[0] ?? (await context.newPage());
        const work = perform(adapter, job, { lastTry: job.attempt >= IMPORT_TRIES, context, page, signal: visit.signal, report, reportCovers, reportDetails, reportRenewed, acting, publishing, photo });
        return this.watched(work, page, visit, () => acted);
      });
      await this.deliver(`/${job.id}/complete`, { result });
      log(`${job.type} on ${job.marketplace} done in ${Math.round((Date.now() - started) / 1000)}s`);
    } catch (thrown) {
      // Whatever broke when the visit was cut short, the reason is what cut it.
      const err: unknown = visit.signal.aborted ? visit.signal.reason : thrown;
      if (err instanceof CalledOff) return log(`${job.type} on ${job.marketplace} was called off`);
      const said = toJobError(err);
      const error: JobError = { ...said, ...(acted && !said.notUp ? { acted } : {}) };
      const ourDoing = err instanceof AdapterError && err === visit.signal.reason && !(err instanceof PageLost);
      if (job.type === 'import_listings' && error.code === 'transient' && !ourDoing && job.attempt >= IMPORT_TRIES) error.retryable = false;
      log(`${job.type} on ${job.marketplace} failed: ${error.code}: ${error.message}`);
      await this.post(`/${job.id}/fail`, { error });
    } finally {
      clearInterval(heartbeat);
      this.visit = null;
    }
  }

  /**
   * The work, unless its page crashes or freezes, or it doesn't end when it is told to. Playwright waits
   * for a frozen page for ever, and everything else waits for this browser.
   */
  private watched<T>(work: Promise<T>, page: Page, visit: AbortController, acted: () => boolean): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const { signal } = visit;
      let leaving: NodeJS.Timeout | undefined;
      const lost = (message: string) => {
        visit.abort(new PageLost('transient', message, { retryAfterSeconds: 300 }));
        reject(signal.reason);
      };
      const crashed = () => lost('The marketplace page crashed.');
      const leave = () => {
        leaving ??= setTimeout(() => reject(signal.reason), acted() ? LEAVE_AFTER_ACTING_MS : LEAVE_MS);
      };
      let asked = 0;
      const pulse = setInterval(() => {
        if (asked) {
          if (Date.now() - asked > this.pulse.givesUpMs) lost('The marketplace page stopped responding.');
          return;
        }
        asked = Date.now();
        // An error is a sign of life too: the page may be on its way to the next.
        void page.evaluate(() => 1).catch(() => {}).then(() => (asked = 0));
      }, this.pulse.everyMs);
      page.on('crash', crashed);
      signal.addEventListener('abort', leave);
      if (signal.aborted) leave();
      void work.then(resolve, reject).finally(() => {
        clearInterval(pulse);
        clearTimeout(leaving);
        page.off('crash', crashed);
        signal.removeEventListener('abort', leave);
      });
    });
  }

  /** `post`, again if the server can't be reached for a moment. */
  private async deliver(path: string, body: unknown): Promise<void> {
    for (let tries = 1; ; tries++) {
      try {
        await this.post(path, body);
        return;
      } catch (err) {
        if ((err instanceof HttpError && err.status < 500) || tries === RESULT_TRIES || this.stopping.signal.aborted) throw err;
        await this.sleep(1000 * 2 ** tries);
      }
    }
  }

  private post(path: string, body: unknown): Promise<Response> {
    return this.request(path, { method: 'POST', body: JSON.stringify(body) });
  }

  private async request(path: string, init: { method?: string; body?: string } = {}): Promise<Response> {
    const res = await fetch(`${this.config.serverUrl}/api/worker/jobs${path}`, {
      ...init,
      headers: { ...(await serverHeaders(this.config)), ...(init.body ? { 'content-type': 'application/json' } : {}) },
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
      break;
    case 'renew_listings':
      if (adapter.renewListings) return adapter.renewListings(ctx, JobPayloads.renew_listings.parse(job.payload));
  }
  throw new AdapterError('unsupported', `This worker can't do ${job.type} on ${job.marketplace}`);
}

function toJobError(err: unknown): JobError {
  if (err instanceof AdapterError) return err.toJobError();
  // Playwright has no class for these.
  const gone = err instanceof Error && /Target (page, context or browser has been )?(closed|crashed)/.test(err.message);
  if (gone) return { code: 'transient', message: 'The browser closed unexpectedly.', retryAfterSeconds: 300 };
  // What the browser says is for the log. A person gets words that say what it means for them.
  log(`unexpected: ${errorText(err).slice(0, 1000)}`);
  if (err instanceof errors.TimeoutError) return { code: 'transient', message: "The marketplace's page didn't respond the way it usually does. Try again later." };
  return { code: 'error', message: "Something unexpected happened on the marketplace's page, so this was stopped. Try again later." };
}
