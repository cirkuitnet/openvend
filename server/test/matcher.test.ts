import { ExternalListing } from '@openvend/contract';
import { describe, expect, it } from 'vitest';
import { type MatchableItem, decideMatch, normalizeText, titleSimilarity } from '../src/inventory/matcher.js';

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

  it('ranks a same-size look-alike above a different-size one', () => {
    const d = decideMatch(listing({ title: 'Levis 501 jeans', size: '32x30' }), [
      item({ id: 'other-size', title: 'Levis 501 jeans blue', size: '28x30' }),
      item({ id: 'same-size', title: 'Levis 501 jeans blue', size: '32X30' }),
    ]);
    expect(d.kind).toBe('review');
    if (d.kind === 'review') expect(d.candidates.map((c) => c.itemId)).toEqual(['same-size', 'other-size']);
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
