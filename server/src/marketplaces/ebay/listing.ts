import type { PostingDetails } from '@openvend/contract';
import { z } from 'zod';
import type { Account } from '../../db/schema.js';
import { sha256Hex } from '../../lib/crypto.js';
import type { CategoryForm, EbayAspect, EbayCatalog, EbayCategory } from './catalog.js';
import { escapeXml } from './client.js';
import { noteForItem } from './mapping.js';

/** What a person chooses once for all listings of an account. In `marketplace_account.settings.ebay`. */
export const EbayPostingSettings = z.object({
  shippingPolicyId: z.string().regex(/^\d+$/),
  paymentPolicyId: z.string().regex(/^\d+$/),
  returnPolicyId: z.string().regex(/^\d+$/),
  /** Where items ship from. */
  postalCode: z.string().trim().min(2).max(12),
});
export type EbayPostingSettings = z.infer<typeof EbayPostingSettings>;

export function ebayPostingSettings(account: Pick<Account, 'settings'>): EbayPostingSettings | null {
  return EbayPostingSettings.safeParse(account.settings.ebay).data ?? null;
}

/** eBay refuses to list the same number twice, so an item has the same one at every try. */
export function listingUuid(accountId: string, itemId: string): string {
  return sha256Hex(`openvend:${accountId}:${itemId}`).slice(0, 32).toUpperCase();
}

/** The fields of an item that say something about it. */
export interface ItemFacts {
  title: string;
  brand?: string | null | undefined;
  size?: string | null | undefined;
  condition?: string | null | undefined;
  category?: string | null | undefined;
  /** What the marketplace it was copied from calls its color, material and so on. */
  attributes?: Record<string, string> | undefined;
}

/**
 * Words people and marketplaces use for a condition, with eBay's conditions that may stand for
 * it, best first. Never a better one than was said. The first match counts.
 */
const CONDITIONS: [RegExp, string[]][] = [
  [/for parts|not working|broken/, ['7000']],
  [/like new|as new|\bnear mint\b/, ['2750', '2990', '3000']],
  [/new with (defect|flaw)/, ['1750']],
  [/without (tag|box)|\bnwot\b|\bnwob\b|open box|new other/, ['1500', '2990', '2750', '3000']],
  [/^new\b|brand new|new with (tag|box)|\bnwt\b|\bnwb\b|\bnib\b|unworn|unused/, ['1000']],
  [/excellent|\beuc\b/, ['2990', '4000', '3000']],
  [/very good|\bvguc\b/, ['4000', '3000']],
  [/\bgood\b|\bguc\b/, ['5000', '3000']],
  [/fair|acceptable|worn|poor/, ['3010', '6000', '3000']],
  [/used|pre-?owned|second ?hand/, ['3000', '5000']],
];

function conditionFor(text: string | null | undefined, form: CategoryForm): string | undefined {
  const said = text?.trim().toLowerCase();
  if (!said) return undefined;
  const same = form.conditions.find((c) => c.name.toLowerCase() === said);
  if (same) return same.id;
  const ids = CONDITIONS.find(([re]) => re.test(said))?.[1] ?? [];
  return ids.find((id) => form.conditions.some((c) => c.id === id));
}

/** Lower case, words only, and "Women's" is "women". */
export function plain(text: string): string {
  const words = text
    .toLowerCase()
    .replace(/['’]s\b/g, '')
    .replace(/[^\p{L}\p{N}.]+/gu, ' ')
    .trim()
    .replace(/\b(womens|ladies)\b/g, 'women')
    .replace(/\bmens\b/g, 'men');
  return ` ${words} `;
}

/** The one value of an aspect that a text names. Undefined when it names none, or several. */
export function named(aspect: EbayAspect, text: string): string | undefined {
  const words = plain(text);
  const found = aspect.values.filter((v) => plain(v).trim() && words.includes(plain(v)));
  // "Light Blue" also names "Blue".
  const whole = found.filter((v) => !found.some((o) => o !== v && plain(o).includes(plain(v)) && plain(o) !== plain(v)));
  return whole.length === 1 ? whole[0] : undefined;
}

/** How people write the sizes eBay has as letters. */
const SIZES: [RegExp, string][] = [
  [/^(extra|x)[ -]?small$/, 'XS'],
  [/^small$/, 'S'],
  [/^med(ium)?$/, 'M'],
  [/^large$/, 'L'],
  [/^(extra|x)[ -]?large$/, 'XL'],
  [/^(2|double|xx)[ -]?(x|xl|large|x-?large)$|^xxl$/, '2XL'],
  [/^(3|triple|xxx)[ -]?(x|xl|large|x-?large)$|^xxxl$/, '3XL'],
];

function sizeFor(aspect: EbayAspect, said: string): string | undefined {
  const letters = SIZES.find(([re]) => re.test(said.toLowerCase()))?.[1];
  const size = letters && aspect.values.includes(letters) ? letters : said;
  const same = aspect.values.find((v) => plain(v) === plain(size));
  return same ?? named(aspect, size) ?? (aspect.freeText ? size : undefined);
}

/** What another marketplace says under the same name. */
function fromAttributes(aspect: EbayAspect, attributes: Record<string, string> = {}): string | undefined {
  const [, said] = Object.entries(attributes).find(([name]) => plain(name) === plain(aspect.name)) ?? [];
  if (!said) return undefined;
  return aspect.values.find((v) => plain(v) === plain(said)) ?? named(aspect, said) ?? (aspect.freeText ? said : undefined);
}

/** Fill in what the item's own fields already say. Only facts, nothing made up. */
function aspectsFor(facts: ItemFacts, categoryPath: string, form: CategoryForm, { aspects: chosen, suggested = [] }: PostingDetails): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const a of form.aspects) {
    const mine = chosen?.[a.name];
    // What the item says itself goes before what the AI found when it said nothing.
    if (mine && !(mine.length && suggested.includes(a.name))) {
      // An empty list means someone took the suggestion out.
      if (mine.length) out[a.name] = mine;
      continue;
    }
    let value: string | undefined;
    // Its own brand or size may not be on eBay's list. What it was copied from can't stand in for that.
    const own = a.name === 'Brand' ? facts.brand?.trim() : /\bsize$/i.test(a.name) ? facts.size?.trim() : '';
    if (a.name === 'Brand') {
      const brand = facts.brand?.trim();
      value = brand ? (a.values.find((v) => v.toLowerCase() === brand.toLowerCase()) ?? (a.freeText ? brand : undefined)) : undefined;
    } else if (/\bsize$/i.test(a.name)) {
      if (facts.size?.trim() && (a.required || a.name === 'Size')) value = sizeFor(a, facts.size.trim());
    } else if (a.name === 'Department') {
      value = named(a, facts.title) ?? named(a, categoryPath) ?? named(a, facts.category ?? '');
    } else if (a.required || a.name === 'Color') {
      value = named(a, facts.title);
    }
    if (!own) value ??= fromAttributes(a, facts.attributes);
    if (value && value.length <= a.maxLength) out[a.name] = [value];
    else if (mine) out[a.name] = mine;
  }
  // Ones eBay doesn't list for the category are fine too.
  for (const [name, values] of Object.entries(chosen ?? {})) if (values.length && !(name in out)) out[name] = values;
  return out;
}

/** eBay's form, with what it asked for on top when it turned the item down. */
function insisting(form: CategoryForm, names: string[] = []): CategoryForm {
  if (!names.length) return form;
  const known = form.aspects.map((a) => (names.includes(a.name) ? { ...a, required: true } : a));
  const others = names.filter((name) => !form.aspects.some((a) => a.name === name));
  return { ...form, aspects: [...known, ...others.map((name) => ({ name, required: true, multiple: false, freeText: true, maxLength: 65, values: [] }))] };
}

export const NO_CONDITION = 'a condition';

export interface PreparedListing {
  details: PostingDetails;
  /** Null: eBay has no idea what this is. */
  form: CategoryForm | null;
  /** What eBay won't do without, in words. */
  missing: string[];
}

/** What a person filled in, completed with what the item and eBay's own suggestions say. */
export async function prepareListing(catalog: EbayCatalog, facts: ItemFacts, chosen: PostingDetails): Promise<PreparedListing> {
  let category: Partial<EbayCategory> = { id: chosen.categoryId, name: chosen.categoryName };
  let path = chosen.categoryName ?? '';
  if (!category.id) {
    const [best] = await catalog.suggest(facts.title);
    if (!best) return { details: chosen, form: null, missing: ['a category'] };
    path = [best.path, best.name].filter(Boolean).join(' > ');
    category = { id: best.id, name: path };
  }
  const form = insisting(await catalog.form(category.id!), chosen.alsoRequired);
  const known = form.conditions.some((c) => c.id === chosen.conditionId);
  const conditionId = known ? chosen.conditionId : conditionFor(facts.condition, form);
  const aspects = aspectsFor(facts, path, form, chosen);
  // Marks for answers that are still the AI's.
  const open = (name: string) => !(name in (chosen.aspects ?? {})) || chosen.aspects?.[name] === aspects[name];
  const suggested = chosen.suggested?.filter(open);
  const check = chosen.check?.filter((name) => suggested?.includes(name) && (name === 'category' ? chosen.categoryId : aspects[name]));
  return {
    details: {
      categoryId: category.id,
      ...(category.name ? { categoryName: category.name } : {}),
      ...(conditionId ? { conditionId } : {}),
      aspects,
      ...(chosen.weightOz ? { weightOz: chosen.weightOz } : {}),
      ...(suggested?.length ? { suggested } : {}),
      ...(check?.length ? { check } : {}),
      ...(chosen.aiFilled ? { aiFilled: true } : {}),
      ...(chosen.alsoRequired?.length ? { alsoRequired: chosen.alsoRequired } : {}),
    },
    form,
    missing: [
      ...(form.conditionRequired && !conditionId ? [NO_CONDITION] : []),
      ...form.aspects.filter((a) => a.required && !aspects[a.name]).map((a) => a.name),
    ],
  };
}

/** "a", "a and b", "a, b and c" */
export function inWords(list: string[]): string {
  return list.length < 2 ? (list[0] ?? '') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;
}

/** Items have plain text; eBay shows HTML. */
function descriptionHtml(text: string): string {
  return text
    .trim()
    .split(/\n{2,}/)
    .map((p) => `<p>${escapeXml(p).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

const tag = (name: string, value: string | number | undefined) => (value === undefined || value === '' ? '' : `<${name}>${escapeXml(String(value))}</${name}>`);

/** The `<Item>` for AddFixedPriceItem: Buy It Now, up until it sells or someone ends it. */
export function itemXml(o: {
  uuid: string;
  itemId: string;
  title: string;
  description: string;
  sku?: string | undefined;
  priceCents: number;
  currency: string;
  country: string;
  quantity: number;
  photoUrls: string[];
  details: PostingDetails;
  settings: EbayPostingSettings;
}): string {
  const d = o.details;
  const specifics = Object.entries(d.aspects ?? {})
    .filter(([, values]) => values.length)
    .map(([name, values]) => `<NameValueList>${tag('Name', name)}${values.map((v) => tag('Value', v)).join('')}</NameValueList>`)
    .join('');
  const weight = d.weightOz
    ? '<ShippingPackageDetails><MeasurementUnit>English</MeasurementUnit>' +
      `<WeightMajor measurementSystem="English" unit="lbs">${Math.floor(d.weightOz / 16)}</WeightMajor>` +
      `<WeightMinor measurementSystem="English" unit="oz">${d.weightOz % 16}</WeightMinor></ShippingPackageDetails>`
    : '';
  return (
    '<Item>' +
    tag('UUID', o.uuid) +
    tag('ApplicationData', noteForItem(o.itemId)) +
    tag('Title', o.title) +
    // Buyers see an empty page without one, and eBay doesn't accept that.
    tag('Description', descriptionHtml(o.description.trim() || o.title)) +
    tag('SKU', o.sku) +
    `<PrimaryCategory>${tag('CategoryID', d.categoryId)}</PrimaryCategory>` +
    `<StartPrice currencyID="${escapeXml(o.currency)}">${(o.priceCents / 100).toFixed(2)}</StartPrice>` +
    tag('Quantity', o.quantity) +
    tag('ConditionID', d.conditionId) +
    tag('Country', o.country) +
    tag('Currency', o.currency) +
    tag('PostalCode', o.settings.postalCode) +
    '<ListingType>FixedPriceItem</ListingType><ListingDuration>GTC</ListingDuration>' +
    `<PictureDetails>${o.photoUrls.map((u) => tag('PictureURL', u)).join('')}</PictureDetails>` +
    (specifics ? `<ItemSpecifics>${specifics}</ItemSpecifics>` : '') +
    weight +
    '<SellerProfiles>' +
    `<SellerShippingProfile>${tag('ShippingProfileID', o.settings.shippingPolicyId)}</SellerShippingProfile>` +
    `<SellerReturnProfile>${tag('ReturnProfileID', o.settings.returnPolicyId)}</SellerReturnProfile>` +
    `<SellerPaymentProfile>${tag('PaymentProfileID', o.settings.paymentPolicyId)}</SellerPaymentProfile>` +
    '</SellerProfiles></Item>'
  );
}
