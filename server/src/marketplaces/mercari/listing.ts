import { type ListingField, sizeAmong } from '@openvend/contract';
import type { ItemFacts, ListingForm } from '../registry.js';
import { MERCARI_CATEGORIES, MERCARI_CATEGORY_PATHS, MERCARI_CONDITIONS, SEPARATOR } from './categories.js';

type Condition = (typeof MERCARI_CONDITIONS)[number];

/**
 * Words for a condition, with Mercari's word for it. Never a better one than was said. The first match counts.
 */
const CONDITION_WORDS: [RegExp, Condition][] = [
  [/for parts|not working|broken|poor|heavily (used|worn)/, 'Poor'],
  [/defect|flaw|damage|imperfect/, 'Good'],
  [/like new|as new|\bnear mint\b|without (tag|box)|\bnwot\b|\bnwob\b|open box|new other|excellent|\beuc\b/, 'Like new'],
  [/^new\b|brand new|new with (tag|box)|\bnwt\b|\bnwb\b|\bnib\b|unworn|unused|never (worn|used)/, 'New'],
  [/\bgood\b|\bv?guc\b/, 'Good'],
  [/fair|acceptable|worn/, 'Fair'],
  [/used|pre-?owned|second ?hand/, 'Good'],
];

const plain = (text: string | null | undefined) =>
  (text ?? '')
    .trim()
    .toLowerCase()
    .replaceAll('’', "'")
    .replace(/\s*&\s*/g, ' and ')
    .replace(/\s+/g, ' ');

/** A word without what makes it more than one: "skirts" and "skirt" are the same. */
const stem = (word: string) => word.replace(/(es|s)$/, '');
const words = (text: string) => plain(text).split(/[^a-z0-9']+/).filter((w) => w.length > 1 && !['and', 'of', 'for', 's'].includes(w)).map(stem);

const isPeople = (word: string) => /^(wom[ae]n|m[ae]n|girl|boy|kid)('|'s)?$/.test(word);

const BY_PLAIN = new Map(MERCARI_CATEGORY_PATHS.map((path) => [plain(path), path]));

/** Groups that say how something came to be, not what it is. */
const SAID_SO: Record<string, RegExp> = { 'Vintage & collectibles': /\b(vintage|antique|collectibles?)\b/, Handmade: /\b(handmade|hand made|hand crafted|handcrafted)\b/ };

/** Who something is for, when the words say so: Mercari sorts clothing that way first. */
function groupFor(text: string): string | undefined {
  if (/\b(baby|babies|toddlers?|infants?|newborn|kids?|kid's|children'?s?|girls'?|boys'?)\b/.test(text)) return 'Kids';
  if (/\b(women|womens|women's|ladies|maternity)\b/.test(text)) return 'Women';
  if (/\b(men|mens|men's)\b/.test(text)) return 'Men';
  return undefined;
}

/**
 * Mercari's category for what an item says it is. Its own words win: a listing copied from Mercari says
 * "Women > Athletic apparel > Athletic Skirts", and the first two parts of that are a category here.
 * Otherwise a category whose every word the last part of the item's category has ("Electronics > Headphones"
 * is headphones, not electronics). Vintage and handmade things only when the item says so. Nothing when
 * that isn't clear: a wrong category is worse than a question. So "Women's clothing & shoes" is neither.
 */
export function mercariCategoryFor(facts: Pick<ItemFacts, 'title' | 'category'>): string | undefined {
  const said = plain(facts.category);
  if (!said) return undefined;
  const parts = said.split(/\s*>\s*/);
  const same = parts.length >= 2 ? BY_PLAIN.get(parts.slice(0, 2).join(SEPARATOR)) : undefined;
  if (same) return same;
  const last = parts.at(-1)!;
  // A whole group, like "Arts & Crafts", isn't the category of that name in another one.
  if (Object.keys(MERCARI_CATEGORIES).some((top) => plain(top) === last)) return undefined;
  const have = new Set(words(last));
  // A name for several kinds of things only says which one it is when all of it is a category.
  const several = /,|\/|\band\b/.test(last);
  const everything = `${said} ${plain(facts.title)}`;
  const group = groupFor(everything);
  const fits = Object.entries(MERCARI_CATEGORIES)
    .filter(([top]) => !SAID_SO[top] || SAID_SO[top].test(everything))
    .flatMap(([top, second]) =>
    second
      .filter((name) => !/^others?$/i.test(name))
      .filter((name) => {
        const need = words(name).filter((w) => !isPeople(w));
        return need.length > 0 && need.every((w) => have.has(w)) && (!(several || need.join() === stem('accessories')) || [...have].every((w) => isPeople(w) || need.includes(w)));
      })
      .map((name) => ({ top, name })),
  );
  const mine = group ? fits.filter((f) => f.top === group) : fits;
  return mine.length === 1 ? `${mine[0]!.top}${SEPARATOR}${mine[0]!.name}` : undefined;
}

function conditionFor(text: string | null | undefined): Condition | undefined {
  // "New (other)" and "New - other" say the same.
  const said = plain(text).replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!said) return undefined;
  return MERCARI_CONDITIONS.find((c) => plain(c) === said) ?? CONDITION_WORDS.find(([re]) => re.test(said))?.[1];
}

/** What is worn has a size, and Mercari doesn't list it without. For categories whose form nobody has seen yet. */
const HAS_SIZES = new Set(
  MERCARI_CATEGORY_PATHS.filter((path) =>
    /^(Women|Men|Kids) > (Girls |Boys )?(Dresses|Tops.*|Sweaters|Sweats.*|Jeans|Pants|Skirts|Shorts|Bottoms|Coats.*|Blazers.*|Suits.*|Athletic apparel|Swimwear|Maternity|Shoes|Sleepwear.*|One-pieces)$/i.test(path),
  ),
);

// Mercari's form goes by its words, so the words are the ids.
const options = (names: readonly string[]) => names.map((name) => ({ id: name, name }));
const SIZE: ListingField = { id: 'Size', label: 'Size', options: [] };
const FIELDS: ListingField[] = [
  { id: 'category', label: 'Category', options: options(MERCARI_CATEGORY_PATHS), needs: 'a category' },
  { id: 'condition', label: 'Condition', options: options(MERCARI_CONDITIONS), needs: 'a condition' },
  { id: 'Brand', label: 'Brand', options: [] },
];

export const mercariForm: ListingForm = (item, chosen, offered) => {
  const same = MERCARI_CATEGORY_PATHS.find((c) => c === chosen.categoryId);
  const category = same ?? mercariCategoryFor(item);
  const condition = MERCARI_CONDITIONS.find((c) => c === chosen.conditionId) ?? conditionFor(item.condition);
  // What a person typed stays, also when they emptied it. Otherwise the item's own.
  const known = new Set<string>();
  const aspects = { ...chosen.aspects };
  for (const [name, own] of [['Brand', item.brand], ['Size', item.size]] as const) {
    // What the item says itself goes before what the AI found when it said nothing.
    if (!own?.trim() || (name in aspects && !chosen.suggested?.includes(name))) continue;
    aspects[name] = [own.trim().slice(0, 200)];
    known.add(name);
  }
  if (!same) known.add('category');
  const still = (names?: string[]) => names?.filter((name) => !known.has(name));
  const sizes = category ? offered?.(category, 'Size') : undefined;
  const sized = sizes ? sizes.length > 0 : !!category && HAS_SIZES.has(category);
  if (sizes?.length && aspects.Size) {
    // One it doesn't have would only fail in its form.
    const size = sizeAmong(sizes, aspects.Size[0] ?? '');
    aspects.Size = size ? [size] : [];
  }
  return {
    fields: sizes && !sized ? FIELDS : [...FIELDS, { ...SIZE, options: options(sizes ?? []), ...(sized ? { needs: 'a size' } : {}) }],
    details: {
      ...chosen,
      ...(chosen.suggested ? { suggested: still(chosen.suggested) } : {}),
      ...(chosen.check ? { check: still(chosen.check) } : {}),
      ...(category ? { categoryId: category, categoryName: category } : {}),
      ...(condition ? { conditionId: condition } : {}),
      ...(Object.keys(aspects).length ? { aspects } : {}),
    },
  };
};
