import { ExternalListing } from '@openvend/contract';
import { describe, expect, it } from 'vitest';
import { MatchIndex, type MatchableItem, REVIEW_THRESHOLD, decideMatch, kindsDiffer, normalizeText, scoreCandidate, sizesDiffer, titleSimilarity } from '../src/inventory/matcher.js';

const listing = (o: Partial<ExternalListing> & { title: string }) =>
  ExternalListing.parse({ externalId: 'x1', status: 'active', ...o });

const item = (o: Partial<MatchableItem> & { id: string; title: string }): MatchableItem => ({
  sku: null,
  brand: null,
  size: null,
  price_cents: null,
  ...o,
});

describe('matcher', () => {
  it('normalizes accents, case and punctuation', () => {
    expect(normalizeText('Café  Crème — L.L.Bean & Co!')).toBe('cafe creme l l bean and co');
  });

  it('ignores reseller filler words when comparing titles', () => {
    expect(titleSimilarity('NWT Patagonia Better Sweater Womens Size M', 'Patagonia Better Sweater M')).toBe(1);
    expect(titleSimilarity('Pyrex 404 mixing bowl', 'Le Creuset dutch oven')).toBe(0);
  });

  it('links on an exact SKU, ignoring case and whitespace', () => {
    const d = decideMatch(listing({ title: 'Anything', sku: ' ov-ABC ' }), [
      item({ id: 'a', title: 'Something else', sku: 'OV-abc' }),
    ]);
    expect(d).toEqual({ kind: 'link', itemId: 'a', reason: 'sku' });
  });

  it('sends a look-alike to review, never links it', () => {
    const d = decideMatch(listing({ title: 'Vintage Pyrex 403 Butterprint Mixing Bowl', brand: 'Pyrex' }), [
      item({ id: 'a', title: 'Pyrex Butterprint Mixing Bowl 403', brand: 'Pyrex' }),
      item({ id: 'b', title: 'Corningware casserole dish' }),
    ]);
    expect(d.kind).toBe('review');
    if (d.kind !== 'review') return;
    expect(d.candidates.map((c) => c.itemId)).toEqual(['a']);
    expect(d.candidates[0]!.reasons).toContain('same brand');
  });

  it('leaves out a look-alike of another size', () => {
    const d = decideMatch(listing({ title: 'Levis 501 jeans', size: '32x30' }), [
      item({ id: 'other-size', title: 'Levis 501 jeans blue', size: '28x30' }),
      item({ id: 'same-size', title: 'Levis 501 jeans blue', size: '32X30' }),
    ]);
    expect(d.kind).toBe('review');
    if (d.kind === 'review') expect(d.candidates.map((c) => c.itemId)).toEqual(['same-size']);
  });

  it('takes another size for another item, but asks when in doubt', () => {
    for (const [a, b, differ] of [
      ['Wool shirt M', 'Wool shirt L', true],
      ['Wool shirt Medium', "Women's wool shirt, X-Large", true],
      ['501 jeans 32x30', '501 jeans 34 x 30', true],
      ['Rain jacket XL', 'Rain jacket X-Large', false],
      ['Rain jacket XL', 'Rain jacket Extra Large', false],
      ['Rain jacket XXL', 'Rain jacket XX-Large', false],
      ['Rain jacket XXL', 'Rain jacket Extra Extra Large', false],
      ['Rain jacket 2X', 'Rain jacket 2XL', false],
      ['Rain jacket 2XL', 'Rain jacket XXL', false],
      ['Rain jacket XS', 'Rain jacket Extra Small', false],
      ['Wool shirt M', 'Wool shirt', false],
      ['Wool shirt M', 'Wool shirt 1995', false],
      ['Wool shirt S/M', 'Wool shirt M', false],
      ['L.L. Bean flannel shirt', 'LL Bean flannel shirt Medium', false],
      ['H&M midi dress', 'HM midi dress Small', false],
      ['501 jeans 32x30', '501 jeans W32 L30', false],
      ['Stand mixer KSM150', 'Stand mixer 5 qt', false],
      ['Saucepan 1.5 Qt', 'Saucepan 1 1/2 Quart', false],
      ['US 10', 'EU 44', false],
    ] as const) {
      expect([a, b, sizesDiffer(a, b)]).toEqual([a, b, differ]);
      expect([b, a, sizesDiffer(b, a)]).toEqual([b, a, differ]);
    }
    const sized = (size: string) => decideMatch(listing({ title: 'Wool shirt', size: 'Medium' }), [item({ id: 'i', title: 'Wool shirt', size })]).kind;
    expect(sized('M')).toBe('review');
    expect(sized('L')).toBe('create');
  });

  it('never takes one kind of thing for another', () => {
    for (const [a, b, differ] of [
      ['Nike running shorts blue M', 'Nike running shirt blue M', true],
      ['Vintage floral wallpaper', 'Vintage floral costume', true],
      ['Blue dress shirt', 'Blue shirt', false],
      ['Blue T-shirt', 'Blue tee', false],
      ['Brown pants', 'Brown jeans', false],
      ['Floral tunic', 'Floral dress', false],
      ['Brass desk lamp', 'Brass desk light', false],
    ] as const) {
      expect([a, b, kindsDiffer(a, b)]).toEqual([a, b, differ]);
      expect([b, a, kindsDiffer(b, a)]).toEqual([b, a, differ]);
    }
    expect(decideMatch(listing({ title: 'Nike running shorts blue M' }), [item({ id: 'a', title: 'Nike running shirt blue M' })]).kind).toBe('create');
  });

  it('counts a word less when half the shop has it', () => {
    const shop = Array.from({ length: 60 }, (_, n) => item({ id: `n${n}`, title: `Old Navy girls ribbed thing${n}` }));
    const ask = (title: string) => decideMatch(listing({ title }), shop).kind;
    expect(ask('Old Navy girls ribbed romper')).toBe('create');
    expect(ask('Old Navy ribbed thing7')).toBe('review');
  });

  it('creates when nothing is close', () => {
    expect(decideMatch(listing({ title: 'Brass candlestick pair' }), [item({ id: 'a', title: 'Wool scarf' })]).kind).toBe('create');
  });

  it('caps review candidates at three, best first', () => {
    const items = ['a', 'b', 'c', 'd'].map((id, i) => item({ id, title: `Red wool coat ${'x'.repeat(i)}` }));
    const d = decideMatch(listing({ title: 'Red wool coat' }), items);
    expect(d.kind).toBe('review');
    if (d.kind === 'review') expect(d.candidates).toHaveLength(3);
  });
});

describe('MatchIndex', () => {
  // The same every time.
  let seed = 7;
  const random = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
  const words = ['wool', 'coat', 'red', 'blue', 'lamp', 'brass', 'pyrex', 'bowl', 'nike', 'shirt', 'vintage', 'boots', 'set', '501', 'denim', 'silk', 'xl', 'chair'];
  const pick = (from: (string | null)[]) => from[random(from.length)]!;
  const made = (n: number): MatchableItem[] =>
    Array.from({ length: n }, (_, i) =>
      item({
        id: `i${i}`,
        title: Array.from({ length: 1 + random(6) }, () => pick(words)).join(' '),
        brand: pick([null, 'Nike', 'Pyrex']),
        size: pick([null, 'M', 'L', '32x30']),
        price_cents: random(3) ? 1000 + random(9000) : null,
        sameImport: !random(4),
      }),
    );

  it('finds what comparing with every item finds', () => {
    const items = made(400);
    const index = new MatchIndex(items);
    let reviews = 0;
    for (const like of made(400)) {
      const l = listing({ title: like.title, ...(like.brand ? { brand: like.brand } : {}), ...(like.size ? { size: like.size } : {}) });
      const all = items
        .filter((i) => !i.sameImport || normalizeText(i.title) === normalizeText(l.title))
        .filter((i) => !sizesDiffer(l.size ?? '', i.size ?? '') && !sizesDiffer(l.title, i.title))
        .filter((i) => !kindsDiffer(i.title, l.title))
        .map((i) => scoreCandidate(l, i, index.weigh))
        .filter((c) => c.score >= REVIEW_THRESHOLD)
        .sort((a, b) => b.score - a.score)
        .slice(0, 3);
      expect(decideMatch(l, index)).toEqual(all.length ? { kind: 'review', candidates: all } : { kind: 'create' });
      if (all.length) reviews++;
    }
    expect(reviews).toBeGreaterThan(50);
  });

  it('knows an item as soon as it is added', () => {
    const index = new MatchIndex();
    index.add(item({ id: 'a', title: 'Red wool coat', sku: 'A-1' }));
    expect(decideMatch(listing({ title: 'Red wool coat' }), index).kind).toBe('review');
    expect(decideMatch(listing({ title: 'Other', sku: 'a-1' }), index)).toMatchObject({ kind: 'link', itemId: 'a' });
  });
});
