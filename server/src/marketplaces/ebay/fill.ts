import type { PostingDetails } from '@openvend/contract';
import { AiError } from '../../ai/models.js';
import { photoForModel } from '../../ai/photo.js';
import { type AiService, DRAFT_PHOTOS, type FormAnswer } from '../../ai/service.js';
import type { Database } from '../../db/index.js';
import type { PhotoStore } from '../../inventory/photos.js';
import type { CategoryForm, EbayAspect, EbayCatalog } from './catalog.js';
import { type ItemFacts, NO_CONDITION, type PreparedListing, named, plain, prepareListing } from './listing.js';

/** Someone is looking at a spinner, and Cloudflare cuts a request off after 100 seconds. */
export const PERSON_WAITS_MS = 90_000;
/** A model at home may first have to load. The job itself may take ten minutes. */
export const JOB_WAITS_MS = 280_000;
const NAME = 'eBay';

/**
 * A model reads these wrong, or makes them up, and buyers return items over them. So they only count
 * when the item's own text says the same.
 */
const PROOF = /brand|model|\bsize\b|\b(mpn|upc|ean|isbn)\b|number|year|\bage\b|antique|vintage|original|signed|autograph|authentic|certif|country|region of|era\b|edition|material|fabric|dimension|length|width|height|diameter|weight|capacity|volume|tested|compatible/i;
/** "Regular" or "Plus" is a kind of size, and nearly always plain. */
const NO_PROOF = /^size type$/i;

/** Completes eBay's form with a connected AI. Only fields that are still empty. */
export class EbayFiller {
  constructor(
    private readonly db: Database,
    private readonly ai: AiService,
    private readonly catalog: EbayCatalog,
    private readonly photos: Pick<PhotoStore, 'read'>,
  ) {}

  /** What the marketplaces an item was copied from say about it, beyond its own fields. */
  async attributes(itemId: string): Promise<Record<string, string>> {
    const rows = await this.db
      .selectFrom('listing')
      .select('data')
      .where('item_id', '=', itemId)
      .where('link_state', '=', 'linked')
      .where('marketplace', '<>', 'ebay')
      .orderBy('created_at')
      .execute();
    return Object.assign({}, ...rows.map((r) => (r.data.extra as { attributes?: object } | undefined)?.attributes ?? {}));
  }

  /** The first photos of an item, for a model. */
  async photoIds(itemId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom('photo')
      .select('id')
      .where('item_id', '=', itemId)
      .where('storage_key', 'is not', null)
      .orderBy('position')
      .limit(DRAFT_PHOTOS)
      .execute();
    return rows.map((r) => r.id);
  }

  /** Whether it may do so without being asked. */
  async isOn(): Promise<boolean> {
    return (await this.ai.settings())?.auto_fill ?? false;
  }

  /** Throws an AiError when the model can't be asked. */
  async fill(facts: ItemFacts & { description?: string | undefined }, chosen: PostingDetails, photoIds: readonly string[], waitMs = PERSON_WAITS_MS): Promise<PreparedListing> {
    let timer: NodeJS.Timeout | undefined;
    const stop = new AbortController();
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new AiError('The AI took too long to answer.'));
        stop.abort();
      }, waitMs);
    });
    try {
      return await Promise.race([this.ask(facts, chosen, photoIds, stop.signal), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async ask(facts: ItemFacts & { description?: string | undefined }, chosen: PostingDetails, photoIds: readonly string[], signal: AbortSignal): Promise<PreparedListing> {
    const images = await this.images(photoIds);
    const { attributes, ...own } = facts;
    const item = Object.fromEntries(Object.entries({ ...own, ...attributes }).flatMap(([name, value]) => (value?.trim() ? [[name, value]] : [])));
    let picks = false;

    let start = chosen;
    if (!chosen.categoryId) {
      const found = await this.catalog.suggest(facts.title);
      const options = found.map((c) => ({ id: c.id, name: [c.path, c.name].filter(Boolean).join(' > ') }));
      // eBay goes by the title alone, and its first idea isn't always the right one.
      const id = options.length > 1 ? await this.ai.pickCategory(NAME, item, images.slice(0, 1), options, signal) : null;
      const picked = options.find((c) => c.id === id);
      if (picked) {
        start = { ...chosen, categoryId: picked.id, categoryName: picked.name };
        picks = true;
      }
    }

    const prepared = await prepareListing(this.catalog, facts, start);
    if (!prepared.form) return prepared;
    const suggested = new Set(prepared.details.suggested);
    if (picks) suggested.add('category');
    const aspects = { ...prepared.details.aspects };
    const open = prepared.form.aspects.filter((a) => !aspects[a.name] && (a.required || !start.aspects?.[a.name]));
    const { answers, weightOz } = await this.ai.fillForm(NAME, item, images, open, signal);
    const text = [facts.title, facts.description, facts.brand, facts.size, facts.category, ...Object.values(attributes ?? {})].filter(Boolean).join('\n');
    const check = new Set(prepared.details.check);
    for (const aspect of open) {
      const answer = answers.find((a) => a.field === aspect.name);
      const values = answer ? valuesOf(aspect, answer) : [];
      if (values.length) {
        const sure = isSure(aspect, answer!, values, facts, text);
        if (!sure && !aspect.required) continue;
        if (!sure) check.add(aspect.name);
        aspects[aspect.name] = values;
      } else if (aspect.name === 'Brand' && aspect.required && !facts.brand?.trim() && (aspect.freeText || aspect.values.includes('Unbranded'))) {
        // What sellers put for a thing without one. But it may have one that just can't be seen.
        aspects.Brand = ['Unbranded'];
        check.add('Brand');
      } else {
        continue;
      }
      suggested.add(aspect.name);
    }
    const weight = prepared.details.weightOz ?? weightOz ?? undefined;
    if (weight && !prepared.details.weightOz) suggested.add('weight');
    return {
      form: prepared.form,
      details: {
        ...prepared.details,
        aspects,
        ...(weight ? { weightOz: weight } : {}),
        ...(suggested.size ? { suggested: [...suggested] } : {}),
        ...(check.size ? { check: [...check] } : {}),
        aiFilled: true,
      },
      missing: missingFrom(prepared.form, prepared.details.conditionId, aspects),
    };
  }

  private async images(ids: readonly string[]): Promise<Buffer[]> {
    if ((await this.ai.settings())?.reads_photos === false) return [];
    const files = await Promise.all(ids.slice(0, DRAFT_PHOTOS).map((id) => this.photos.read(id).catch(() => null)));
    const small = await Promise.all(files.map((f) => f && photoForModel(f).catch(() => null)));
    return small.filter((f) => f !== null);
  }
}

function missingFrom(form: CategoryForm, conditionId: string | undefined, aspects: Record<string, string[]>): string[] {
  return [...(form.conditionRequired && !conditionId ? [NO_CONDITION] : []), ...form.aspects.filter((a) => a.required && !aspects[a.name]?.length).map((a) => a.name)];
}

/** What eBay takes of an answer, worded as eBay does. */
function valuesOf(aspect: EbayAspect, { values }: FormAnswer): string[] {
  const out = values.flatMap((v) => {
    const value = v.trim();
    if (!value || /^(null|none|n\/?a|unknown|not specified|does not apply|other value|another value)$/i.test(value)) return [];
    const same = aspect.values.find((x) => x.toLowerCase() === value.toLowerCase());
    return same ?? (aspect.freeText && value.length <= aspect.maxLength ? value : []);
  });
  return [...new Set(out)].slice(0, aspect.multiple ? 5 : 1);
}

/** Whether an answer may go up without a person having seen it. */
function isSure(aspect: EbayAspect, answer: FormAnswer, values: string[], facts: ItemFacts, text: string): boolean {
  if (!PROOF.test(aspect.name) || NO_PROOF.test(aspect.name)) return answer.from !== 'guess' || values.every((v) => says(text, aspect, v));
  // Nobody writes that a thing isn't signed or vintage.
  if (values.every((v) => /^no$/i.test(v))) return answer.from !== 'guess' && !says(text, aspect, 'Yes');
  // A brand that isn't there can only be seen.
  if (values.every((v) => v === 'Unbranded')) return answer.from !== 'guess' && !facts.brand?.trim();
  return values.every((v) => says(text, aspect, v));
}

/** Whether the item's own text gives this answer. */
function says(text: string, aspect: EbayAspect, value: string): boolean {
  const words = plain(text);
  if (/^yes$/i.test(value)) {
    // "Vintage: Yes" goes by the word vintage, but not by "not vintage".
    const name = plain(aspect.name).trim();
    return words.includes(` ${name} `) && !new RegExp(`\\b(not|no|non|never|isn t|without|un)( \\S+){0,2} ${escape(name)}\\b`).test(words);
  }
  const said = plain(value).trim();
  if (!said || !words.includes(` ${said} `)) return false;
  // "10" and "M" are in many texts that say nothing about a size, unlike "XL". A year stands on its own.
  const vague = (said.length <= 2 && !/^x[sl]$/.test(said)) || /^[\d.\s]+$/.test(said);
  if (!vague || (/year/i.test(aspect.name) && /^(1[89]|20)\d\d$/.test(said))) return named({ ...aspect, values: [value] }, text) !== undefined;
  const about = plain(aspect.name).trim().split(' ').filter((w) => w.length > 3);
  return about.some((w) => words.includes(` ${w} ${said} `) || words.includes(` ${w} is ${said} `));
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
