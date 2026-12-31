import type { MarketplaceDescriptor, Pacing } from '@openvend/contract';
import type { Account } from '../db/schema.js';

const DAY_MS = 24 * 3600_000;
/** Less than a day, so that a daily batch doesn't drift later and later. */
const BETWEEN_BATCHES_MS = 20 * 3600_000;

/** A first import whose batch failed for good tries again after this long. */
export const BATCH_RETRY_MS = 20 * 3600_000;

/** Jobs with at least this priority were asked for by a person, or are urgent. They ignore quiet hours. */
export const ASKED_FOR = 5;

/** A take-down that can't wait: before anything a person asked for, and a visit that only reads ends early for it. */
export const URGENT = ASKED_FOR + 1;

export interface PacingSettings {
  listingsPerDay?: number;
  delistsPerDay?: number;
  /** 0: don't open listings. */
  detailsPerDay?: number;
  /** Null: work around the clock. */
  quietHours?: Pacing['quietHours'] | null;
}

type PacedAccount = Pick<Account, 'settings' | 'import_finished_at' | 'last_import_at' | 'import_scanned' | 'listing_estimate'>;

export function pacingOf(d: MarketplaceDescriptor | undefined, account: Pick<Account, 'settings'>) {
  if (!d?.pacing) return null;
  const s = account.settings as PacingSettings;
  return {
    ...d.pacing,
    listingsPerDay: s.listingsPerDay ?? d.pacing.listingsPerDay,
    delistsPerDay: s.delistsPerDay ?? d.pacing.delistsPerDay,
    detailsPerDay: s.detailsPerDay ?? d.pacing.detailsPerDay,
    quietHours: s.quietHours === undefined ? d.pacing.quietHours : s.quietHours,
  };
}

/** Quiet hours in the server's time zone (TZ). They may span midnight. */
export function isQuiet(quiet: Pacing['quietHours'] | null, at: Date): boolean {
  if (!quiet || quiet.from === quiet.to) return false;
  const h = at.getHours();
  return quiet.from < quiet.to ? h >= quiet.from && h < quiet.to : h >= quiet.from || h < quiet.to;
}

/** `at`, or the end of the quiet hours it falls in. */
export function afterQuiet(quiet: Pacing['quietHours'] | null, at: Date): Date {
  if (!isQuiet(quiet, at)) return at;
  const end = new Date(at);
  end.setHours(quiet!.to, 0, 0, 0);
  if (end <= at) end.setDate(end.getDate() + 1);
  return end;
}

/**
 * Has it been too long since sales were looked for? One missed check happens. After two, plus
 * the quiet hours in between, something is wrong, whatever the account's status says.
 */
export function salesCheckLate(a: Account, d: MarketplaceDescriptor, now = new Date()): boolean {
  const every = ((a.settings as { salesPollMinutes?: number }).salesPollMinutes ?? d.salesPollMinutes) * 60_000;
  const quiet = d.pacing?.salesChecksAtNight ? null : (pacingOf(d, a)?.quietHours ?? null);
  const next = (from: Date) => afterQuiet(quiet, new Date(from.getTime() + every));
  return now.getTime() > next(next(a.sales_checked_until ?? a.created_at)).getTime() + LATE_GRACE_MS;
}
/** For the check itself, and a queue in front of it. */
const LATE_GRACE_MS = 30 * 60_000;

/** The first day of opening listings goes up to this many, the second twice that, and so on up to the account's limit. */
const FIRST_DETAILS = 100;

/** How many listings may be opened on the day `now` is in, given when the first one was. */
export function detailsToday(perDay: number, first: Date | null, now = new Date()): number {
  const day = first ? Math.floor((now.getTime() - first.getTime()) / DAY_MS) : 0;
  return Math.min(perDay, FIRST_DETAILS * (day + 1));
}

/** When `left` more listings should have been opened. */
export function detailsDoneAt(left: number, perDay: number, first: Date | null, now = new Date()): Date {
  let days = 0;
  for (let at = now; left > 0; at = new Date(at.getTime() + DAY_MS)) {
    const today = detailsToday(perDay, first ?? now, at);
    if (today === perDay) return new Date(now.getTime() + (days + left / perDay) * DAY_MS);
    days += Math.min(1, left / today);
    left -= today;
  }
  return new Date(now.getTime() + days * DAY_MS);
}

/** How many hours of the day aren't quiet. */
export const hoursAwake = (quiet: Pacing['quietHours'] | null): number => 24 - (quiet ? (quiet.to - quiet.from + 24) % 24 : 0);

/** Time from one visit that reads details to the next, to spread them over the hours that aren't quiet. */
export function detailsEveryMs(p: Pick<Pacing, 'detailsPerDay' | 'detailsPerVisit'> & { quietHours: Pacing['quietHours'] | null }): number {
  return (hoursAwake(p.quietHours) * 3600_000) / Math.ceil(p.detailsPerDay / p.detailsPerVisit);
}

/** While the first import is under way: when the next batch may start. Null: no need to wait. */
export function nextBatchAt(account: PacedAccount, now = new Date()): Date | null {
  if (account.import_finished_at || !account.last_import_at) return null;
  const next = new Date(account.last_import_at.getTime() + BETWEEN_BATCHES_MS);
  return next > now ? next : null;
}

/**
 * The day the first import should finish. `target` is how far the batch that is running or
 * waiting will read. Null without an estimate of the total, or when there turn out to be more.
 */
export function finishDate(account: PacedAccount, perDay: number, next: Date, target: number): Date | null {
  const total = account.listing_estimate;
  // In one visit it takes less than an hour, too short to foretell from here.
  if (!perDay || total === null || total <= account.import_scanned) return null;
  const batchesAfter = Math.max(0, Math.ceil((total - target) / perDay));
  return new Date(next.getTime() + batchesAfter * DAY_MS);
}
