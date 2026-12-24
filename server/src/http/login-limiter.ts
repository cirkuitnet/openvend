import { isIP } from 'node:net';
import { HttpError } from './auth.js';

const WINDOW_MS = 15 * 60_000;
const PER_ADDRESS = 10;
const PER_ACCOUNT = 50;
/** Keeps a flood of made-up addresses from filling the memory. */
const MAX_KEYS = 10_000;

/**
 * Slows down guessing passwords. Two limits on wrong attempts in a 15-minute window: one per
 * address, and a higher one per account for guesses spread over many addresses. The second lets
 * a stranger who knows an email address block new logins to it, so it doesn't count or stop
 * anyone on the home network, and existing sessions are never affected.
 *
 * In memory: a restart clears it, and several server processes would each keep their own count.
 */
export class LoginLimiter {
  private readonly windows = new Map<string, { used: number; until: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Call before checking a password. Counts the attempt right away, so parallel guesses can't
   * all slip in before the first one fails. Call the result if the password was right.
   */
  attempt(address: string, account?: string): () => void {
    const limits: [key: string, max: number][] = [[`address ${network(address)}`, PER_ADDRESS]];
    if (account !== undefined && !isPrivate(address)) {
      limits.push([`account ${account.toLowerCase().slice(0, 320)}`, PER_ACCOUNT]);
    }
    const now = this.now();
    for (const [key, max] of limits) {
      const w = this.windows.get(key);
      if (w && w.until > now && w.used >= max) {
        const minutes = Math.ceil((w.until - now) / 60_000);
        throw new HttpError(429, `Too many attempts. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`);
      }
    }
    for (const [key] of limits) this.count(key, now);
    return () => {
      for (const [key] of limits) {
        const w = this.windows.get(key);
        if (w && --w.used <= 0) this.windows.delete(key);
      }
    };
  }

  private count(key: string, now: number): void {
    const w = this.windows.get(key);
    if (w && w.until > now) {
      w.used++;
      return;
    }
    this.windows.delete(key);
    if (this.windows.size >= MAX_KEYS) {
      for (const [k, old] of this.windows) if (old.until <= now) this.windows.delete(k);
      // Still full: drop the oldest. A Map keeps the order things were added in.
      for (const k of this.windows.keys()) {
        if (this.windows.size < MAX_KEYS) break;
        this.windows.delete(k);
      }
    }
    this.windows.set(key, { used: 1, until: now + WINDOW_MS });
  }
}

/** An IPv4 address, or the /64 an IPv6 address is in: one connection usually gets a whole /64. */
function network(address: string): string {
  const ip = address.replace(/^::ffff:(?=\d+\.)/i, '');
  if (isIP(ip) !== 6) return ip;
  const [head = '', tail] = ip.toLowerCase().split('%')[0]!.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':');
}

/** On the same machine or home network. */
export function isPrivate(address: string): boolean {
  const ip = address.replace(/^::ffff:(?=\d+\.)/i, '').toLowerCase();
  return /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip) || /^(::1$|f[cd]|fe[89ab])/.test(ip);
}
