import { createHmac, timingSafeEqual } from 'node:crypto';

// Crockford base32: no I, L, O or U, so a code read off a terminal can't be mistyped.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * The code that proves whoever creates the first admin can read the server's log, not just
 * reach its port. Derived from SECRET_KEY, so it needs no storage and survives restarts.
 * It is useless once a user exists: setup is closed from then on.
 */
export function setupCode(secretKey: string): string {
  const mac = createHmac('sha256', secretKey).update('openvend:setup-code:v1').digest();
  const chars = [...mac.subarray(0, 8)].map((b) => ALPHABET[b % 32]).join('');
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

/** Compare what someone typed: case, spaces and dashes don't matter, look-alikes are folded. */
export function setupCodeMatches(secretKey: string, typed: string): boolean {
  const normalize = (s: string) =>
    s.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  const expected = Buffer.from(normalize(setupCode(secretKey)));
  const actual = Buffer.from(normalize(typed));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
