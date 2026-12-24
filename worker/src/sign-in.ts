import type { LiveInput, LiveSize } from '@openvend/contract';
import type { BrowserContext, CDPSession, Page } from 'playwright';
import { errorText, log } from './log.js';
import type { BrowserAdapter } from './marketplaces/adapter.js';

const JPEG_QUALITY = 70;
const CHECK_MS = 1000;
/** Checks in a row that must agree, so a redirect on the way to a code prompt doesn't count. */
const SETTLED = 3;

export interface SignInEvents {
  live(): void;
  picture(width: number, height: number, jpeg: Buffer): void;
  notice(message: string | null): void;
}

/**
 * Shows one browser to the person signing in and passes their mouse and keyboard to it. It
 * only watches for the moment the marketplace considers them signed in; it never types.
 */
export class LiveSignIn {
  private page!: Page;
  private cdp: CDPSession | null = null;
  private size: LiveSize;
  /** Pictures sent but not yet on the person's screen. */
  private unseen: number[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private readonly aborted = new AbortController();

  constructor(
    private readonly adapter: BrowserAdapter,
    private readonly events: SignInEvents,
    private readonly expectedUser: string | null,
    size: LiveSize,
  ) {
    this.size = size;
  }

  get signal(): AbortSignal {
    return this.aborted.signal;
  }

  abort(): void {
    this.aborted.abort();
  }

  /** Resolves with the marketplace's user id once signed in, or null when aborted. */
  async run(context: BrowserContext): Promise<string | null> {
    if (this.signal.aborted) return null;
    this.page = context.pages()[0] ?? (await context.newPage());
    // "Continue in a new window": show the newest one, and go back when it closes.
    context.on('page', (p) => this.do(() => this.show(p)));
    await declinePasskeys(this.page);
    await this.page.goto(this.adapter.signInUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await this.do(() => this.show(this.page));
    this.events.live();

    let agreed = 0;
    let user: string | null = null;
    while (!this.signal.aborted) {
      await new Promise((r) => setTimeout(r, CHECK_MS));
      const now = await this.adapter.signedInUser({ context, page: this.page });
      agreed = now && now === user ? agreed + 1 : 0;
      user = now;
      if (!user || agreed < SETTLED - 1) continue;
      if (!this.expectedUser || user === this.expectedUser) return user;
      this.events.notice(
        "That's a different user than the one this account belongs to, so OpenVend signed it out here. To add that user, close this and connect it as a new account.",
      );
      await context.clearCookies();
      await this.page.goto(this.adapter.signInUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      user = null;
      agreed = 0;
    }
    return null;
  }

  input(input: LiveInput): void {
    this.do(async () => {
      const { mouse, keyboard } = this.page;
      switch (input.type) {
        case 'mouse':
          await mouse.move(input.x, input.y);
          if (input.action === 'down') await mouse.down({ clickCount: input.clickCount });
          if (input.action === 'up') await mouse.up({ clickCount: input.clickCount });
          return;
        case 'wheel':
          await mouse.move(input.x, input.y);
          return mouse.wheel(input.dx, input.dy);
        case 'text':
          return keyboard.type(input.text);
        case 'key':
          return keyboard.press([...input.modifiers, input.key].join('+'));
      }
    });
  }

  resize(size: LiveSize): void {
    if (size.width === this.size.width && size.height === this.size.height) return;
    this.size = size;
    this.do(() => this.fit());
  }

  /** The picture is on screen: let the browser send the next one. */
  ack(): void {
    const sessionId = this.unseen.shift();
    if (sessionId !== undefined) this.cdp?.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
  }

  /** The person reconnected: what was in flight is lost, so start the pictures over. */
  refresh(): void {
    this.do(() => this.stream());
  }

  // Everything that touches the page runs in order: a click must land before the text after it.
  private do(task: () => Promise<unknown>): Promise<void> {
    const run = this.queue.then(async () => {
      if (this.signal.aborted) return;
      // Pages navigate and close under us; the next picture shows where things stand. The
      // error may quote the input, so it isn't logged.
      await task().catch(() => {});
    });
    this.queue = run;
    return run;
  }

  private async show(page: Page): Promise<void> {
    await this.cdp?.detach().catch(() => {});
    this.page = page;
    await declinePasskeys(page).catch((err: unknown) => log(`couldn't turn passkeys off: ${errorText(err)}`));
    page.once('close', () => {
      const previous = page.context().pages().at(-1);
      if (this.page === page && previous) void this.do(() => this.show(previous));
    });
    const cdp = await page.context().newCDPSession(page);
    this.cdp = cdp;
    cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
      this.unseen.push(sessionId);
      this.events.picture(Math.round(metadata.deviceWidth), Math.round(metadata.deviceHeight), Buffer.from(data, 'base64'));
    });
    await page.bringToFront();
    await this.fit().catch((err: unknown) => log(`couldn't resize the window: ${errorText(err)}`));
    await this.stream();
  }

  private async stream(): Promise<void> {
    await this.cdp?.send('Page.stopScreencast');
    this.unseen = [];
    await this.cdp?.send('Page.startScreencast', { format: 'jpeg', quality: JPEG_QUALITY, maxWidth: 1920, maxHeight: 1080 });
  }

  /** Resize the real window, as a person would, instead of pretending to be another device. */
  private async fit(): Promise<void> {
    const cdp = this.cdp!;
    const chrome = await this.page.evaluate(() => ({ w: outerWidth - innerWidth, h: outerHeight - innerHeight }));
    // Chrome's window can't be narrower than 500. For a phone keep the proportions; the app scales.
    const grow = Math.max(1, 500 / this.size.width);
    const clamp = (n: number, max: number) => Math.round(Math.min(Math.max(n, 500), max));
    const { windowId } = await cdp.send('Browser.getWindowForTarget');
    await cdp.send('Browser.setWindowBounds', {
      windowId,
      bounds: { width: clamp(this.size.width * grow + chrome.w, 1920), height: clamp(this.size.height * grow + chrome.h, 1080) },
    });
  }
}

const declining = new WeakSet<Page>();

/**
 * Passkeys can't work here: they are on the person's own devices, and Chrome asks for them in a
 * window the pictures don't show. The page would wait for one forever. An authenticator that has
 * no passkeys and can't verify anyone makes the request fail at once, so the marketplace offers
 * a code instead. It can't save a new passkey either, which would be lost with this browser.
 */
async function declinePasskeys(page: Page): Promise<void> {
  if (declining.has(page)) return;
  declining.add(page);
  // Not the session the pictures use: this lasts only as long as its session does.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable', { enableUI: false });
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasUserVerification: true, isUserVerified: false },
  });
}
