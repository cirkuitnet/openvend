import { z } from 'zod';
import type { Account, Alert, Item, Job, Listing, Photo, SaleEvent, Worker } from '../db/schema.js';

const date = z.iso.datetime({ offset: true });
const nullableDate = date.nullable();
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export const PhotoDto = z.object({
  id: z.uuid(),
  itemId: z.uuid(),
  position: z.number().int(),
  /** Null while an imported photo is still downloading. */
  url: z.string().nullable(),
  sourceUrl: z.string().nullable(),
  contentType: z.string().nullable(),
  bytes: z.number().int().nullable(),
});
export const toPhotoDto = (p: Photo): z.infer<typeof PhotoDto> => ({
  id: p.id,
  itemId: p.item_id,
  position: p.position,
  url: p.storage_key ? `/api/photos/${p.id}/file` : null,
  sourceUrl: p.source_url,
  contentType: p.content_type,
  bytes: p.bytes,
});

export const ItemStatusDto = z.enum(['draft', 'active', 'sold', 'archived']);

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
  status: ItemStatusDto,
  soldAt: nullableDate,
  createdAt: date,
  updatedAt: date,
});
export const toItemDto = (i: Item): z.infer<typeof ItemDto> => ({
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
  status: i.status,
  soldAt: iso(i.sold_at),
  createdAt: i.created_at.toISOString(),
  updatedAt: i.updated_at.toISOString(),
});

export const MatchCandidateDto = z.object({
  itemId: z.uuid(),
  score: z.number(),
  reasons: z.array(z.string()),
});

export const ListingDto = z.object({
  id: z.uuid(),
  accountId: z.uuid(),
  marketplace: z.string(),
  itemId: z.uuid().nullable(),
  linkState: z.enum(['linked', 'review', 'ignored']),
  matchCandidates: z.array(MatchCandidateDto),
  externalId: z.string(),
  url: z.string().nullable(),
  status: z.enum(['active', 'sold', 'ended', 'draft', 'unknown']),
  title: z.string(),
  priceCents: z.number().int().nullable(),
  currency: z.string().nullable(),
  quantity: z.number().int().nullable(),
  sku: z.string().nullable(),
  /** First photo the marketplace reported, for review screens. */
  photoUrl: z.string().nullable(),
  delistRequestedAt: nullableDate,
  listedAt: nullableDate,
  lastSeenAt: date,
  endedAt: nullableDate,
  soldAt: nullableDate,
});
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
  title: l.title,
  priceCents: l.price_cents,
  currency: l.currency?.trim() ?? null,
  quantity: l.quantity,
  sku: l.sku,
  photoUrl: ((l.data.photoUrls as string[] | undefined) ?? [])[0] ?? null,
  delistRequestedAt: iso(l.delist_requested_at),
  listedAt: iso(l.listed_at),
  lastSeenAt: l.last_seen_at.toISOString(),
  endedAt: iso(l.ended_at),
  soldAt: iso(l.sold_at),
});

export const SaleDto = z.object({
  id: z.uuid(),
  itemId: z.uuid().nullable(),
  listingId: z.uuid().nullable(),
  marketplace: z.string().nullable(),
  source: z.enum(['api', 'worker', 'manual']),
  externalOrderId: z.string().nullable(),
  quantity: z.number().int(),
  priceCents: z.number().int().nullable(),
  currency: z.string().nullable(),
  cancelled: z.boolean(),
  soldAt: date,
});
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
  soldAt: s.sold_at.toISOString(),
});

export const AccountDto = z.object({
  id: z.uuid(),
  marketplace: z.string(),
  label: z.string(),
  externalUserId: z.string().nullable(),
  status: z.enum(['connected', 'needs_auth', 'paused']),
  statusReason: z.string().nullable(),
  settings: z.record(z.string(), z.unknown()),
  salesCheckedUntil: nullableDate,
  lastImportAt: nullableDate,
  createdAt: date,
});
export const toAccountDto = (a: Account): z.infer<typeof AccountDto> => ({
  id: a.id,
  marketplace: a.marketplace,
  label: a.label,
  externalUserId: a.external_user_id,
  status: a.status,
  statusReason: a.status_reason,
  settings: a.settings,
  salesCheckedUntil: iso(a.sales_checked_until),
  lastImportAt: iso(a.last_import_at),
  createdAt: a.created_at.toISOString(),
});

export const JobDto = z.object({
  id: z.uuid(),
  type: z.string(),
  executor: z.enum(['server', 'worker']),
  marketplace: z.string().nullable(),
  accountId: z.uuid().nullable(),
  itemId: z.uuid().nullable(),
  listingId: z.uuid().nullable(),
  status: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']),
  attempts: z.number().int(),
  maxAttempts: z.number().int(),
  result: z.record(z.string(), z.unknown()).nullable(),
  error: z.record(z.string(), z.unknown()).nullable(),
  runAfter: date,
  createdAt: date,
  startedAt: nullableDate,
  finishedAt: nullableDate,
});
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
});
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
  kind: z.enum(['browser', 'extension']),
  accountIds: z.array(z.uuid()).nullable(),
  capabilities: z.array(z.unknown()),
  lastSeenAt: nullableDate,
  createdAt: date,
  revokedAt: nullableDate,
});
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
export const Ok = z.object({ ok: z.literal(true) });
