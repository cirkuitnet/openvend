import type { MarketplaceDescriptor, Pacing } from '@openvend/contract';
import type { Account } from '../db/schema.js';

const DAY_MS = 24 * 3600_000;
/** Less than a day, so that a daily batch doesn't drift later and later. */
const BETWEEN_BATCHES_MS = 20 * 3600_000;

/** Jobs with at least this priority were asked for by a person, or are urgent. They ignore quiet hours. */
export const ASKED_FOR = 5;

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

/** Time from one visit that reads details to the next, to spread them over the hours that aren't quiet. */
export function detailsEveryMs(p: Pick<Pacing, 'detailsPerDay' | 'detailsPerVisit'> & { quietHours: Pacing['quietHours'] | null }): number {
  const quiet = p.quietHours ? (p.quietHours.to - p.quietHours.from + 24) % 24 : 0;
  return ((24 - quiet) * 3600_000) / Math.ceil(p.detailsPerDay / p.detailsPerVisit);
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
  if (total === null || total <= account.import_scanned) return null;
  const batchesAfter = Math.max(0, Math.ceil((total - target) / perDay));
  return new Date(next.getTime() + batchesAfter * DAY_MS);
}
