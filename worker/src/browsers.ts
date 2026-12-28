import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { type BrowserContext, type LaunchOptions, chromium } from 'playwright';
import { startDisplay } from './display.js';

/** Which browser. The image has Google Chrome; tests use Playwright's Chromium. */
export type LaunchChoice = Pick<LaunchOptions, 'channel' | 'executablePath' | 'chromiumSandbox'>;

/** How long a browser may take to close. */
const CLOSE_MS = 15_000;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * One browser profile per account, and one browser at a time: that keeps memory use down and
 * means two tasks can never open the same profile.
 */
export class Browsers {
  private tail: Promise<unknown> = Promise.resolve();
  private current: BrowserContext | null = null;
  private stopped = false;

  constructor(
    private readonly profileDir: string,
    private readonly launch: LaunchChoice = { channel: 'chrome', chromiumSandbox: true },
  ) {}

  /** Open the account's browser, once whatever is running now is done. Closes it afterwards. */
  use<T>(accountId: string, task: (context: BrowserContext) => Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      const profile = this.path(accountId);
      await mkdir(profile, { recursive: true, mode: 0o700 });
      // Left behind when the container is killed. Chrome would refuse the profile, because the
      // lock names another host. Nothing else can be using it: see `exclusive`.
      for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) await rm(join(profile, f), { force: true });
      const display = await startDisplay();
      try {
        const context = await chromium.launchPersistentContext(profile, {
          ...this.launch,
          headless: false,
          // The real window size, so signing in and later visits look like the same computer.
          viewport: null,
          env: { ...process.env, DISPLAY: display.name } as Record<string, string>,
          ignoreDefaultArgs: ['--enable-automation'],
          args: ['--window-position=0,0', '--window-size=1920,1080', '--disable-blink-features=AutomationControlled'],
        });
        this.current = context;
        try {
          return await task(context);
        } finally {
          this.current = null;
          // Closing writes the cookies to the profile.
          await Promise.race([context.close().catch(() => {}), sleep(CLOSE_MS, undefined, { ref: false })]);
          // A frozen page can keep it from closing, and the next visit needs the profile.
          await killLeftOvers(profile);
        }
      } finally {
        await display.stop();
      }
    });
  }

  /** Accounts that have a profile here. */
  async profiles(): Promise<string[]> {
    const names = await readdir(this.profileDir).catch(() => []);
    return names.filter((n) => UUID.test(n));
  }

  forget(accountId: string): Promise<void> {
    return this.exclusive(() => rm(this.path(accountId), { recursive: true, force: true }));
  }

  /** Close whatever is open, saving its cookies, and start nothing new. */
  async stop(): Promise<void> {
    this.stopped = true;
    await this.current?.close().catch(() => {});
    await this.idle();
  }

  /** Resolves when nothing is running. */
  async idle(): Promise<void> {
    await this.tail;
  }

  private path(accountId: string): string {
    if (!UUID.test(accountId)) throw new Error('Not an account id');
    return join(this.profileDir, accountId);
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(() => {
      if (this.stopped) throw new Error('The worker is stopping');
      return task();
    });
    this.tail = run.catch(() => {});
    return run;
  }
}

/** End processes that still use this profile (Linux). */
async function killLeftOvers(profile: string): Promise<void> {
  for (const pid of await readdir('/proc').catch(() => [])) {
    if (!/^\d+$/.test(pid)) continue;
    const command = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');
    if (!command.split('\0').includes(`--user-data-dir=${profile}`)) continue;
    try {
      process.kill(Number(pid), 'SIGKILL');
    } catch {
      // Gone by itself.
    }
  }
}
