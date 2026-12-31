import type { MarketplaceDescriptor } from '@openvend/contract';

/**
 * Mercari runs in the browser worker (worker/src/marketplaces/mercari). It reads what is for sale and
 * the orders, opens each listing once for what only its own page says, and takes a listing down with
 * "Deactivate". Every sale there is a paid order, so a listing
 * that sold elsewhere has to come down at once, at night too.
 */
export const mercariDescriptor = {
  id: 'mercari',
  name: 'Mercari',
  displayName: 'Mercari',
  executor: 'worker',
  jobTypes: ['import_listings', 'check_sales', 'delist', 'read_details', 'post_listing'],
  // Two short pages, most of the time.
  salesPollMinutes: 60,
  importPollMinutes: 1440,
  auth: 'browser_session',
  listingsUrl: 'https://www.mercari.com/mypage/listings/active/',
  // Listings don't expire there, and putting one up again to move it up is against its rules.
  renew: null,
  // Its form says "(min $1/max $2000)".
  price: { wholeUnits: true, minCents: 100, maxCents: 200_000 },
  asks: 'Category, condition, brand and size. OpenVend fills in what the item already says.',
  text: {
    titleMax: 80,
    descriptionMax: 1000,
    advice:
      'Buyers search and filter, and items are shipped. Title: brand, what it is, size and color, in the words people search for. ' +
      'Description: at least five words, short and factual: condition and any flaws, measurements, what is included. No contact details and no links.',
  },
  // "Deactivate" hides a listing without calling it sold, and "Activate" brings it back.
  takeDown: 'any',
  pacing: {
    // Its lists come in pages of 20 with a count, so the whole of one is a few minutes.
    listingsPerDay: 0,
    salesCheckListings: 100,
    detailsPerDay: 50,
    detailsPerVisit: 10,
    photoSeconds: 15,
    delistsPerDay: 20,
    delistMinutes: 2,
    urgentTakeDowns: true,
    salesChecksAtNight: true,
    quietHours: { from: 23, to: 7 },
  },
} as const satisfies MarketplaceDescriptor;
