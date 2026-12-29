import type { ListingDetails } from '@openvend/contract';
import type { FACEBOOK_CATEGORIES } from './listing.js';

/**
 * A listing's page gives its category as a number only. These are from Facebook's own code.
 * Without "Miscellaneous" and "Garage Sale": they say nothing about the item, and an item
 * without a category gets a better guess from its title.
 */
export const FACEBOOK_CATEGORY_NAMES: Readonly<Record<string, (typeof FACEBOOK_CATEGORIES)[number]>> = {
  '1670493229902393': 'Tools',
  '1583634935226685': 'Furniture',
  '1569171756675761': 'Household',
  '800089866739547': 'Garden',
  '678754142233400': 'Appliances',
  '686977074745292': 'Video Games',
  '613858625416355': 'Books, Movies & Music',
  '1567543000236608': 'Bags & Luggage',
  '1266429133383966': "Women's clothing & shoes",
  '931157863635831': "Men's clothing & shoes",
  '214968118845643': 'Jewelry & Accessories',
  '1555452698044988': 'Health & beauty',
  '1550246318620997': 'Pet Supplies',
  '624859874282116': 'Baby & kids',
  '606456512821491': 'Toys & Games',
  '1792291877663080': 'Electronics & computers',
  '1557869527812749': 'Mobile phones',
  '1658310421102081': 'Bicycles',
  '1534799543476160': 'Arts & Crafts',
  '1383948661922113': 'Sports & Outdoors',
  '757715671026531': 'Auto parts',
  '676772489112490': 'Musical Instruments',
  '393860164117441': 'Antiques & Collectibles',
};

/**
 * Facebook names a size after what it is of: "Women's Regular Size", "Men's Size", "Hat Size".
 * Where a listing has several, one for the waist counts last.
 */
export function facebookSize(attributes: Readonly<Record<string, string>> = {}): string | undefined {
  const rank = (name: string) => (/^size$/i.test(name) ? 0 : /\bwaist\b/i.test(name) ? 2 : 1);
  const names = Object.keys(attributes).filter((name) => /\bsize$/i.test(name));
  names.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1));
  return names[0] && attributes[names[0]]?.slice(0, 100);
}

export const facebookDetails = ({ categoryId, attributes }: Pick<ListingDetails, 'categoryId' | 'attributes'>) => ({
  category: categoryId === undefined ? undefined : FACEBOOK_CATEGORY_NAMES[categoryId],
  size: facebookSize(attributes),
});
