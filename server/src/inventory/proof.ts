import type { ItemFacts } from '../marketplaces/registry.js';

/** What an item says about itself. An answer that is in here needs nobody to look at it. */
export type Said = Pick<ItemFacts, 'title' | 'brand' | 'size' | 'category'> & { description?: string | undefined; attributes?: Record<string, string> | undefined };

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

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** "Not Nike" and "faux leather" name what a thing isn't, "Coach style" what it looks like. */
const ISNT = /\b(not|no|non|never|isn t|without|faux|fake|imitation|like|similar to|inspired by|looks? like)( (a|an|the|by|real|genuine))? $/;
const ALIKE = /^ (style|styled|inspired|like|lookalike|look|dupe|type|compatible)\b/;
/** What it goes with, or whom it fits, has a brand and a size of its own. */
const FITS = /\b(for|fits?|fits like|fit like|compatible with|works with|wears?|wearing)( (a|an|the|up to|like))*( \S+)?( size)? $/;
/** Words and numbers that are in many texts and say nothing about a size there, unlike "XL". */
const VAGUE = /^(.|(?!x[sl]$)..|small|medium|large|regular|plus|one size|[\d.\s]+( ?(in|inch|inches|cm|mm|m|ft|oz|lbs?|g|kg|ml|l|us))?)$/;

/** Whether an item's own text gives this answer to a question. */
export function says(item: Said, field: string, value: string): boolean {
  const name = plain(field).trim();
  const said = plain(value).trim();
  const isOne = name === 'brand' || name === 'model' || /\bsize$/.test(name);
  // What was asked before under the same name.
  const stated = [name === 'brand' && item.brand, name === 'size' && item.size, ...Object.entries(item.attributes ?? {}).map(([key, v]) => plain(key).trim() === name && v)];
  if (said && stated.some((v) => v && plain(v).trim() === said)) return true;
  const about = [item.title, item.description, item.category, item.brand, item.size, ...Object.values(item.attributes ?? {})];
  const words = plain(about.filter(Boolean).join(' . '));
  const title = plain(item.title).length;
  if (/^yes$/i.test(value)) {
    // "Vintage: Yes" goes by the word vintage, but not by "not vintage".
    return words.includes(` ${name} `) && !new RegExp(`\\b(not|no|non|never|isn t|without|un)( \\S+){0,2} ${escape(name)}\\b`).test(words);
  }
  if (!said) return false;
  const mentions = [...words.matchAll(new RegExp(`(?<= )${escape(said)}(?= )`, 'g'))].map((m) => ({ before: words.slice(0, m.index), after: words.slice(m.index + said.length), at: m.index }));
  if (!mentions.length || mentions.some(({ before, after }) => ISNT.test(before) || ALIKE.test(after) || (isOne && FITS.test(before)))) return false;
  // A year stands on its own. A description also tells of other brands and sizes than its own.
  if ((!VAGUE.test(said) && (!isOne || mentions.some(({ at }) => at < title))) || (/year/.test(name) && /^(1[89]|20)\d\d$/.test(said))) return true;
  const keys = name.split(' ').filter((w) => w.length > 3);
  return mentions.some(({ before }) => keys.some((w) => before.endsWith(` ${w} `) || before.endsWith(` ${w} is `)));
}

const PEOPLE = {
  Kids: /\b(baby|babies|toddlers?|infants?|newborn|kids?|kid's|children'?s?|girls'?|boys'?)\b/,
  Women: /\b(women|womens|women's|ladies|maternity)\b/,
  Men: /\b(men|mens|men's)\b/,
};
export type People = keyof typeof PEOPLE;

/** Who something is for, when the words say so. Something for girls is for kids, not for women. */
export const whoFor = (text: string): People | undefined => (Object.keys(PEOPLE) as People[]).find((who) => PEOPLE[who].test(text));

/** Groups that say how something came to be, not what it is. Only for what says so itself. */
export const SAID_SO: Record<string, RegExp> = { 'Vintage & collectibles': /\b(vintage|antique|collectibles?)\b/, Handmade: /\b(handmade|hand made|hand crafted|handcrafted)\b/ };

/** A word without what makes it more than one: "skirts" and "skirt" are the same. */
const stem = (word: string) => word.replace(/(es|s)$/, '');

/**
 * Whether a category the AI picked can stand without a person, like "Women > Dresses". It has to be for whom the
 * item says it is. Any other has to share a word with the item, unless another marketplace left no doubt about what
 * it is (`elsewhere`). Where that one was in doubt, so is this.
 */
export function isSureCategory(path: string, item: Said, elsewhere?: boolean): boolean {
  if (elsewhere === false) return false;
  const parts = path.split(/\s*>\s*/);
  const [top, last] = [parts[0]!, parts.at(-1)!];
  if (/\bothers?\b/i.test(last) || /^others?$/i.test(top)) return false;
  const department = Object.entries(item.attributes ?? {}).find(([name]) => /^(department|gender)$/i.test(name))?.[1];
  const text = [item.title, item.category, department].filter(Boolean).join('\n').toLowerCase().replaceAll('’', "'");
  if (SAID_SO[top] && !SAID_SO[top].test(text)) return false;
  const who = (Object.keys(PEOPLE) as People[]).filter((w) => PEOPLE[w].test(text));
  if (top in PEOPLE) {
    const child = /\b(girls|boys)\b/i.exec(last)?.[1]?.toLowerCase().slice(0, -1);
    const children = ['girl', 'boy'].filter((c) => new RegExp(`\\b${c}s?\\b`).test(text));
    return who.length === 1 && who[0] === top && (!child || children.join() === child);
  }
  if (elsewhere) return true;
  const have = new Set(plain(text).trim().split(' ').map(stem));
  return !who.length && plain(last).trim().split(' ').some((w) => w.length > 2 && !['and', 'for'].includes(w) && have.has(stem(w)));
}
