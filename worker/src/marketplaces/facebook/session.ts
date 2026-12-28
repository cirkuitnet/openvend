import { AdapterError } from '@openvend/contract';
import type { BrowserContext, Page } from 'playwright';

// Where Facebook sends a session it doesn't (yet) trust.
const STEP_URL = /^\/(checkpoint|two_step_verification|two_factor|recover)(\/|$)|^\/auth_platform\//;
const LOGIN_URL = /^\/login(\.php|\/|$)/;

/** Page text that means "stop". Lowercase. */
const BLOCKED_TEXT = [
  'temporarily blocked',
  "you can't use this feature",
  'your account has been locked',
  'we suspended your account',
  'confirm your identity',
  'suspicious activity',
  'unusual activity',
  "you're restricted",
  'limited your access to marketplace',
  'it looks like you were misusing',
  'enter the characters you see',
];

export async function sessionUser(context: BrowserContext, url: string): Promise<string | null> {
  const cookies = await context.cookies(url);
  // c_user is the user's id, xs the session itself. Both are set once the password (and code) passed.
  const value = (name: string) => cookies.find((c) => c.name === name)?.value;
  return value('xs') ? (value('c_user') ?? null) : null;
}

export function isInterrupted(url: string): boolean {
  if (!URL.canParse(url)) return true;
  const { pathname } = new URL(url);
  return STEP_URL.test(pathname) || LOGIN_URL.test(pathname);
}

/**
 * Throws when Facebook wants a person: signed out, a security check, or a block. `own` is text the
 * seller wrote, which may use the same words, and `titles` are those of the listings on the page.
 */
export async function assertUsable(context: BrowserContext, page: Page, url: string, own = '', titles: string[] = []): Promise<void> {
  const path = new URL(page.url()).pathname;
  if (STEP_URL.test(path)) throw new AdapterError('checkpoint', 'Facebook is asking for a security check.');
  if (LOGIN_URL.test(path) || !(await sessionUser(context, url))) {
    throw new AdapterError('auth_required', 'Facebook signed this account out.');
  }
  const hit = warningIn(await page.locator('body').innerText({ timeout: 10_000 }), own, titles);
  if (hit) throw new AdapterError('checkpoint', `Facebook showed a warning ("${hit}").`);
}

/**
 * The phrase in the page's text that means "stop". A title that has it doesn't count, but Facebook
 * saying the same next to it does.
 */
export function warningIn(text: string, own = '', titles: string[] = []): string | undefined {
  const plain = (s: string) => s.toLowerCase().replaceAll('\u2019', "'").replace(/[^\S\n]+/g, ' ');
  const page = plain(text);
  const mine = plain(own);
  return BLOCKED_TEXT.find((phrase) => {
    if (!page.includes(phrase) || mine.includes(phrase)) return false;
    // Up to the phrase: a long title may be cut off after it.
    const starts = titles
      .map((t) => plain(t.replace(/\s+/g, ' ').trim()))
      .filter((t) => t.includes(phrase))
      .map((t) => ({ start: t.slice(0, t.indexOf(phrase) + phrase.length), all: t }));
    return page.split('\n').some((line) => {
      if (!line.includes(phrase)) return false;
      // A title that is nothing but the phrase says too little: it has to have the line to itself.
      const rest = starts.reduce((l, t) => (t.start === phrase ? (l.trim() === t.all ? '' : l) : l.replaceAll(t.start, '')), line);
      return rest.includes(phrase);
    });
  });
}
