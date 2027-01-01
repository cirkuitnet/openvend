import type { FieldOffer } from '@openvend/contract';
import { type Database, json } from '../db/index.js';
import type { MarketplaceRegistry } from './registry.js';

/**
 * Lists that a marketplace shows only in its open form, like the sizes of a category. A worker sends along
 * what it saw, so that the next item is checked before it takes a visit.
 */
export async function loadOffers(db: Database, registry: MarketplaceRegistry): Promise<void> {
  const rows = await db.selectFrom('field_offer').selectAll().execute();
  for (const r of rows) registry.learn(r.marketplace, { categoryId: r.category_id, field: r.field, options: r.options }, r.updated_at);
}

export async function keepOffer(db: Database, registry: MarketplaceRegistry, marketplace: string, offer: FieldOffer): Promise<void> {
  const row = { options: json(offer.options), updated_at: new Date() };
  await db
    .insertInto('field_offer')
    .values({ marketplace, category_id: offer.categoryId, field: offer.field, ...row })
    .onConflict((oc) => oc.columns(['marketplace', 'category_id', 'field']).doUpdateSet(row))
    .execute();
  registry.learn(marketplace, offer);
}
