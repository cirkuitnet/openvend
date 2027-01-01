import type { ListingField, PostingDetails } from '@openvend/contract';
import type { AppOptions } from '../push/firebase.js';
import type { ColumnType, Generated, Insertable, Selectable, Updateable } from 'kysely';

type Timestamp = ColumnType<Date, Date | string, Date | string>;
type CreatedAt = ColumnType<Date, Date | string | undefined, never>;
type UpdatedAt = ColumnType<Date, Date | string | undefined, Date | string>;
/** jsonb: pg parses it on read; we serialize on write. */
type Json<T> = ColumnType<T, string, string>;
type JsonDefault<T> = ColumnType<T, string | undefined, string>;

export type ItemStatus = 'draft' | 'active' | 'sold' | 'archived';
export type AccountStatus = 'connected' | 'needs_auth' | 'paused';
export type ListingStatus = 'active' | 'sold' | 'ended' | 'draft' | 'unknown';
export type LinkState = 'linked' | 'review' | 'ignored';
export type SaleSource = 'api' | 'worker' | 'manual';
export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export type Executor = 'server' | 'worker';

export interface MatchCandidate {
  itemId: string;
  score: number;
  reasons: string[];
}

export interface AppUserTable {
  id: Generated<string>;
  email: string;
  name: string;
  password_hash: string;
  is_admin: Generated<boolean>;
  /** Their account at the login provider, once they have used it. Both or neither. */
  oidc_issuer: string | null;
  oidc_subject: string | null;
  created_at: CreatedAt;
}

/** At most one row. */
export interface LoginProviderTable {
  id: Generated<boolean>;
  name: string;
  issuer: string;
  client_id: string;
  /** Sealed. */
  client_secret: Buffer;
  passwords_home_only: Generated<boolean>;
  updated_at: UpdatedAt;
}

/** At most one row. None: the AI features are off. */
export interface AiSettingsTable {
  id: Generated<boolean>;
  provider: 'openai' | 'claude' | 'custom';
  /** Only for a custom server. */
  base_url: string | null;
  model: string;
  /** Sealed. */
  api_key: Buffer | null;
  /** Extra headers for a custom server, sealed. */
  headers: Buffer | null;
  /** Null: not checked. */
  reads_photos: boolean | null;
  auto_draft: Generated<boolean>;
  smart_search: Generated<boolean>;
  /** Answer by itself what marketplaces ask about items. */
  auto_fill: Generated<boolean>;
  /** Someone agreed to have a paid model go through the whole inventory. */
  fill_agreed: Generated<boolean>;
  updated_at: UpdatedAt;
}

/** At most one row. */
export interface SkuSettingsTable {
  id: Generated<boolean>;
  prefix: string;
  automatic: boolean;
  updated_at: UpdatedAt;
}

/** At most one row. None: no notifications on phones. */
export interface PushSettingsTable {
  id: Generated<boolean>;
  project_id: string;
  /** The Firebase project's service account, sealed. */
  key: Buffer;
  android: Json<AppOptions>;
  ios: Json<AppOptions>;
  updated_at: UpdatedAt;
}

/** A phone that wants notifications, for as long as it is logged in. */
export interface PushDeviceTable {
  id: Generated<string>;
  session_id: string;
  /** Firebase's id of the installed app. */
  fid: string | null;
  platform: 'android' | 'ios';
  sales: boolean;
  problems: boolean;
  created_at: CreatedAt;
}

/** At most one row, written on the first start. */
export interface ServerModeTable {
  id: Generated<boolean>;
  dev: boolean;
}

export interface SessionTable {
  id: Generated<string>;
  user_id: string;
  token_hash: string;
  created_at: CreatedAt;
  last_used_at: UpdatedAt;
  expires_at: Timestamp;
}

export interface ItemTable {
  id: Generated<string>;
  sku: string | null;
  title: string;
  description: Generated<string>;
  price_cents: number | null;
  cost_cents: number | null;
  currency: Generated<string>;
  quantity: Generated<number>;
  condition: string | null;
  brand: string | null;
  size: string | null;
  category: string | null;
  notes: Generated<string>;
  status: Generated<ItemStatus>;
  sold_at: Timestamp | null;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
  /** Kept up to date by Postgres. */
  search: ColumnType<string, undefined, never>;
}

export interface TagTable {
  id: Generated<string>;
  name: string;
  created_at: CreatedAt;
}

export interface ItemTagTable {
  item_id: string;
  tag_id: string;
}

export type PhotoIssue = 'dark' | 'blurry';

export interface PhotoTable {
  id: Generated<string>;
  item_id: string;
  position: Generated<number>;
  storage_key: string | null;
  source_url: string | null;
  content_type: string | null;
  bytes: number | null;
  sha256: string | null;
  /** In pixels. Null: not measured, or it can't be read. */
  long_side: number | null;
  /** Null: not checked. */
  issues: PhotoIssue[] | null;
  /** See inventory/photo-check.ts. Null: not checked, or too plain to tell apart. */
  fingerprint: string | null;
  created_at: CreatedAt;
}

export interface MarketplaceAccountTable {
  id: Generated<string>;
  marketplace: string;
  label: string;
  external_user_id: string | null;
  status: Generated<AccountStatus>;
  status_reason: string | null;
  credentials: Buffer | null;
  /** The worker that holds this account's login. */
  worker_id: string | null;
  settings: JsonDefault<Record<string, unknown>>;
  sales_checked_until: Timestamp | null;
  last_import_at: Timestamp | null;
  /** When the first import began, and when it first reached the end of the list. */
  import_started_at: Timestamp | null;
  import_finished_at: Timestamp | null;
  /** The most listings a visit has read, sold ones included. The next one goes further. */
  import_scanned: Generated<number>;
  /** What the last import read, if it reached what looked like the end but may not have been. */
  import_unconfirmed: number | null;
  /** How many listings there are, as far as the marketplace says so. */
  listing_estimate: number | null;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

/** Where a person wants an item listed. No row: the account's settings decide. */
/** Looks alike, but a person said these are different items. `a` is the lower id. */
export interface ItemDistinctTable {
  a: string;
  b: string;
}

/** What the AI said about two things that may be the same. See inventory/second-look.ts. */
export interface MatchOpinionTable {
  key: string;
  different: boolean;
  created_at: CreatedAt;
}

/** See marketplaces/offers.ts. */
export interface FieldOfferTable {
  marketplace: string;
  category_id: string;
  field: string;
  options: Json<string[]>;
  updated_at: UpdatedAt;
}

export interface ItemMarketplaceTable {
  item_id: string;
  account_id: string;
  enabled: boolean;
  /** Null: the item's price plus the account's markup. */
  price_cents: number | null;
  /** Null: the item's own. */
  title: string | null;
  description: string | null;
  /** What the marketplace asks beyond the item's own fields. */
  details: Json<PostingDetails | null> | null;
  post_error: string | null;
  /** Someone wants it up as soon as possible. Null once its job is queued. */
  asked_at: Date | null;
  /** Switched on together with many others, so it waits for a description. One a person switches on goes up without. */
  needs_description: Generated<boolean>;
  updated_at: UpdatedAt;
}

/** What the AI answered of a marketplace's questions. See inventory/answers.ts. */
export interface ItemAnswersTable {
  item_id: string;
  marketplace: string;
  details: Json<PostingDetails>;
  /** Required questions it left open, for a marketplace whose form takes a request. */
  open: JsonDefault<ListingField[]>;
  asked_about: string | null;
  updated_at: UpdatedAt;
}

export interface ListingTable {
  id: Generated<string>;
  account_id: string;
  marketplace: string;
  item_id: string | null;
  link_state: LinkState;
  match_candidates: JsonDefault<MatchCandidate[]>;
  external_id: string;
  url: string | null;
  status: ListingStatus;
  /** Marked as promised to someone when last seen. Only means something while it is active. */
  pending: Generated<boolean>;
  title: string;
  price_cents: number | null;
  currency: string | null;
  quantity: number | null;
  sku: string | null;
  data: JsonDefault<Record<string, unknown>>;
  delist_requested_at: Timestamp | null;
  /** Came down, or may have, at OpenVend's doing or request. Null once seen live again. */
  taken_down_at: Timestamp | null;
  /** Someone said it sold here, and the marketplace hasn't shown it as sold since. */
  told_sale_id: string | null;
  /** Browser marketplaces: when the listing's own page was read, last tried, and how often. */
  details_read_at: Timestamp | null;
  details_tried_at: Timestamp | null;
  details_tries: Generated<number>;
  /** Under review only: is a small copy of the cover stored, and its fingerprint (inventory/photo-check.ts). */
  cover_stored: Generated<boolean>;
  cover_fingerprint: string | null;
  /** Items a person said it isn't. */
  rejected_items: Generated<string[]>;
  /** When it can be renewed, as far as known, and how often it still can be. Null: not known. */
  renewable_at: Timestamp | null;
  renewals_left: number | null;
  /** When OpenVend last renewed it. */
  renewed_at: Timestamp | null;
  /** Someone wants it renewed. Null once it is, or can't be. */
  renew_requested_at: Timestamp | null;
  /** Why what they asked for didn't work. */
  renew_error: string | null;
  /** The marketplace didn't renew it: not again before this, whatever it says. */
  renew_retry_at: Timestamp | null;
  listed_at: Timestamp | null;
  /** Its place in the marketplace's own list, the newest first. Null: not known. */
  list_position: number | null;
  first_seen_at: CreatedAt;
  last_seen_at: UpdatedAt;
  ended_at: Timestamp | null;
  sold_at: Timestamp | null;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface SaleEventTable {
  id: Generated<string>;
  item_id: string | null;
  listing_id: string | null;
  account_id: string | null;
  marketplace: string | null;
  source: SaleSource;
  external_order_id: string | null;
  external_line_id: string | null;
  quantity: Generated<number>;
  price_cents: number | null;
  currency: string | null;
  cancelled: Generated<boolean>;
  cancelled_at: Timestamp | null;
  awaiting_payment: Generated<boolean>;
  applied_quantity: Generated<number>;
  /** When someone said that the buyer has it, or that it is on its way. */
  handed_over_at: Timestamp | null;
  sold_at: Timestamp;
  created_at: CreatedAt;
}

export interface JobTable {
  id: Generated<string>;
  type: string;
  executor: Executor;
  marketplace: string | null;
  account_id: string | null;
  item_id: string | null;
  listing_id: string | null;
  payload: JsonDefault<Record<string, unknown>>;
  result: Json<Record<string, unknown> | null> | null;
  error: Json<Record<string, unknown> | null> | null;
  status: Generated<JobStatus>;
  priority: Generated<number>;
  attempts: Generated<number>;
  max_attempts: Generated<number>;
  run_after: ColumnType<Date, Date | string | undefined, Date | string>;
  dedupe_key: string | null;
  lease_owner: string | null;
  lease_expires_at: Timestamp | null;
  created_at: CreatedAt;
  started_at: Timestamp | null;
  finished_at: Timestamp | null;
  updated_at: UpdatedAt;
}

export interface WorkerTable {
  id: Generated<string>;
  name: string;
  kind: 'browser' | 'extension';
  token_hash: string;
  account_ids: string[] | null;
  capabilities: JsonDefault<unknown[]>;
  last_seen_at: Timestamp | null;
  created_at: CreatedAt;
  revoked_at: Timestamp | null;
}

export interface ImportRunTable {
  id: Generated<string>;
  account_id: string;
  job_id: string | null;
  complete: boolean;
  stats: Json<ImportStats>;
  created_at: CreatedAt;
}

export interface ImportStats {
  seen: number;
  updated: number;
  linkedBySku: number;
  createdItems: number;
  needsReview: number;
  ended: number;
  sold: number;
}

export interface AlertTable {
  id: Generated<string>;
  kind: string;
  message: string;
  account_id: string | null;
  item_id: string | null;
  listing_id: string | null;
  job_id: string | null;
  created_at: CreatedAt;
  resolved_at: Timestamp | null;
}

export interface OauthStateTable {
  state: string;
  marketplace: string;
  user_id: string;
  account_id: string | null;
  created_at: CreatedAt;
  expires_at: Timestamp;
}

export interface DB {
  app_user: AppUserTable;
  login_provider: LoginProviderTable;
  ai_settings: AiSettingsTable;
  sku_settings: SkuSettingsTable;
  server_mode: ServerModeTable;
  push_settings: PushSettingsTable;
  push_device: PushDeviceTable;
  session: SessionTable;
  item: ItemTable;
  tag: TagTable;
  item_tag: ItemTagTable;
  photo: PhotoTable;
  match_opinion: MatchOpinionTable;
  marketplace_account: MarketplaceAccountTable;
  item_marketplace: ItemMarketplaceTable;
  field_offer: FieldOfferTable;
  item_answers: ItemAnswersTable;
  item_distinct: ItemDistinctTable;
  listing: ListingTable;
  sale_event: SaleEventTable;
  job: JobTable;
  worker: WorkerTable;
  import_run: ImportRunTable;
  alert: AlertTable;
  oauth_state: OauthStateTable;
}

export type Item = Selectable<ItemTable>;
export type NewItem = Insertable<ItemTable>;
export type ItemUpdate = Updateable<ItemTable>;
export type Photo = Selectable<PhotoTable>;
export type Account = Selectable<MarketplaceAccountTable>;
export type Listing = Selectable<ListingTable>;
export type Job = Selectable<JobTable>;
export type Worker = Selectable<WorkerTable>;
export type SaleEvent = Selectable<SaleEventTable>;
export type Alert = Selectable<AlertTable>;
export type AppUser = Selectable<AppUserTable>;
export type PushSettings = Selectable<PushSettingsTable>;
export type PushDevice = Selectable<PushDeviceTable>;
export type AiSettings = Selectable<AiSettingsTable>;
export type LoginProvider = Selectable<LoginProviderTable>;
