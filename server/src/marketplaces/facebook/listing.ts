import type { ListingField } from '@openvend/contract';
import type { ItemFacts, ListingForm } from '../registry.js';

/** What Facebook's form for an item offers, as worded there. */
export const FACEBOOK_CATEGORIES = [
  'Tools',
  'Furniture',
  'Household',
  'Garden',
  'Appliances',
  'Video Games',
  'Books, Movies & Music',
  'Bags & Luggage',
  "Women's clothing & shoes",
  "Men's clothing & shoes",
  'Jewelry & Accessories',
  'Health & beauty',
  'Pet Supplies',
  'Baby & kids',
  'Toys & Games',
  'Electronics & computers',
  'Mobile phones',
  'Bicycles',
  'Arts & Crafts',
  'Sports & Outdoors',
  'Auto parts',
  'Musical Instruments',
  'Antiques & Collectibles',
  'Garage Sale',
  'Miscellaneous',
] as const;
type Category = (typeof FACEBOOK_CATEGORIES)[number];

export const FACEBOOK_CONDITIONS = ['New', 'Used - Like New', 'Used - Good', 'Used - Fair'] as const;
type Condition = (typeof FACEBOOK_CONDITIONS)[number];

/** Words that settle the category. The first match counts, so the narrow ones come first. */
const CATEGORY_WORDS: [RegExp, Category][] = [
  [/\b(baby|babies|toddlers?|infants?|newborn|kids?|kid'?s|children'?s?|girls'?|boys'?|strollers?|cribs?|maternity)\b/, 'Baby & kids'],
  [/\b(pets?|dogs?|cats?|aquariums?|litter box)\b/, 'Pet Supplies'],
  [/\b(video games?|nintendo|playstation|ps[2-5]|xbox|game ?boy|sega)\b/, 'Video Games'],
  [/\b(iphones?|cell ?phones?|mobile phones?|smartphones?)\b/, 'Mobile phones'],
  [/\b(antiques?|collectibles?|memorabilia|coins?|stamps?)\b/, 'Antiques & Collectibles'],
  [/\b(jewelry|necklaces?|earrings?|bracelets?|brooch(es)?|watch(es)?)\b/, 'Jewelry & Accessories'],
  [/\b(handbags?|purses?|backpacks?|luggage|suitcases?|totes?|wallets?)\b/, 'Bags & Luggage'],
  [/\b(guitars?|pianos?|violins?|drums?|ukuleles?|musical instruments?)\b/, 'Musical Instruments'],
  [/\b(books?|dvds?|cds?|vinyl|records|blu-?rays?|novels?|movies)\b/, 'Books, Movies & Music'],
  [/\b(toys?|puzzles?|board games?|lego|dolls?|plush)\b/, 'Toys & Games'],
  [/\b(bicycles?|bikes?)\b/, 'Bicycles'],
  [/\b(auto parts?|car parts?|automotive|motors)\b/, 'Auto parts'],
  [/\b(washers?|dryers?|refrigerators?|fridges?|freezers?|microwaves?|dishwashers?|appliances?|air fryers?|blenders?)\b/, 'Appliances'],
  [/\b(laptops?|computers?|electronics|cameras?|headphones?|speakers?|tvs?|televisions?|tablets?|monitors?|printers?)\b/, 'Electronics & computers'],
  [/\b(sofas?|couch(es)?|desks?|tables?|chairs?|dressers?|bookcases?|furniture|nightstands?|cabinets?)\b/, 'Furniture'],
  [/\b(plants?|saplings?|seeds?|garden(ing)?|patio|lawn ?mowers?)\b/, 'Garden'],
  [/\b(drills?|saws?|wrench(es)?|hammers?|tools?)\b/, 'Tools'],
  [/\b(makeup|perfumes?|skin ?care|cosmetics?|beauty)\b/, 'Health & beauty'],
  [/\b(yarn|fabric|sewing|crafts?)\b/, 'Arts & Crafts'],
  [/\b(sporting goods|sports|golf|fishing|camping|tents?|kayaks?|skis?|treadmills?|dumbbells?)\b/, 'Sports & Outdoors'],
  [/\b(kitchen|cookware|dinnerware|glassware|mugs?|plates?|bowls?|vases?|lamps?|rugs?|curtains?|bedding|blankets?|home decor|household|home)\b/, 'Household'],
];
const CLOTHING =
  /\b(clothing|clothes|coats?|jackets?|jeans|pants|trousers|shirts?|t-?shirts?|blouses?|sweaters?|hoodies?|skirts?|shoes|boots|sneakers|heels|sandals|shorts|suits?|blazers?|cardigans?|tops)\b/;
const FOR_WOMEN = /\b(women|womens|women's|ladies|dress(es)?|skirts?|blouses?|bras?|heels|leggings)\b/;
const FOR_MEN = /\b(men|mens|men's)\b/;

/**
 * Words for a condition, with Facebook's word for it. Never a better one than was said. The first match counts.
 * "Fair" is the worst Facebook has, so something broken has to be put into words by a person.
 */
const CONDITION_WORDS: [RegExp, Condition | null][] = [
  [/for parts|not working|broken|new with (defect|flaw)/, null],
  [/like new|as new|\bnear mint\b|without (tag|box)|\bnwot\b|\bnwob\b|open box|new other|excellent|\beuc\b/, 'Used - Like New'],
  [/^new\b|brand new|new with (tag|box)|\bnwt\b|\bnwb\b|\bnib\b|unworn|unused/, 'New'],
  [/\bgood\b|\bv?guc\b/, 'Used - Good'],
  [/fair|acceptable|worn|poor/, 'Used - Fair'],
  [/used|pre-?owned|second ?hand/, 'Used - Good'],
];

const plain = (text: string | null | undefined) => (text ?? '').trim().toLowerCase().replaceAll('’', "'");

function categoryFor(facts: Pick<ItemFacts, 'title' | 'category'>): Category {
  // What the item says it is counts more than words in its title.
  for (const text of [plain(facts.category), plain(facts.title)]) {
    if (!text) continue;
    const same = FACEBOOK_CATEGORIES.find((c) => plain(c) === text);
    if (same) return same;
    const words = CATEGORY_WORDS.find(([re]) => re.test(text))?.[1];
    // A coffee table book is a book, but a toddler's coat is not a women's coat.
    if (words === 'Baby & kids') return words;
    const whole = `${text} ${plain(facts.title)}`;
    if (CLOTHING.test(text) || /\bdress(es)?\b/.test(text)) {
      if (FOR_WOMEN.test(whole)) return "Women's clothing & shoes";
      if (FOR_MEN.test(whole)) return "Men's clothing & shoes";
    }
    if (words) return words;
  }
  return 'Miscellaneous';
}

function conditionFor(text: string | null | undefined): Condition | undefined {
  const said = plain(text);
  if (!said) return undefined;
  return FACEBOOK_CONDITIONS.find((c) => plain(c) === said) ?? CONDITION_WORDS.find(([re]) => re.test(said))?.[1] ?? undefined;
}

// Facebook has no ids of its own here, so its words are the ids.
const options = (names: readonly string[]) => names.map((name) => ({ id: name, name }));
const FIELDS: ListingField[] = [
  { id: 'category', label: 'Category', options: options(FACEBOOK_CATEGORIES) },
  { id: 'condition', label: 'Condition', options: options(FACEBOOK_CONDITIONS), needs: 'a condition' },
];

export const facebookForm: ListingForm = (item, chosen) => {
  const category = FACEBOOK_CATEGORIES.find((c) => c === chosen.categoryId) ?? categoryFor(item);
  const condition = FACEBOOK_CONDITIONS.find((c) => c === chosen.conditionId) ?? conditionFor(item.condition);
  return {
    fields: FIELDS,
    details: { categoryId: category, categoryName: category, ...(condition ? { conditionId: condition } : {}) },
  };
};
