import type { MarketplaceDescriptor } from '@openvend/contract';

/**
 * Facebook Marketplace runs in the browser worker (worker/src/marketplaces/facebook). Putting
 * listings up (inventory/posting.ts) is off until someone switches it on for an account. Marking
 * them sold when the item sells elsewhere (inventory/take-down.ts) is on until switched off.
 */
export const facebookDescriptor = {
  id: 'facebook',
  name: 'Facebook',
  displayName: 'Facebook Marketplace',
  executor: 'worker',
  jobTypes: ['import_listings', 'check_sales', 'delist', 'post_listing', 'read_details', 'renew_listings'],
  // Reads only the top of the list, and not in the quiet hours.
  salesPollMinutes: 60,
  importPollMinutes: 1440,
  auth: 'browser_session',
  // Its form drops the point from "12.50" and asks for $1,250.
  price: { wholeUnits: true, minCents: 100 },
  listingsUrl: 'https://www.facebook.com/marketplace/you/selling',
  // Seven days is what its pages say. How often is up to Facebook: guides say five times.
  // Its window shows 20, the newest first, and there is no other place to renew one. Seen on a real account.
  renew: { afterDays: 7, perDay: 50, perVisit: 10, offers: 20 },
  asks: 'Category and condition. If you skip this, OpenVend fills them in from the item.',
  text: {
    // Seen in use. Facebook doesn't document a limit.
    titleMax: 99,
    advice:
      'Buyers are local people who browse and skim. Title: what a neighbour would call the item, with brand and size, in plain ' +
      'words rather than a string of search terms. Description: friendly and short. Only about the first 200 characters show ' +
      'before "See more", so start with what it is, its size and its condition.',
  },
  // All it can do is mark a listing sold.
  takeDown: 'sold_only',
  pacing: {
    listingsPerDay: 0,
    salesCheckListings: 300,
    detailsPerDay: 300,
    detailsPerVisit: 10,
    photoSeconds: 15,
    delistsPerDay: 20,
    delistMinutes: 10,
    urgentTakeDowns: true,
    quietHours: { from: 23, to: 7 },
  },
} as const satisfies MarketplaceDescriptor;
