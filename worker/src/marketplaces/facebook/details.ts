import type { ListingDetailsInput } from '@openvend/contract';
import { type Json, PageData, imageOf, isObject } from './page-data.js';

const MAX_PHOTOS = 50;
const MAX_ATTRIBUTES = 50;

const KEYS = [
  'redacted_description',
  'listing_photos',
  'attribute_data',
  // The name seems to be there only for visitors who aren't signed in.
  'marketplace_listing_category_name',
  'marketplace_listing_category_id',
  'creation_time',
];

/**
 * Collects one listing's details from its own page. The page also shows other people's listings,
 * so only objects with this listing's id count. It arrives in pieces, which are put together.
 */
export class DetailsCollector extends PageData {
  private readonly seen: Json = {};

  constructor(private readonly externalId: string) {
    super();
  }

  protected add(o: Json): void {
    if (o.id !== this.externalId) return;
    for (const key of KEYS) {
      const v = o[key];
      if (v !== undefined && v !== null && !(Array.isArray(v) && !v.length)) this.seen[key] = v;
    }
  }

  /** Null while the page hasn't told enough: the photos, and a description, are always there. */
  get details(): ListingDetailsInput | null {
    const { redacted_description: description, listing_photos: photos, marketplace_listing_category_name: category, creation_time: created } = this.seen;
    if (!isObject(description) || typeof description.text !== 'string' || !Array.isArray(photos)) return null;
    const photoUrls = [...new Set(photos.flatMap((p) => imageOf(p) ?? []))].slice(0, MAX_PHOTOS);
    if (!photoUrls.length) return null;
    const text = (key: string, value: unknown, max: number) =>
      typeof value === 'string' && value.trim() ? { [key]: value.trim().slice(0, max) } : {};
    const attributes = this.attributes;
    return {
      externalId: this.externalId,
      ...text('description', description.text, 100_000),
      ...text('condition', attributes.Condition, 200),
      ...text('brand', attributes.Brand, 200),
      ...text('size', attributes.Size, 100),
      ...text('category', category, 500),
      ...text('categoryId', this.seen.marketplace_listing_category_id, 100),
      ...(Object.keys(attributes).length ? { attributes } : {}),
      photoUrls,
      ...(typeof created === 'number' && created > 0 ? { listedAt: new Date(created * 1000).toISOString() } : {}),
    };
  }

  /** By name, as the page words them ("Used - Good"), or else the bare value. */
  private get attributes(): Record<string, string> {
    const all = Array.isArray(this.seen.attribute_data) ? this.seen.attribute_data.filter(isObject) : [];
    const out = new Map<string, string>();
    for (const { attribute_name: name, label, value } of all) {
      const says = [label, value].find((v) => typeof v === 'string' && v.trim());
      if (typeof name !== 'string' || !name.trim() || typeof says !== 'string' || out.size >= MAX_ATTRIBUTES) continue;
      const key = name.trim().slice(0, 100);
      if (!out.has(key)) out.set(key, says.trim().slice(0, 200));
    }
    return Object.fromEntries(out);
  }
}
