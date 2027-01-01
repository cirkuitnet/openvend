import type { ListingField } from '@openvend/contract';
import type { Answerer, Answers } from '../../inventory/answering.js';
import { apart } from '../../inventory/answers.js';
import { type Said, says } from '../../inventory/proof.js';
import type { EbayCatalog } from './catalog.js';
import { type EbayFiller, JOB_WAITS_MS } from './fill.js';
import { NO_CONDITION, type PreparedListing } from './listing.js';

/**
 * The AI's answers, and the questions to keep with them: eBay's depend on the category. What eBay can't do
 * without waits for a person, unless the item says the same. A category stands when eBay's first idea is the same.
 */
export async function keepable({ form, details, missing }: PreparedListing, facts: Said, catalog: EbayCatalog): Promise<Answers> {
  const suggested = details.suggested ?? [];
  const needed = form?.aspects.filter((a) => a.required) ?? [];
  const ideas = suggested.includes('category') ? await catalog.suggest(facts.title) : [];
  const check = suggested.filter((name) =>
    name === 'category'
      ? ideas[0]?.id !== details.categoryId
      : needed.some((a) => a.name === name) && !details.aspects?.[name]?.every((v) => says(facts, name, v)),
  );
  const open: ListingField[] = [];
  // All that it needs, also what is settled: once the item says something else, that is open again.
  if (suggested.includes('category')) {
    open.push({ id: 'category', label: 'Category', options: ideas.map((c) => ({ id: c.id, name: [c.path, c.name].filter(Boolean).join(' > ') })), needs: 'a category' });
  }
  if (form && missing.includes(NO_CONDITION)) {
    open.push({ id: 'condition', label: 'Condition', options: form.conditions.map(({ id, name }) => ({ id, name })), needs: NO_CONDITION });
  }
  for (const a of needed) {
    if (!missing.includes(a.name) && !suggested.includes(a.name)) continue;
    open.push({ id: a.name, label: a.name, options: a.freeText ? [] : a.values.map((v) => ({ id: v, name: v })), needs: a.name });
  }
  return { details: apart({ ...details, suggested, check, aiFilled: true }).ai!, open };
}

export function ebayAnswerer(filler: EbayFiller, catalog: EbayCatalog): Answerer {
  return async ({ id: _, chosen, photoIds, known: __, sureElsewhere: ___, ...facts }) => keepable(await filler.fill(facts, chosen, photoIds, JOB_WAITS_MS), facts, catalog);
}
