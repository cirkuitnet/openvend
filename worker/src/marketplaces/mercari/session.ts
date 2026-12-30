import { AdapterError } from '@openvend/contract';
import type { Page } from 'playwright';

/** Where Mercari sends someone it doesn't know, or doesn't trust yet. */
const SIGN_IN_PATH = /^\/(login|signup|password|verify|verification|two_step)(\/|$)/;

/** Page text that means "stop". Lowercase. */
const BLOCKED_TEXT = [
  'your account has been limited',
  'your account is limited',
  'your account has been suspended',
  'your account has been restricted',
  'account has been permanently',
  'verify your identity',
  'unusual activity',
  'suspicious activity',
  'too many requests',
];

/** What Cloudflare shows in place of the site while it decides whether a person is there. */
const CHECK_TITLE = /^(just a moment|attention required)/i;

export const MY_LISTINGS = '/mypage/listings';

export function isSignInPage(url: string): boolean {
  return !URL.canParse(url) || SIGN_IN_PATH.test(new URL(url).pathname);
}

/** A check that only a person can pass. The worker never tries. */
export async function showsCheck(page: Page): Promise<boolean> {
  if (CHECK_TITLE.test(await page.title().catch(() => ''))) return true;
  return (await page.locator('iframe[src*="challenges.cloudflare.com"], #challenge-form, #cf-challenge-running').count().catch(() => 0)) > 0;
}

/**
 * Throws when Mercari wants a person: signed out, a security check, or a block. `titles` are those of
 * the seller's own listings on the page, which may use the same words.
 */
export async function assertUsable(page: Page, titles: readonly string[] = []): Promise<void> {
  if (isSignInPage(page.url())) throw new AdapterError('auth_required', 'Mercari signed this account out.');
  if (await showsCheck(page)) throw new AdapterError('checkpoint', 'Mercari is asking for a security check.');
  // Looked for inside the page: only the phrase comes out, and nothing else the page says.
  const hit = await page.evaluate(find, { titles: [...titles], phrases: BLOCKED_TEXT });
  if (hit) throw new AdapterError('checkpoint', `Mercari showed a warning ("${hit}").`);
}

/** Runs in the page as well, so it uses nothing from outside itself. */
function find({ text, titles, phrases }: { text?: string; titles: string[]; phrases: string[] }): string | null {
  const plain = (s: string) => s.toLowerCase().replaceAll('\u2019', "'").replace(/\s+/g, ' ');
  let all = plain(text ?? document.body.innerText);
  // The longest first: one title may be the start of another.
  for (const title of titles.map(plain).filter((t) => t.trim()).sort((a, b) => b.length - a.length)) all = all.replaceAll(title, ' ');
  return phrases.find((phrase) => all.includes(phrase)) ?? null;
}

/** The phrase in the page's text that means "stop", unless only a listing's title says it. */
export const warningIn = (text: string, titles: readonly string[] = []): string | undefined => find({ text, titles: [...titles], phrases: BLOCKED_TEXT }) ?? undefined;

/**
 * Whose listings the page is showing: Mercari's number for the seller, from the request the page made for
 * them. Null on any other page, and while that one is still loading.
 */
export function sellerOn(page: Page): Promise<string | null> {
  return page
    .evaluate(() => {
      const found = (input: unknown): string | null => {
        const id = (input as { sellerId?: unknown } | null)?.sellerId;
        return typeof id === 'number' || (typeof id === 'string' && /^\d+$/.test(id)) ? String(id) : null;
      };
      const cache = (window as unknown as { __APOLLO_CLIENT__?: { cache?: { extract?: () => Record<string, Record<string, unknown>> } } }).__APOLLO_CLIENT__?.cache?.extract?.();
      for (const key of Object.keys(cache?.ROOT_QUERY ?? {})) {
        const args = /^userItems\((.*)\)$/s.exec(key)?.[1];
        if (!args) continue;
        try {
          const id = found((JSON.parse(args) as { input?: unknown }).input);
          if (id) return id;
        } catch {
          // Not a key we can read.
        }
      }
      for (const entry of performance.getEntriesByType('resource')) {
        const url = new URL(entry.name);
        if (url.searchParams.get('operationName') !== 'userItemsQuery') continue;
        try {
          const id = found((JSON.parse(url.searchParams.get('variables') ?? '{}') as { userItemsInput?: unknown }).userItemsInput);
          if (id) return id;
        } catch {
          // Not a request we can read.
        }
      }
      return null;
    })
    .catch(() => null);
}

/** Does the page look like one for someone who is signed in? Its header then links to their own pages, and not to the login, and it asks for no password or code. */
export function looksSignedIn(page: Page): Promise<boolean> {
  return page
    .evaluate(
      () =>
        !!document.querySelector('a[href^="/mypage"]') &&
        // Its footer offers "Create an account" to everyone.
        ![...document.querySelectorAll('a[href*="/login"], a[href*="/signup"]')].some((a) => !a.closest('footer')) &&
        // Still being asked for something, wherever that page is.
        !document.querySelector('input[type="password"], input[autocomplete="one-time-code"], input[inputmode="numeric"]'),
    )
    .catch(() => false);
}
