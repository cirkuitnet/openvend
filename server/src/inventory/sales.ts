import { sql } from 'kysely';
import type { Database } from '../db/index.js';
import type { SaleEvent } from '../db/schema.js';
import { coversOf } from './photos.js';
import { NotFoundError } from './service.js';

/** Where else something was up when it sold, and whether it still is. */
export interface Elsewhere {
  marketplace: string;
  state: 'down' | 'coming_down' | 'up';
}

export interface ToHandOver {
  sale: SaleEvent;
  itemId: string | null;
  title: string;
  coverPhotoUrl: string | null;
  priceCents: number | null;
  currency: string | null;
  elsewhere: Elsewhere[];
}

/** Sales whose buyer is still waiting, until someone says the item was sent or handed over. */
export class Sales {
  constructor(private readonly db: Database) {}

  private waiting() {
    return this.db.selectFrom('sale_event').where('handed_over_at', 'is', null).where('cancelled', '=', false);
  }

  async count(): Promise<number> {
    const { n } = await this.waiting().select(sql<number>`count(*)::int`.as('n')).executeTakeFirstOrThrow();
    return n;
  }

  /** The newest first. */
  async list(page: { limit: number; offset: number }): Promise<ToHandOver[]> {
    const sales = await this.waiting().selectAll().orderBy('sold_at', 'desc').orderBy('id').limit(page.limit).offset(page.offset).execute();
    return this.describe(sales);
  }

  async describe(sales: readonly SaleEvent[]): Promise<ToHandOver[]> {
    if (!sales.length) return [];
    const listingIds = sales.flatMap((s) => s.listing_id ?? []);
    const soldOn = listingIds.length ? await this.db.selectFrom('listing').select(['id', 'item_id']).where('id', 'in', listingIds).execute() : [];
    // The listing may have been linked after it sold.
    const itemOf = (s: SaleEvent) => s.item_id ?? soldOn.find((l) => l.id === s.listing_id)?.item_id ?? null;
    const itemIds = [...new Set(sales.flatMap((s) => itemOf(s) ?? []))];
    const [items, covers, listings] = await Promise.all([
      itemIds.length ? this.db.selectFrom('item').select(['id', 'title', 'price_cents', 'currency', 'quantity']).where('id', 'in', itemIds).execute() : [],
      coversOf(this.db, itemIds),
      this.db
        .selectFrom('listing')
        .select(['id', 'item_id', 'marketplace', 'title', 'price_cents', 'currency', 'status', 'ended_at', 'delist_requested_at'])
        .where((eb) =>
          eb.or([
            eb('item_id', '=', sql<string>`ANY(${itemIds}::uuid[])`),
            eb('id', '=', sql<string>`ANY(${listingIds}::uuid[])`),
          ]),
        )
        .orderBy('marketplace')
        .execute(),
    ]);
    // Asked for isn't enough: some have to come down by hand, and some tries fail for good.
    const others = listings.flatMap((l) => (l.delist_requested_at ? l.id : []));
    const comingDown = new Set(
      others.length
        ? (
            await this.db
              .selectFrom('job')
              .select('listing_id')
              .where('type', '=', 'delist')
              .where('status', 'in', ['queued', 'running'])
              .where('listing_id', 'in', others)
              .execute()
          ).map((j) => j.listing_id)
        : [],
    );
    return sales.map((sale) => {
      const item = items.find((i) => i.id === itemOf(sale));
      const soldOn = listings.find((l) => l.id === sale.listing_id);
      // Facebook doesn't say what it went for.
      const price = [
        { cents: sale.price_cents, currency: sale.currency },
        { cents: soldOn?.price_cents, currency: soldOn?.currency },
        { cents: item?.price_cents, currency: item?.currency },
      ].find((p) => p.cents != null);
      return {
        sale,
        itemId: itemOf(sale),
        title: item?.title ?? soldOn?.title ?? 'Sold item',
        coverPhotoUrl: covers.get(itemOf(sale) ?? '') ?? null,
        priceCents: price?.cents ?? null,
        currency: price?.currency?.trim() ?? null,
        // With some left, the others are meant to stay up.
        elsewhere:
          !item || item.quantity > 0
            ? []
            : listings
                .filter((l) => l.item_id === item.id && l.id !== sale.listing_id)
                .flatMap((l): Elsewhere[] => {
                  if (comingDown.has(l.id)) return [{ marketplace: l.marketplace, state: 'coming_down' }];
                  if (l.status === 'active' || l.status === 'unknown') return [{ marketplace: l.marketplace, state: 'up' }];
                  // Over long before the sale: not worth a word.
                  return l.ended_at && l.ended_at >= sale.created_at ? [{ marketplace: l.marketplace, state: 'down' }] : [];
                }),
      };
    });
  }

  async setHandedOver(id: string, done: boolean): Promise<void> {
    const sale = await this.db
      .updateTable('sale_event')
      .set({ handed_over_at: done ? new Date() : null })
      .where('id', '=', id)
      .returning('id')
      .executeTakeFirst();
    if (!sale) throw new NotFoundError('sale');
  }
}
