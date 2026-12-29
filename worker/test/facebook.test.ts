import { describe, expect, it } from 'vitest';
import { DashboardCollector } from '../src/marketplaces/facebook/dashboard.js';
import { ListingCollector, parseDollars } from '../src/marketplaces/facebook/listings.js';
import { isInterrupted, warningIn } from '../src/marketplaces/facebook/session.js';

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

  it('notes which pictures the list has, without their addresses', () => {
    const c = new ListingCollector();
    const at = (size: string) => ({ image: { uri: `https://photos.example/a.jpg?stp=dst-jpg_s${size}&oh=secret` } });
    c.addJson(JSON.stringify([1, 2].map((id) => ({ id: `${id}`, marketplace_listing_title: 'Lamp', is_sold: false, primary_listing_photo: at('261x260'), listing_photos: [{ full: { uri: 'https://x.example/b', width: 960, height: 720 } }] }))));
    expect([...c.pictures]).toEqual([['primary_listing_photo.image 261x260', 2], ['listing_photos.0.full 960x720', 2]]);
  });

  it('tells which listings are pending: by what they say, or else by the filter', () => {
    const c = new ListingCollector();
    c.startList(false);
    c.addJson('[{"id":"1","marketplace_listing_title":"Lamp","is_sold":false},{"id":"2","marketplace_listing_title":"Hat","is_sold":false,"is_pending":true}]');
    c.startList(true);
    c.addJson('[{"id":"1","marketplace_listing_title":"Lamp"},{"id":"3","marketplace_listing_title":"Boots","is_sold":false}]');
    const now = () => c.listings.map((l) => l.pending);
    expect(now()).toEqual([false, true, true]);
    c.addJson('[{"id":"2","is_sold":false,"is_pending":false},{"id":"3","is_sold":true}]');
    expect(now()).toEqual([false, false, undefined]);
    const all = new ListingCollector();
    all.addJson('{"id":"1","marketplace_listing_title":"Lamp","is_sold":false}');
    expect(all.listings[0]).not.toHaveProperty('pending');
  });

  it('never passes a sold listing for one that is up, whatever order the pieces come in', () => {
    const c = new ListingCollector();
    c.addJson('{"id":"1","marketplace_listing_title":"Lamp","is_live":true}');
    // It didn't say yet whether it is sold.
    expect(c.take()).toEqual([]);
    expect(c.unclear).toBe(true);
    c.addJson('{"id":"1","is_sold":true}');
    c.addJson('{"id":"1","marketplace_listing_title":"Lamp","is_live":true}');
    expect(c.take()).toMatchObject([{ externalId: '1', status: 'sold' }]);
    expect(c.unclear).toBe(false);
    // Put up again.
    c.addJson('{"id":"1","is_sold":false}');
    expect(c.take()).toMatchObject([{ status: 'active' }]);
  });

  it('does not take one for active that turns out not to be live', () => {
    for (const pieces of [['"is_sold":false', '"is_live":false'], ['"is_live":false', '"is_sold":false']]) {
      const c = new ListingCollector();
      for (const piece of pieces) c.addJson(`{"id":"1","marketplace_listing_title":"Lamp",${piece}}`);
      expect(c.listings).toMatchObject([{ status: 'unknown' }]);
    }
  });

  it('reads when a listing can be renewed', () => {
    const c = new ListingCollector();
    const bump = (days: unknown, count: number, max: number) => ({ bump_count: count, days_until_next_bump: days, max_bump_count: max });
    c.addJson(JSON.stringify([bump(3, 1, 5), bump(0, 5, 5), bump(0, 1, 0), bump(null, 0, 5)].map((marketplace_bump_info, i) => ({ id: `${i}`, marketplace_listing_title: 'x', marketplace_bump_info }))));
    // Later pieces that leave it out don't take it back.
    c.addJson('{"id":"0","marketplace_listing_title":"x","is_sold":false}');
    expect(c.listings.map((l) => l.renewal)).toEqual([{ inDays: 3, left: 4 }, { inDays: 0, left: 0 }, { inDays: 0 }, undefined]);
  });

  it('knows whether there are more, going by the longest list', () => {
    const c = new ListingCollector();
    const node = (id: number) => ({ node: { first_listing: { id: `${id}`, marketplace_listing_title: 'x', is_sold: false } } });
    const list = (from: number, n: number, page_info?: object) => ({ edges: Array.from({ length: n }, (_, i) => node(from + i)), page_info });
    c.addJson(JSON.stringify({ friends: { edges: [{ node: { id: '1' } }], page_info: { has_next_page: true } } }));
    expect(c.more).toBe(null);
    c.addJson(JSON.stringify({ viewer: { sets: list(1, 10), hints: list(1, 3, { has_next_page: false }) } }));
    expect(c.more).toBe(null);
    c.addGraphql(JSON.stringify({ label: 'x$defer$page_info', path: ['viewer', 'sets'], data: { page_info: { has_next_page: true } } }));
    expect(c.more).toBe(true);
    c.addJson(JSON.stringify({ viewer: { sets: { edges: [], page_info: { has_next_page: false } } } }));
    expect(c.more).toBe(false);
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

it('tells a warning from a title that uses the same words', () => {
  const titles = ['Poster \u201cSuspicious Activity\u201d  movie, a very long title', 'Unusual activity'];
  expect(warningIn('Home\nPoster \u201cSuspicious Activity\u201d mov\u2026\nUnusual Activity\n$5', '', titles)).toBeUndefined();
  expect(warningIn('Poster \u201cSuspicious Activity\u201d\nWe noticed suspicious activity.', '', titles)).toBe('suspicious activity');
  expect(warningIn('We noticed unusual activity', '', titles)).toBe('unusual activity');
  expect(warningIn('You can\u2019t use this feature right now')).toBe("you can't use this feature");
});

it("knows where Facebook's count of listings stops", () => {
  const of = (n: number) => {
    const d = new DashboardCollector();
    d.addJson(JSON.stringify({ data: { viewer: { activeAndPending: { count_up_to: n }, drafts: { count_up_to: 3 } } } }));
    return [d.active, d.exact];
  };
  expect(of(0)).toEqual([0, 0]);
  expect(of(19)).toEqual([19, 19]);
  expect(of(20)).toEqual([20, null]);
  // Seen with 1,099 listings.
  expect(of(21)).toEqual([21, null]);
  expect(new DashboardCollector().active).toBeNull();
});
