import type { LiveField, LiveInput, LiveSize } from '@openvend/contract';
import type { BrowserContext, CDPSession, Frame, Page } from 'playwright';
import { errorText, log } from './log.js';
import type { BrowserAdapter } from './marketplaces/adapter.js';

const JPEG_QUALITY = 70;
const CHECK_MS = 1000;
/** Checks in a row that must agree, so a redirect on the way to a code prompt doesn't count. */
const SETTLED = 3;
/** Some pages take a moment to put the cursor in the field that was clicked. */
const CLICK_MS = 2000;
/** Short: on a phone it takes room from the page. */
const NO_PASSKEYS = "Passkeys don't work here. Choose “Try another way” on the page and use a code.";
/** A page that is loading or stuck doesn't answer. */
const LOOK_MS = 1000;

export interface SignInEvents {
  live(): void;
  picture(width: number, height: number, jpeg: Buffer): void;
  notice(message: string | null): void;
  /** The kind of field with the cursor. After every click, and whenever it changes. */
  field(field: LiveField | null, clicked: boolean): void;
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
  /** What the app knows. Undefined: nothing yet. */
  private field: LiveField | null | undefined;
  private clickedAt = 0;
  private clicks = 0;
  private looking = false;
  private notice: string | null = null;
  private lookAgain = false;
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
    try {
      return await this.signIn(context);
    } finally {
      // Also when the person gave up half way: they may be signed in to the other site by then.
      await forgetOthers(context, this.adapter).catch((err: unknown) => log(`couldn't delete the other sites' cookies: ${errorText(err)}`));
    }
  }

  private async signIn(context: BrowserContext): Promise<string | null> {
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
      void this.look();
      void this.explainPasskeys();
      const now = await this.adapter.signedInUser({ context, page: this.page });
      agreed = now && now === user ? agreed + 1 : 0;
      user = now;
      if (!user || agreed < SETTLED - 1) continue;
      if (!this.expectedUser || user === this.expectedUser) return user;
      this.tell(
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
    const done = this.do(async () => {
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
    if (input.type === 'mouse' && input.action === 'up') {
      void done.then(() => {
        this.clickedAt = Date.now();
        this.clicks++;
        // Also when it is the same field: its keyboard may have been put away.
        this.field = undefined;
        return this.look();
      });
    } else if (input.type === 'key') {
      void done.then(() => this.look());
    }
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
    this.field = undefined;
    this.do(() => this.stream());
  }

  private tell(notice: string | null): void {
    if (notice === this.notice) return;
    this.notice = notice;
    this.events.notice(notice);
  }

  /** The button for a passkey seems to do nothing here (see declinePasskeys), so say what to do instead. */
  private async explainPasskeys(): Promise<void> {
    if (this.notice && this.notice !== NO_PASSKEYS) return;
    // Not next to a password field: there the password is the other way.
    const asks = await answer(
      this.page.evaluate(() => /passkey/i.test(document.body?.innerText ?? '') && !document.querySelector('input[type=password]')),
    );
    if (asks === undefined || this.signal.aborted || (this.notice && this.notice !== NO_PASSKEYS)) return;
    this.tell(asks ? NO_PASSKEYS : null);
  }

  /** Not in the queue below: a page that is loading must not hold up the input. */
  private async look(): Promise<void> {
    if (this.looking) {
      this.lookAgain = true;
      return;
    }
    this.looking = true;
    try {
      do {
        this.lookAgain = false;
        const { clicks } = this;
        const field = await focusedField(this.page);
        if (this.signal.aborted || field === undefined || field === this.field) continue;
        // Someone clicked meanwhile, so this may be from before. That click asks again.
        if (clicks !== this.clicks) continue;
        this.field = field;
        this.events.field(field, Date.now() - this.clickedAt < CLICK_MS);
      } while (this.lookAgain);
    } finally {
      this.looking = false;
    }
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

/** Reads what kind of field has the cursor, wherever on the page it is. Not its contents. Undefined: no answer. */
async function focusedField(page: Page): Promise<LiveField | null | undefined> {
  const main = page.mainFrame();
  const others = page.frames().filter((f) => f !== main);
  const first = await fieldIn(main);
  if (first !== 'frame') return first;
  const inside = await Promise.all(others.map(fieldIn));
  const found = inside.find((f): f is LiveField => !!f && f !== 'frame');
  return found ?? (inside.includes(undefined) ? undefined : null);
}

async function fieldIn(frame: Frame): Promise<LiveField | 'frame' | null | undefined> {
  return answer(frame.evaluate((): LiveField | 'frame' | null => {
    if (!document.hasFocus()) return null;
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    if (!el) return null;
    if (el.tagName === 'IFRAME') return 'frame';
    if (el.tagName === 'TEXTAREA' || (el as HTMLElement).isContentEditable) return 'text';
    if (!(el instanceof HTMLInputElement) || el.readOnly) return null;
    const { type, inputMode } = el;
    const fills = el.autocomplete.split(' ');
    if (type === 'password') return 'password';
    if (!['text', 'email', 'tel', 'number', 'search', 'url'].includes(type)) return null;
    if (type === 'email' || fills.includes('username') || fills.includes('email')) return 'username';
    if (type === 'number' || type === 'tel' || inputMode === 'numeric' || inputMode === 'tel') return 'number';
    return el.form?.querySelector('input[type=password]') ? 'username' : 'text';
  }));
}

/** What the page says, or undefined when it is loading, stuck or gone. */
async function answer<T>(found: Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const tooLong = new Promise<undefined>((r) => (timer = setTimeout(r, LOOK_MS, undefined)));
  try {
    return await Promise.race([found, tooLong]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    // It may still fail after the wait was over.
    found.catch(() => {});
  }
}

/** Signs the person out of everything but the marketplace, where it says which cookies are its own. */
async function forgetOthers(context: BrowserContext, adapter: BrowserAdapter): Promise<void> {
  if (!adapter.keepsCookie) return;
  const domains = new Set((await context.cookies()).map((c) => c.domain));
  for (const domain of domains) {
    if (!adapter.keepsCookie(domain.replace(/^\./, ''))) await context.clearCookies({ domain });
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
