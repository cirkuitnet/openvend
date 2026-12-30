import { AdapterError, type ExternalListingInput, type ExternalSaleInput, type ListingStatus } from '@openvend/contract';
import type { Page, Response } from 'playwright';

/** The lists under "My listings", by their place in the address. */
export type Tab = 'active' | 'inactive' | 'in_progress' | 'complete';

/** One listing as the seller's list has it. Nothing about the buyer: that is never read. */
export interface MercariItem {
  id: string;
  name: string;
  /** In cents. */
  price: number;
  status: string;
  /** When it last changed, in seconds. For a sold one, that is the sale or a later step of its order. */
  updated: number | null;
  cover: string | null;
  order: { id: string; status: string | null } | null;
}

/** One page of a list, as Mercari answered its own page. */
export interface ListPage {
  status: string | null;
  page: number;
  items: MercariItem[];
  /** How many listings the whole list has, and whether a page follows. Null: it didn't say. */
  total: number | null;
  hasNext: boolean | null;
  /** What the list is sorted by, as the page asked for it. */
  sortBy: string | null;
  /** With the newest first: only then can the rest of a list be skipped. */
  newestFirst: boolean;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const DIFFERENT = () => new AdapterError('error', "Couldn't read your listings: Mercari's page looks different than expected.");

/** Takes the fields OpenVend uses, by name. Throws when a listing has no id, title or price: then nothing here can be trusted. */
function toItem(raw: unknown): MercariItem {
  if (!isObject(raw) || typeof raw.id !== 'string' || !raw.id || typeof raw.name !== 'string' || typeof raw.status !== 'string') throw DIFFERENT();
  const price = Number(raw.price);
  if (!Number.isInteger(price) || price < 0) throw DIFFERENT();
  const photo = Array.isArray(raw.photos) && isObject(raw.photos[0]) ? raw.photos[0] : null;
  const cover = [photo?.imageUrl, photo?.thumbnail].find((u): u is string => typeof u === 'string' && URL.canParse(u)) ?? null;
  const order = isObject(raw.activeOrder) && typeof raw.activeOrder.orderId === 'string' && raw.activeOrder.orderId ? raw.activeOrder : null;
  return {
    id: raw.id,
    name: raw.name,
    price,
    status: raw.status,
    updated: Number.isFinite(Number(raw.updated)) && Number(raw.updated) > 0 ? Number(raw.updated) : null,
    cover,
    order: order ? { id: order.orderId as string, status: typeof order.status === 'string' ? order.status : null } : null,
  };
}

function toPage(input: unknown, items: unknown, pagination: unknown): ListPage {
  if (!Array.isArray(items)) throw DIFFERENT();
  const asked = isObject(input) ? input : {};
  const said = isObject(pagination) ? pagination : {};
  return {
    status: typeof asked.status === 'string' ? asked.status : null,
    page: Number.isInteger(asked.page) ? (asked.page as number) : Number.isInteger(said.currentPage) ? (said.currentPage as number) : 1,
    items: items.map(toItem),
    total: Number.isInteger(said.totalCount) ? (said.totalCount as number) : null,
    hasNext: typeof said.hasNext === 'boolean' ? said.hasNext : null,
    sortBy: typeof asked.sortBy === 'string' ? asked.sortBy : null,
    newestFirst: asked.sortBy === 'updated' && asked.sortType === 'desc',
  };
}

/**
 * Reads the seller's lists from what Mercari's own page keeps of the answers to its `userItemsQuery`. The
 * fields OpenVend uses are picked inside the page, so that nothing else leaves it. The worker asks Mercari
 * nothing itself, and the markup isn't read.
 */
export class ListReader {
  private pages: ListPage[] = [];
  /** Set when Mercari refuses to go on. */
  objection: string | null = null;
  /** The page kept a list, but not one OpenVend can read. */
  unreadable = false;

  /**
   * Watches how Mercari answers its page, and not what: an answer names the buyer of what sold, so the
   * worker leaves it to the page. Returns a function that stops listening.
   */
  listen(page: Page): () => void {
    const onResponse = (res: Response) => {
      if (new URL(res.url()).pathname.startsWith('/v1/api') && res.status() === 429) this.objection = 'too many requests';
    };
    page.on('response', onResponse);
    return () => void page.off('response', onResponse);
  }

  /** What the page kept of the answers it got. */
  async addKept(page: Page): Promise<void> {
    const kept = await page
      .evaluate(() => {
        type Kept = Record<string, Record<string, unknown>>;
        const cache = (window as unknown as { __APOLLO_CLIENT__?: { cache?: { extract?: () => Kept } } }).__APOLLO_CLIENT__?.cache?.extract?.();
        if (!cache?.ROOT_QUERY) return [];
        // Only these fields leave the page. A sold listing also names its buyer, who is none of OpenVend's business.
        const pick = (item: Record<string, unknown> | undefined) => {
          if (!item) return null;
          const order = item.activeOrder as Record<string, unknown> | null | undefined;
          const photo = (item.photos as Record<string, unknown>[] | undefined)?.[0];
          return {
            id: item.id,
            name: item.name,
            price: item.price,
            status: item.status,
            updated: item.updated,
            photos: photo ? [{ imageUrl: photo.imageUrl, thumbnail: photo.thumbnail }] : [],
            activeOrder: order ? { orderId: order.orderId, status: order.status } : null,
          };
        };
        const lists = [];
        for (const [key, value] of Object.entries(cache.ROOT_QUERY)) {
          const args = /^userItems\((.*)\)$/s.exec(key)?.[1];
          if (!args || !value || typeof value !== 'object') continue;
          const list = value as { items?: ({ __ref?: string } & Record<string, unknown>)[]; pagination?: unknown };
          let input: unknown = null;
          try {
            input = (JSON.parse(args) as { input?: unknown }).input;
          } catch {
            // The page number is in the answer too.
          }
          lists.push({ input, items: Array.isArray(list.items) ? list.items.map((i) => pick(i?.__ref ? cache[i.__ref] : i)) : null, pagination: list.pagination });
        }
        return lists;
      })
      .catch(() => []);
    for (const list of kept) this.keep(() => toPage(list.input, list.items, list.pagination));
  }

  private keep(read: () => ListPage): void {
    try {
      const page = read();
      this.pages = [...this.pages.filter((p) => p.page !== page.page || p.status !== page.status), page];
    } catch {
      this.unreadable = true;
    }
  }

  /** Forget what was read: the next page of the site starts from nothing, as the site's own page does. */
  reset(): void {
    this.pages = [];
    this.unreadable = false;
  }

  /** Page `n` of the list that is open. */
  page(n: number, tab: Tab): ListPage | undefined {
    return this.pages.findLast((p) => p.page === n && (!p.status || isFor(tab, p.status)));
  }

  /** For when that page never came. */
  different(): AdapterError {
    return DIFFERENT();
  }
}

/** Mercari's name for each list, as its page asks for it. For orders in progress it hasn't been seen: whatever that page asks for. */
const STATUS: Partial<Record<Tab, string>> = { active: 'on_sale', inactive: 'stop', complete: 'sold_out' };
const isFor = (tab: Tab, status: string) => !STATUS[tab] || status === STATUS[tab];

/** Is this a sale? On the lists of orders everything should be: one that is for sale or was taken down is there by mistake. */
export const isSale = (item: MercariItem): boolean => !!item.order || (item.status !== 'on_sale' && item.status !== 'stop');

/** Mercari's words for where a listing stands. Anything else is taken for unknown, never for sold or gone. */
export function statusOf(item: MercariItem, tab: Tab): ListingStatus {
  if (item.status === 'on_sale') return 'active';
  if (item.status === 'stop') return 'ended';
  if (item.status === 'sold_out' || item.status === 'trading') return 'sold';
  // On these lists everything has a buyer.
  return (tab === 'in_progress' || tab === 'complete') && item.order ? 'sold' : 'unknown';
}

/** The photo itself, where the list has its small version. */
const fullSize = (url: string) => url.replace('/thumb/photos/', '/photos/');

export function toListing(item: MercariItem, tab: Tab, origin: string, position?: number): ExternalListingInput {
  return {
    externalId: item.id,
    url: `${origin}/us/item/${item.id}/`,
    status: statusOf(item, tab),
    title: item.name,
    price: { amountCents: item.price, currency: 'USD' },
    quantity: 1,
    photoUrls: item.cover ? [fullSize(item.cover)] : [],
    ...(position ? { position } : {}),
  };
}

/**
 * A sold listing as a sale, under Mercari's own number for the order. A listing sells once there, so without
 * that number its own id stands in: better counted under another name than left up elsewhere. Should a
 * number turn up for it later, the sale shows twice in the list of sales, and the item still sold once.
 */
export function toSale(item: MercariItem, now: string): ExternalSaleInput {
  const order = item.order?.id ?? item.id;
  return {
    externalListingId: item.id,
    orderId: order,
    lineId: order,
    quantity: 1,
    price: { amountCents: item.price, currency: 'USD' },
    soldAt: item.updated ? new Date(item.updated * 1000).toISOString() : now,
    // How Mercari words a cancelled order hasn't been seen on a real account.
    cancelled: /cancel/i.test(item.order?.status ?? ''),
  };
}
