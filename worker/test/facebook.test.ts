import { describe, expect, it } from 'vitest';
import { ListingCollector, parseDollars } from '../src/marketplaces/facebook/listings.js';
import { isInterrupted } from '../src/marketplaces/facebook/session.js';

describe('Facebook page data', () => {
  it('merges the pieces of a listing and reads paged GraphQL responses', () => {
    const c = new ListingCollector();
    c.addJson(JSON.stringify({ a: [{ id: '1', marketplace_listing_title: 'Lamp', is_sold: false }] }));
    c.addJson(JSON.stringify({ id: '1', is_pending: true, listing_price: { formatted_amount: '$5' } }));
    c.addGraphql(`for (;;);{"id":"2","marketplace_listing_title":"Boots","is_sold":true}\nnot json\n{"id":"3","marketplace_listing_title":"Hat","is_live":false}`);
    c.addJson(JSON.stringify({ id: '4', is_sold: false }));
    expect(c.listings).toMatchObject([
      { externalId: '1', title: 'Lamp', status: 'active', price: { amountCents: 500 } },
      { externalId: '2', status: 'sold' },
      { externalId: '3', status: 'unknown' },
    ]);
  });

  it('reads prices only when sure of them', () => {
    expect(parseDollars('Free')?.amountCents).toBe(0);
    expect(parseDollars('$1,234.50')?.amountCents).toBe(123_450);
    expect(parseDollars('CA$20')).toBeUndefined();
  });

  it.each([
    ['/', false],
    ['/marketplace/you/selling', false],
    ['/loginhelp', false],
    ['/login/save-device/', true],
    ['/login.php?next=x', true],
    ['/checkpoint/1501092823525282/', true],
    ['/two_step_verification/two_factor/', true],
    ['/auth_platform/codesubmit/', true],
  ])('%s still needs the person: %s', (path, expected) => {
    expect(isInterrupted(`https://www.facebook.com${path}`)).toBe(expected);
  });
});
