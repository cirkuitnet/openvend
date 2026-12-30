import { type MarketplaceDescriptor, PostingDetails } from '@openvend/contract';
import { z } from 'zod';
import { CHOICE_STATES, type ItemChoice, POSTING_HOLDS, type PostingHold, type PostingSettings, WAIT_REASONS, onForNewItems, postingSettings } from '../inventory/posting.js';
import { salesCheckLate } from '../jobs/pacing.js';
import type { RenewState } from '../inventory/renew.js';
import type { Account, Alert, Item, Job, Listing, Photo, SaleEvent, Worker } from '../db/schema.js';

// `.meta({ id })` names a schema in the OpenAPI spec; the app's Dart classes take these names.

const date = z.iso.datetime({ offset: true });
export const nullableDate = date.nullable();
export const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export const LinkStateDto = z.enum(['linked', 'review', 'ignored']).meta({ id: 'LinkState' });
export const ListingStatusDto = z.enum(['active', 'sold', 'ended', 'draft', 'unknown']).meta({ id: 'ListingStatus' });
export const AccountStatusDto = z.enum(['connected', 'needs_auth', 'paused']).meta({ id: 'AccountStatus' });
export const JobStatusDto = z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']).meta({ id: 'JobStatus' });
export const SaleSourceDto = z.enum(['api', 'worker', 'manual']).meta({ id: 'SaleSource' });
export const WorkerKindDto = z.enum(['browser', 'extension']).meta({ id: 'WorkerKind' });
export const ExecutorDto = z.enum(['server', 'worker']).meta({ id: 'Executor' });

export const PhotoIssueDto = z.enum(['dark', 'blurry']).meta({ id: 'PhotoIssue' });

export const PhotoDto = z.object({
  id: z.uuid(),
  itemId: z.uuid(),
  position: z.number().int(),
  /** Null while an imported photo is still downloading. */
  url: z.string().nullable(),
  sourceUrl: z.string().nullable(),
  contentType: z.string().nullable(),
  bytes: z.number().int().nullable(),
  issues: z.array(PhotoIssueDto),
}).meta({ id: 'Photo' });
export const toPhotoDto = (p: Photo): z.infer<typeof PhotoDto> => ({
  id: p.id,
  itemId: p.item_id,
  position: p.position,
  url: p.storage_key ? `/api/photos/${p.id}/file` : null,
  sourceUrl: p.source_url,
  contentType: p.content_type,
  bytes: p.bytes,
  issues: p.issues ?? [],
});

export const ItemStatusDto = z.enum(['draft', 'active', 'sold', 'archived']).meta({ id: 'ItemStatus' });

/** Compared without regard to case. */
export const TagName = z.string().trim().min(1).max(50);

export const ItemDto = z.object({
  id: z.uuid(),
  sku: z.string().nullable(),
  title: z.string(),
  description: z.string(),
  priceCents: z.number().int().nullable(),
  costCents: z.number().int().nullable(),
  currency: z.string(),
  quantity: z.number().int(),
  condition: z.string().nullable(),
  brand: z.string().nullable(),
  size: z.string().nullable(),
  category: z.string().nullable(),
  notes: z.string(),
  /** The household's own labels, in alphabetical order. Never sent to a marketplace. */
  tags: z.array(z.string()),
  status: ItemStatusDto,
  soldAt: nullableDate,
  createdAt: date,
  updatedAt: date,
}).meta({ id: 'Item' });
export const toItemDto = (i: Omit<Item, 'search'>, tags: string[]): z.infer<typeof ItemDto> => ({
  id: i.id,
  sku: i.sku,
  title: i.title,
  description: i.description,
  priceCents: i.price_cents,
  costCents: i.cost_cents,
  currency: i.currency.trim(),
  quantity: i.quantity,
  condition: i.condition,
  brand: i.brand,
  size: i.size,
  category: i.category,
  notes: i.notes,
  tags,
  status: i.status,
  soldAt: iso(i.sold_at),
  createdAt: i.created_at.toISOString(),
  updatedAt: i.updated_at.toISOString(),
});

export const MatchCandidateDto = z.object({
  itemId: z.uuid(),
  score: z.number(),
  reasons: z.array(z.string()),
}).meta({ id: 'MatchCandidate' });

/** The mark may be older than the sale or the end of the listing. */
export const isPending = (l: Pick<Listing, 'status' | 'pending'>): boolean => l.status === 'active' && l.pending;

export const ListingDto = z.object({
  id: z.uuid(),
  accountId: z.uuid(),
  marketplace: z.string(),
  itemId: z.uuid().nullable(),
  linkState: LinkStateDto,
  matchCandidates: z.array(MatchCandidateDto),
  externalId: z.string(),
  url: z.string().nullable(),
  status: ListingStatusDto,
  /** Up, but promised to someone. */
  pending: z.boolean(),
  title: z.string(),
  priceCents: z.number().int().nullable(),
  currency: z.string().nullable(),
  quantity: z.number().int().nullable(),
  sku: z.string().nullable(),
  /** First photo the marketplace reported, for review screens. */
  photoUrl: z.string().nullable(),
  delistRequestedAt: nullableDate,
  /** Someone asked for it to be renewed, and it still waits. */
  renewRequestedAt: nullableDate,
  /** When OpenVend last renewed it. */
  renewedAt: nullableDate,
  /** Why renewing it didn't work when someone asked. */
  renewError: z.string().nullable(),
  listedAt: nullableDate,
  lastSeenAt: date,
  endedAt: nullableDate,
  soldAt: nullableDate,
}).meta({ id: 'Listing' });
export const toListingDto = (l: Listing): z.infer<typeof ListingDto> => ({
  id: l.id,
  accountId: l.account_id,
  marketplace: l.marketplace,
  itemId: l.item_id,
  linkState: l.link_state,
  matchCandidates: l.match_candidates,
  externalId: l.external_id,
  url: l.url,
  status: l.status,
  pending: isPending(l),
  title: l.title,
  priceCents: l.price_cents,
  currency: l.currency?.trim() ?? null,
  quantity: l.quantity,
  sku: l.sku,
  photoUrl: ((l.data.photoUrls as string[] | undefined) ?? [])[0] ?? null,
  delistRequestedAt: iso(l.delist_requested_at),
  renewRequestedAt: iso(l.renew_requested_at),
  renewedAt: iso(l.renewed_at),
  renewError: l.renew_error,
  listedAt: iso(l.listed_at),
  lastSeenAt: l.last_seen_at.toISOString(),
  endedAt: iso(l.ended_at),
  soldAt: iso(l.sold_at),
});

export const DuplicateReasonDto = z.enum(['photo', 'title']).meta({ id: 'DuplicateReason' });

/** Just enough of an item to recognise it. */
export const ItemCardDto = z
  .object({
    id: z.uuid(),
    title: z.string(),
    sku: z.string().nullable(),
    size: z.string().nullable(),
    priceCents: z.number().int().nullable(),
    currency: z.string(),
    status: ItemStatusDto,
    createdAt: z.iso.datetime({ offset: true }),
    coverPhotoUrl: z.string().nullable(),
    /** Marketplaces where it is live. */
    listedOn: z.array(z.string()),
  })
  .meta({ id: 'ItemCard' });
export type ItemCard = z.infer<typeof ItemCardDto>;

export const PostingDetailsDto = PostingDetails.meta({ id: 'PostingDetails' });

export const ItemMarketplaceDto = z.object({
  accountId: z.uuid(),
  marketplace: z.string(),
  label: z.string(),
  enabled: z.boolean(),
  state: z.enum(CHOICE_STATES).meta({ id: 'ItemMarketplaceState' }),
  /** Set for this marketplace by a person. Null: follows the item's price. */
  ownPriceCents: z.number().int().nullable(),
  /** Written for this marketplace. Null: the item's own. */
  ownTitle: z.string().nullable(),
  ownDescription: z.string().nullable(),
  /** What it costs there: its own price, or the item's plus the markup. */
  priceCents: z.number().int().nullable(),
  /** While `state` is needs_details: what to ask for, as in "a condition". */
  missing: z.array(z.string()),
  /** Why listing it failed. */
  error: z.string().nullable(),
  /** It failed, but may be up all the same. Someone has to look, and say so with settleListing. */
  mayBeUp: z.boolean(),
  /** It failed because the marketplace asks something nobody answered. Its details settle it. */
  needsDetails: z.boolean(),
  /** It failed because the account isn't ready. This page of the marketplace settles it. */
  accountUrl: z.string().nullable(),
  /** Whether "List now" would do something. */
  canListNow: z.boolean(),
  /** It is going up right now. */
  posting: z.boolean(),
  /** While `state` is waiting: what it waits for, and until when if that is known. */
  waitsFor: z.enum(WAIT_REASONS).meta({ id: 'WaitReason' }),
  waitsUntil: nullableDate,
  /** What was filled in of what the marketplace asks. Empty: nothing. */
  details: PostingDetailsDto,
}).meta({ id: 'ItemMarketplace' });
export const toItemMarketplaceDto = (c: ItemChoice): z.infer<typeof ItemMarketplaceDto> => ({
  accountId: c.account.id,
  marketplace: c.account.marketplace,
  label: c.account.label,
  enabled: c.enabled,
  state: c.state,
  ownPriceCents: c.ownPriceCents,
  ownTitle: c.ownTitle,
  ownDescription: c.ownDescription,
  priceCents: c.priceCents,
  missing: c.missing,
  error: c.postError,
  mayBeUp: c.mayBeUp,
  needsDetails: c.needsDetails,
  accountUrl: c.accountUrl,
  canListNow: c.canListNow,
  posting: c.posting,
  waitsFor: c.waitsFor,
  waitsUntil: iso(c.waitsUntil),
  details: c.details ?? {},
});

export const SaleDto = z.object({
  id: z.uuid(),
  itemId: z.uuid().nullable(),
  listingId: z.uuid().nullable(),
  marketplace: z.string().nullable(),
  source: SaleSourceDto,
  externalOrderId: z.string().nullable(),
  quantity: z.number().int(),
  priceCents: z.number().int().nullable(),
  currency: z.string().nullable(),
  cancelled: z.boolean(),
  /** The buyer committed but hasn't paid. Show it as "Awaiting payment". */
  awaitingPayment: z.boolean(),
  soldAt: date,
  cancelledAt: date.nullable(),
  /** When someone said that the buyer has it, or that it is on its way. */
  handedOverAt: date.nullable(),
}).meta({ id: 'Sale' });
export const toSaleDto = (s: SaleEvent): z.infer<typeof SaleDto> => ({
  id: s.id,
  itemId: s.item_id,
  listingId: s.listing_id,
  marketplace: s.marketplace,
  source: s.source,
  externalOrderId: s.external_order_id,
  quantity: s.quantity,
  priceCents: s.price_cents,
  currency: s.currency?.trim() ?? null,
  cancelled: s.cancelled,
  awaitingPayment: s.awaiting_payment,
  soldAt: s.sold_at.toISOString(),
  cancelledAt: s.cancelled_at?.toISOString() ?? null,
  handedOverAt: s.handed_over_at?.toISOString() ?? null,
});

// No id: the app's generator takes a nullable reference to a named schema for one that is never null.
export const ImportProgressDto = z.object({
  /** False once a visit has reached the end of the account's listings. */
  importing: z.boolean(),
  /** The last visit reached what looks like the end, but can't be sure. Someone can say so, or have it read again. */
  unconfirmed: z.boolean(),
  /** Whether "Import listings" may be asked for: nothing is running, and it isn't tomorrow's turn. */
  canImport: z.boolean(),
  /** A visit is under way right now. */
  running: z.boolean(),
  /** Listings read so far, sold ones included. */
  scanned: z.number().int(),
  listingsPerDay: z.number().int(),
  /** When the next visit starts, unless one is running. */
  nextAt: nullableDate,
  /** The day the last listing should be read. Null without an estimate of how many there are. */
  finishAt: nullableDate,
  /** Photos still to download, and when the last should be done. */
  photosLeft: z.number().int(),
  photosDoneAt: nullableDate,
  /** Listings still to open for their description and photos, those done, and when the last should be. */
  detailsLeft: z.number().int(),
  detailsRead: z.number().int(),
  detailsDoneAt: nullableDate,
  /** Listings are being opened right now. */
  detailsRunning: z.boolean(),
});
export type ImportProgress = z.infer<typeof ImportProgressDto>;

export const HoursDto = z.object({ from: z.number().int().min(0).max(23), to: z.number().int().min(0).max(23) });

export const PostingHoldDto = z.enum(POSTING_HOLDS).meta({ id: 'PostingHold' });

/** How items get listed on an account. */
export const PostingDto = z.object({
  /** Whether anything can put items up here. No: the marketplace has no adapter for it, or the account's worker is too old. */
  canList: z.boolean(),
  /** Whether OpenVend puts anything up here. */
  listItems: z.boolean(),
  /** Why nothing goes up, whatever is in line. */
  hold: PostingHoldDto,
  markupPercent: z.number(),
  /** List items without being asked for each one. */
  autoList: z.boolean(),
  /** What autoList replaced. Android apps up to 0.1.0 build 4 can't read an account without it. */
  newItems: z.enum(['always', 'never']).optional().meta({ deprecated: true }),
  /** Whether an item someone adds now starts out switched on. */
  onForNewItems: z.boolean(),
  /** With autoList: someone agreed to also list what is live on another account. */
  listFromOthers: z.boolean(),
  /** Items live on another account that would go up here if someone agreed to it. */
  fromOthers: z.number().int(),
  postsPerDay: z.number().int(),
  postHoursFrom: z.number().int(),
  postHoursTo: z.number().int(),
  /** Items in line, when the next goes up and when the last one should. */
  waiting: z.number().int(),
  nextAt: nullableDate,
  doneAt: nullableDate,
  /** Items switched on that wait for their description and photos from another marketplace. */
  copying: z.number().int(),
  /** Items switched on that lack a price, a photo, a description or a title that fits. */
  incomplete: z.number().int(),
}).meta({ id: 'Posting' });
export interface PostingQueue {
  canList: boolean;
  hold: PostingHold;
  copying: number;
  incomplete: number;
  fromOthers: number;
  waiting: number;
  nextAt: Date | null;
  doneAt: Date | null;
}

// No id, as for ImportProgressDto.
const TakeDownDto = z.object({
  enabled: z.boolean(),
  /** At most this many in 24 hours. */
  perDay: z.number().int(),
  /** It hides the listing, whatever the reason. False: all it can do is mark it sold. */
  hides: z.boolean(),
});

// No id, as for ImportProgressDto.
const RenewDto = z.object({
  /** Without being asked for each. */
  automatic: z.boolean(),
  /** At most this many in 24 hours. */
  perDay: z.number().int(),
  /** Listings someone asked for that are still waiting. */
  waiting: z.number().int(),
});

export const AccountDto = z.object({
  id: z.uuid(),
  marketplace: z.string(),
  label: z.string(),
  externalUserId: z.string().nullable(),
  status: AccountStatusDto,
  statusReason: z.string().nullable(),
  /** The worker that holds this account's login. Null: not signed in through a worker. */
  workerId: z.uuid().nullable(),
  /** Is a worker running that looks for sales here? Without one they go unnoticed. Null where the server does it itself. */
  workerOnline: z.boolean().nullable(),
  settings: z.record(z.string(), z.unknown()),
  salesCheckedUntil: nullableDate,
  /** Sales were last looked for longer ago than they should have been. */
  salesCheckLate: z.boolean(),
  lastImportAt: nullableDate,
  /** How many listings there are for sale, where the marketplace says so. */
  listingEstimate: z.number().int().nullable(),
  /** The first import on a marketplace that is read slowly. Null when there is none, or it is done. */
  importProgress: ImportProgressDto.nullable(),
  posting: PostingDto,
  /** Marking listings sold when their item sells elsewhere. Null where that isn't a choice, or the worker can't. */
  takeDown: TakeDownDto.nullable(),
  /** Listings opened a day, at most, to copy their description and photos. 0: off. Null where that can't be done. */
  detailsPerDay: z.number().int().nullable(),
  /** Renewing old listings. Null where the marketplace has no such thing, or the worker can't. */
  renew: RenewDto.nullable(),
  createdAt: date,
}).meta({ id: 'Account' });
const toPostingDto = (a: Account, marketplace: MarketplaceDescriptor | undefined, queue: PostingQueue): z.infer<typeof PostingDto> => {
  const { postHours, ...settings }: PostingSettings = postingSettings(a);
  const onForNew = onForNewItems(settings);
  return {
    ...settings,
    postHoursFrom: postHours.from,
    postHoursTo: postHours.to,
    onForNewItems: onForNew,
    newItems: onForNew ? 'always' : 'never',
    canList: queue.canList,
    hold: queue.hold,
    waiting: queue.waiting,
    copying: queue.copying,
    incomplete: queue.incomplete,
    fromOthers: queue.fromOthers,
    nextAt: iso(queue.nextAt),
    doneAt: iso(queue.doneAt),
  };
};
export const toAccountDto = (
  a: Account,
  marketplace: MarketplaceDescriptor | undefined,
  importProgress: ImportProgress | null = null,
  queue: PostingQueue = { canList: false, hold: 'none', copying: 0, incomplete: 0, fromOthers: 0, waiting: 0, nextAt: null, doneAt: null },
  takeDown: z.infer<typeof TakeDownDto> | null = null,
  detailsPerDay: number | null = null,
  renew: RenewState | null = null,
  workerOnline: boolean | null = null,
): z.infer<typeof AccountDto> => ({
  id: a.id,
  marketplace: a.marketplace,
  label: a.label,
  externalUserId: a.external_user_id,
  status: a.status,
  statusReason: a.status_reason,
  workerId: a.worker_id,
  workerOnline,
  settings: a.settings,
  salesCheckedUntil: iso(a.sales_checked_until),
  salesCheckLate: !!marketplace && salesCheckLate(a, marketplace),
  lastImportAt: iso(a.last_import_at),
  listingEstimate: a.listing_estimate,
  importProgress,
  posting: toPostingDto(a, marketplace, queue),
  takeDown,
  detailsPerDay,
  renew,
  createdAt: a.created_at.toISOString(),
});

export const JobDto = z.object({
  id: z.uuid(),
  type: z.string(),
  executor: ExecutorDto,
  marketplace: z.string().nullable(),
  accountId: z.uuid().nullable(),
  itemId: z.uuid().nullable(),
  listingId: z.uuid().nullable(),
  status: JobStatusDto,
  attempts: z.number().int(),
  maxAttempts: z.number().int(),
  result: z.record(z.string(), z.unknown()).nullable(),
  error: z.record(z.string(), z.unknown()).nullable(),
  runAfter: date,
  createdAt: date,
  startedAt: nullableDate,
  finishedAt: nullableDate,
}).meta({ id: 'Job' });
export const toJobDto = (j: Job): z.infer<typeof JobDto> => ({
  id: j.id,
  type: j.type,
  executor: j.executor,
  marketplace: j.marketplace,
  accountId: j.account_id,
  itemId: j.item_id,
  listingId: j.listing_id,
  status: j.status,
  attempts: j.attempts,
  maxAttempts: j.max_attempts,
  result: j.result,
  error: j.error,
  runAfter: j.run_after.toISOString(),
  createdAt: j.created_at.toISOString(),
  startedAt: iso(j.started_at),
  finishedAt: iso(j.finished_at),
});

export const AlertDto = z.object({
  id: z.uuid(),
  kind: z.string(),
  message: z.string(),
  accountId: z.uuid().nullable(),
  itemId: z.uuid().nullable(),
  listingId: z.uuid().nullable(),
  jobId: z.uuid().nullable(),
  createdAt: date,
  resolvedAt: nullableDate,
}).meta({ id: 'Alert' });
export const toAlertDto = (a: Alert): z.infer<typeof AlertDto> => ({
  id: a.id,
  kind: a.kind,
  message: a.message,
  accountId: a.account_id,
  itemId: a.item_id,
  listingId: a.listing_id,
  jobId: a.job_id,
  createdAt: a.created_at.toISOString(),
  resolvedAt: iso(a.resolved_at),
});

export const WorkerDto = z.object({
  id: z.uuid(),
  name: z.string(),
  kind: WorkerKindDto,
  accountIds: z.array(z.uuid()).nullable(),
  capabilities: z.array(z.unknown()),
  lastSeenAt: nullableDate,
  createdAt: date,
  revokedAt: nullableDate,
}).meta({ id: 'Worker' });
export const toWorkerDto = (w: Worker): z.infer<typeof WorkerDto> => ({
  id: w.id,
  name: w.name,
  kind: w.kind,
  accountIds: w.account_ids,
  capabilities: w.capabilities,
  lastSeenAt: iso(w.last_seen_at),
  createdAt: w.created_at.toISOString(),
  revokedAt: iso(w.revoked_at),
});

export const IdParams = z.object({ id: z.uuid() });
export const Paging = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});
export const Ok = z.object({ ok: z.boolean() }).meta({ id: 'Ok' });
