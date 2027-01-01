import type { ListingField, PostingDetails } from '@openvend/contract';
import { sql } from 'kysely';
import { AiError } from '../ai/models.js';
import { photoForModel } from '../ai/photo.js';
import { type AiService, DRAFT_PHOTOS } from '../ai/service.js';
import type { Database } from '../db/index.js';
import type { Account } from '../db/schema.js';
import type { ItemFacts, MarketplaceRegistry } from '../marketplaces/registry.js';
import { aboutItem, saveAnswers } from './answers.js';
import { isSureCategory, says } from './proof.js';
import { postingSettings } from './posting.js';
import type { PhotoStore } from './photos.js';

/** What can be asked within one tick of the scheduler. The rest has its turn a minute later. */
const ROUND_MS = 50_000;
/** As in second-look.ts. */
const WAIT_MS = 15 * 60_000;
const MAX_WAIT_MS = 24 * 3600_000;
/** For one item. A model at home may first have to load. */
const ITEM_MS = 280_000;
/** A paid model goes through no more than this without someone's yes. */
const FREE_OF_ASKING = 20;

/** An item that a marketplace has questions about, with what there is to answer them from. */
export interface ToAnswer extends ItemFacts {
  id: string;
  description: string;
  attributes: Record<string, string>;
  photoIds: string[];
  /** What a person chose there. */
  chosen: PostingDetails;
  /** What the AI found for another marketplace: a thing has one brand. */
  known: { Brand?: string[]; Size?: string[] };
  /** Whether the category it has on another marketplace is beyond doubt. Left out: it has none there. */
  sureElsewhere?: boolean;
}

export interface Answers {
  details: PostingDetails;
  open: ListingField[];
}

/** Answers a marketplace's questions with the connected AI. Throws an AiError when the model can't be asked. */
export type Answerer = (item: ToAnswer, signal: AbortSignal) => Promise<Answers>;

interface Waiting {
  item_id: string;
  about: string;
}

/**
 * Has the AI answer what marketplaces ask about items, before anyone lists them. First those meant to go up,
 * then the newest. It asks again only when what the questions are about changes.
 */
export class AnswerService {
  private running: Promise<number> | null = null;
  private waitUntil = 0;
  private stopped = false;
  private readonly failed = new Map<string, { times: number; until: number }>();

  constructor(
    private readonly db: Database,
    private readonly ai: AiService,
    private readonly registry: MarketplaceRegistry,
    private readonly answerers: ReadonlyMap<string, Answerer>,
  ) {}

  stop(): void {
    this.stopped = true;
  }

  /** One round at a time. Returns how many answers it saved. */
  run(now = Date.now()): Promise<number> {
    this.running ??= this.round(now).finally(() => (this.running = null));
    return this.running;
  }

  /** Whether it answers a marketplace's questions by itself, as things stand. */
  async answers(marketplace: string): Promise<boolean> {
    return this.answerers.has(marketplace) && !!(await this.ai.settings())?.auto_fill && (await this.asksFor()) === null;
  }

  /** How many items a paid model would go through once someone agrees. Null: nothing to agree to. */
  async asksFor(): Promise<number | null> {
    const s = await this.ai.settings();
    if (!s?.auto_fill || s.fill_agreed || s.provider === 'custom') return null;
    const items = new Set<string>();
    for (const account of await this.accounts()) for (const w of await this.waiting(account)) items.add(w.item_id);
    return items.size > FREE_OF_ASKING ? items.size : null;
  }

  private async accounts(): Promise<Account[]> {
    const all = await this.db.selectFrom('marketplace_account').selectAll().where('status', '=', 'connected').orderBy('created_at').execute();
    const use = all.filter((a) => this.answerers.has(a.marketplace) && postingSettings(a).listItems);
    // Answers are for a marketplace, whatever the account. The fullest form first: the others take from it.
    return use
      .filter((a, i) => use.findIndex((b) => b.marketplace === a.marketplace) === i)
      .sort((a, b) => Number(this.registry.hasForm(a.marketplace)) - Number(this.registry.hasForm(b.marketplace)));
  }

  private async round(now: number): Promise<number> {
    if (this.stopped || now < this.waitUntil || !(await this.ai.settings())?.auto_fill || (await this.asksFor()) !== null) return 0;
    const started = Date.now();
    let saved = 0;
    const accounts = await this.accounts();
    const lines = await Promise.all(accounts.map((a) => this.waiting(a)));
    // Item by item, so that one is complete before the next begins.
    const order = new Map<string, number>();
    for (const line of lines) line.forEach((w, i) => order.set(w.item_id, Math.min(order.get(w.item_id) ?? Infinity, i)));
    const asked = lines
      .flatMap((line, i) => line.map((w) => ({ ...w, account: accounts[i]!, key: `${accounts[i]!.marketplace}:${w.item_id}:${w.about}` })))
      .filter((w) => now >= (this.failed.get(w.key)?.until ?? 0))
      .sort((a, b) => order.get(a.item_id)! - order.get(b.item_id)!);
    for (const { item_id, about, account, key } of asked) {
      if (this.stopped || Date.now() - started > ROUND_MS) break;
      const times = this.failed.get(key)?.times ?? 0;
      this.failed.set(key, { times: times + 1, until: now + Math.min(MAX_WAIT_MS, WAIT_MS * 2 ** times) });
      try {
        if (!(await this.answer(item_id, account, about))) continue;
      } catch (err) {
        if (err instanceof AiError) this.waitUntil = now + WAIT_MS;
        throw err;
      }
      this.failed.delete(key);
      saved++;
    }
    return saved;
  }

  /** Items without answers, or whose answers are about something else by now. */
  private async waiting(account: Account): Promise<Waiting[]> {
    const { rows } = await sql<Waiting>`
      SELECT i.id AS item_id, q.about
      FROM item i
      LEFT JOIN item_marketplace m ON m.item_id = i.id AND m.account_id = ${account.id}
      LEFT JOIN item_answers a ON a.item_id = i.id AND a.marketplace = ${account.marketplace}
      CROSS JOIN LATERAL (
        SELECT ${aboutItem(account.marketplace)} AS about
      ) q
      WHERE i.status = 'active' AND i.quantity > 0
        AND (a.asked_about IS DISTINCT FROM q.about OR (m.details ? 'categoryId' AND m.details->>'categoryId' IS DISTINCT FROM a.details->>'categoryId'))
        AND NOT EXISTS (SELECT 1 FROM listing l WHERE l.item_id = i.id AND l.account_id = ${account.id})
        -- Its text and photos are still on their way.
        AND NOT EXISTS (SELECT 1 FROM job WHERE item_id = i.id AND type = 'fetch_photo' AND status IN ('queued', 'running'))
        AND EXISTS (SELECT 1 FROM photo WHERE item_id = i.id AND storage_key IS NOT NULL)
      ORDER BY COALESCE(m.enabled, false) DESC, i.created_at DESC
    `.execute(this.db);
    return rows;
  }

  private async answer(itemId: string, account: Account, about: string): Promise<boolean> {
    const item = await this.load(itemId, account);
    if (!item) return false;
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), ITEM_MS);
    try {
      const { details, open } = await this.answerers.get(account.marketplace)!(item, stop.signal);
      await saveAnswers(this.db, itemId, account.marketplace, { details, open, askedAbout: about });
      return true;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Null: deleted in the meantime. */
  private async load(itemId: string, account: Account): Promise<ToAnswer | null> {
    const item = await this.db.selectFrom('item').selectAll().where('id', '=', itemId).executeTakeFirst();
    if (!item) return null;
    const [choice, others, listings, photos] = await Promise.all([
      this.db.selectFrom('item_marketplace').select(['title', 'description', 'details']).where('item_id', '=', itemId).where('account_id', '=', account.id).executeTakeFirst(),
      this.db.selectFrom('item_answers').select('details').where('item_id', '=', itemId).where('marketplace', '<>', account.marketplace).execute(),
      this.db.selectFrom('listing').select('data').where('item_id', '=', itemId).where('link_state', '=', 'linked').where('marketplace', '<>', account.marketplace).orderBy('created_at').execute(),
      this.db.selectFrom('photo').select('id').where('item_id', '=', itemId).where('storage_key', 'is not', null).orderBy('position').limit(DRAFT_PHOTOS).execute(),
    ]);
    const found = (name: 'Brand' | 'Size') => others.map((o) => o.details.aspects?.[name]).find((values) => values?.length);
    const placed = others.filter((o) => o.details.categoryId);
    const [Brand, Size] = [found('Brand'), found('Size')];
    return {
      id: itemId,
      title: choice?.title ?? item.title,
      description: choice?.description ?? item.description,
      brand: item.brand,
      size: item.size,
      condition: item.condition,
      category: item.category,
      attributes: Object.assign({}, ...listings.map((l) => (l.data.extra as { attributes?: object } | undefined)?.attributes ?? {})),
      photoIds: photos.map((p) => p.id),
      chosen: choice?.details ?? {},
      known: { ...(Brand ? { Brand } : {}), ...(Size ? { Size } : {}) },
      ...(placed.length ? { sureElsewhere: placed.every((o) => !o.details.check?.includes('category')) } : {}),
    };
  }
}

/** Small copies of an item's photos, if the model sees any. */
export async function photosForModel(ai: AiService, photos: Pick<PhotoStore, 'read'>, ids: readonly string[]): Promise<Buffer[]> {
  if ((await ai.settings())?.reads_photos === false) return [];
  const files = await Promise.all(ids.slice(0, DRAFT_PHOTOS).map((id) => photos.read(id).catch(() => null)));
  const small = await Promise.all(files.map((f) => f && photoForModel(f).catch(() => null)));
  return small.filter((f) => f !== null);
}

/**
 * For marketplaces whose form is known beforehand (ListingForm). It picks the category, and reads a brand and a
 * size. The condition is a person's to say. What the item doesn't say itself waits for a person.
 */
export function formAnswerer(ai: AiService, registry: MarketplaceRegistry, photos: Pick<PhotoStore, 'read'>, marketplace: string): Answerer {
  const name = registry.get(marketplace)!.displayName;
  const same = (text: string | null | undefined) => (text ?? '').toLowerCase().replaceAll('’', "'").trim();
  return async (item, signal) => {
    const images = await photosForModel(ai, photos, item.photoIds);
    const { id: _, attributes, photoIds: __, chosen, known, sureElsewhere, ...facts } = item;
    const text = Object.fromEntries(Object.entries({ ...facts, ...attributes }).flatMap(([key, value]) => (value?.trim() ? [[key, value]] : [])));
    const suggested: string[] = [];
    const check: string[] = [];
    let details: PostingDetails = { ...chosen };

    const before = registry.prepare(marketplace, facts, chosen)!;
    const categories = before.fields.find((f) => f.id === 'category')?.options ?? [];
    const byRule = before.details.categoryId;
    // The item may say it in the marketplace's own words.
    const said = byRule && `${same(facts.category)} >`.startsWith(`${same(before.details.categoryName)} >`);
    if (!chosen.categoryId && categories.length && !said) {
      const id = await ai.pickCategory(name, text, images.slice(0, 1), categories, signal);
      // Two that agree need nobody.
      if (id && id !== byRule) {
        const picked = categories.find((c) => c.id === id)!.name;
        details = { ...details, categoryId: id, categoryName: picked };
        suggested.push('category');
        // The words of the item point to another one.
        if (byRule || !isSureCategory(picked, item, sureElsewhere)) check.push('category');
      }
    }

    const form = registry.prepare(marketplace, facts, details)!;
    const aspects: Record<string, string[]> = {};
    const empty = form.fields.filter((f) => f.id !== 'category' && f.id !== 'condition' && !form.details.aspects?.[f.id]?.length && !(f.id in (chosen.aspects ?? {})));
    const ask = empty.filter((f) => !known[f.id as 'Brand' | 'Size']);
    const questions = ask.map((f) => ({ name: f.id, required: !!f.needs, multiple: false, freeText: !f.options.length, values: f.options.map((o) => o.name) }));
    const { answers } = questions.length ? await ai.fillForm(name, text, images, questions, signal) : { answers: [] };
    for (const field of empty) {
      const answer = answers.find((a) => a.field === field.id);
      // A brand or size that is only usual for such a thing helps nobody.
      const value = known[field.id as 'Brand' | 'Size']?.[0] ?? (answer?.from !== 'guess' ? answer?.values[0]?.trim() : undefined);
      if (!value || /^(null|none|n\/?a|unknown|unbranded|does not apply)$/i.test(value)) continue;
      const taken = registry.prepare(marketplace, { ...facts, [field.id.toLowerCase()]: value }, details)!.details.aspects?.[field.id];
      if (!taken?.length) continue;
      aspects[field.id] = taken;
      suggested.push(field.id);
      if (!says(item, field.id, value)) check.push(field.id);
    }
    const categoryId = form.details.categoryId;
    return {
      // Its questions are known at any time.
      open: [],
      details: {
        ...(categoryId && (chosen.categoryId || suggested.includes('category')) ? { categoryId, categoryName: form.details.categoryName ?? categoryId } : {}),
        aspects,
        suggested,
        check,
        aiFilled: true,
      },
    };
  };
}
