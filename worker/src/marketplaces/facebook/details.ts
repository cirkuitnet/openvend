import type { ListingDetailsInput } from '@openvend/contract';
import { type Json, PageData, imageOf, isObject } from './page-data.js';

const MAX_PHOTOS = 50;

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
    for (const key of ['redacted_description', 'listing_photos', 'attribute_data', 'marketplace_listing_category_name', 'creation_time']) {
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
    return {
      externalId: this.externalId,
      ...text('description', description.text, 100_000),
      ...text('condition', this.attribute('Condition'), 200),
      ...text('brand', this.attribute('Brand'), 200),
      ...text('size', this.attribute('Size'), 100),
      ...text('category', category, 500),
      photoUrls,
      ...(typeof created === 'number' && created > 0 ? { listedAt: new Date(created * 1000).toISOString() } : {}),
    };
  }

  /** As the page words it ("Used - Good"), or else the bare value. */
  private attribute(name: string): unknown {
    const all = Array.isArray(this.seen.attribute_data) ? this.seen.attribute_data.filter(isObject) : [];
    const a = all.find((x) => x.attribute_name === name);
    return a?.label || a?.value;
  }
}
