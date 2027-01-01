import type { ListingField } from '@openvend/contract';
import type { Answerer, Answers } from '../../inventory/answering.js';
import { apart } from '../../inventory/answers.js';
import type { EbayCatalog } from './catalog.js';
import { type EbayFiller, JOB_WAITS_MS } from './fill.js';
import { NO_CONDITION, type PreparedListing } from './listing.js';

/**
 * The AI's answers, and the questions to keep with them: eBay's depend on the category. What eBay can't do
 * without waits until a person has seen it.
 */
export async function keepable({ form, details, missing }: PreparedListing, title: string, catalog: EbayCatalog): Promise<Answers> {
  const suggested = details.suggested ?? [];
  const needed = form?.aspects.filter((a) => a.required) ?? [];
  const check = suggested.filter((name) => name === 'category' || needed.some((a) => a.name === name));
  const open: ListingField[] = [];
  if (check.includes('category')) {
    const found = await catalog.suggest(title);
    open.push({ id: 'category', label: 'Category', options: found.map((c) => ({ id: c.id, name: [c.path, c.name].filter(Boolean).join(' > ') })), needs: 'a category' });
  }
  if (form && missing.includes(NO_CONDITION)) {
    open.push({ id: 'condition', label: 'Condition', options: form.conditions.map(({ id, name }) => ({ id, name })), needs: NO_CONDITION });
  }
  for (const a of needed) {
    if (!missing.includes(a.name) && !check.includes(a.name)) continue;
    open.push({ id: a.name, label: a.name, options: a.freeText ? [] : a.values.map((v) => ({ id: v, name: v })), needs: a.name });
  }
  return { details: apart({ ...details, suggested, check, aiFilled: true }).ai!, open };
}

export function ebayAnswerer(filler: EbayFiller, catalog: EbayCatalog): Answerer {
  return async ({ id: _, chosen, photoIds, known: __, ...facts }) => keepable(await filler.fill(facts, chosen, photoIds, JOB_WAITS_MS), facts.title, catalog);
}
