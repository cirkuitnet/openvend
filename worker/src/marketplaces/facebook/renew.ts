import { setTimeout as sleep } from 'node:timers/promises';
import { AdapterError, type ListingRenewal } from '@openvend/contract';
import type { Page } from 'playwright';
import { renewalOf } from './listings.js';
import { type Json, PageData, imageOf, isObject } from './page-data.js';

export const RENEW_LISTINGS = '/marketplace/selling/renew_listings/';

interface Offer {
  id: string;
  title: string;
}

/** What Facebook offers to renew, and what it says it renewed. */
export class RenewCollector extends PageData {
  /** In the order shown. Null: it didn't say. */
  offered: Offer[] | null = null;
  /** How many it sent, with those the page leaves out. */
  sent = 0;
  readonly renewed = new Map<string, ListingRenewal | undefined>();

  /** Before the page is opened again. */
  reset(): void {
    this.offered = null;
    this.sent = 0;
  }

  get titles(): string {
    return (this.offered ?? []).map((l) => l.title).join('\n');
  }

  protected add(o: Json): void {
    const eligible = o.marketplace_renew_eligible_listings;
    if (isObject(eligible) && Array.isArray(eligible.nodes)) {
      this.offered = eligible.nodes.flatMap(offerOf);
      this.sent = eligible.nodes.length;
    }
    const item = isObject(o.marketplace_bump_item) ? o.marketplace_bump_item.for_sale_item : undefined;
    if (isObject(item) && typeof item.id === 'string') this.renewed.set(item.id, renewalOf(item));
  }

  /** Waits for Facebook's answer to a click. */
  async saysRenewed(id: string, waitMs: number, orElse: () => Promise<boolean> = async () => false): Promise<boolean> {
    for (const until = Date.now() + waitMs; ; await sleep(200)) {
      if (this.renewed.has(id)) return true;
      if (this.objection || Date.now() > until || (await orElse())) return this.renewed.has(id);
    }
  }
}

/** The page leaves out a listing that lacks one of these. */
function offerOf(node: unknown): Offer[] {
  if (!isObject(node)) return [];
  const id = isObject(node.cso) ? node.cso.id : undefined;
  const title = node.marketplace_listing_title;
  const price = isObject(node.listing_price) ? node.listing_price.formatted_amount : undefined;
  if (typeof id !== 'string' || typeof title !== 'string' || typeof price !== 'string' || !imageOf(node.primary_listing_photo)) return [];
  return [{ id, title }];
}

export interface Row extends Offer {
  index: number;
}

/**
 * The window "Renew listings": a row per listing with its title, its price and "Renew", which turns
 * into "Renewed". Below them there can be others under "Relist other items", with buttons that delete a
 * listing and make a new one. Those are never touched.
 */
export class RenewWindow {
  /** Listings it gets at a time. */
  static readonly SIZE = 20;

  constructor(
    private readonly page: Page,
    private readonly answers: RenewCollector,
    private readonly waitMs: number,
  ) {}

  private get dialog() {
    return this.page.getByRole('dialog', { name: 'Renew listings' });
  }

  private get buttons() {
    return this.dialog.getByRole('button', { name: /^Renew(ed)?$/ });
  }

  /** The rows, made sure to be the ones in the data: a button doesn't say which listing it renews. */
  async rows(): Promise<Row[]> {
    const { offered } = this.answers;
    const strange = new AdapterError('error', "Couldn't renew listings: Facebook's page looks different than expected.");
    if (!offered) throw strange;
    if (!offered.length) {
      const said = this.dialog.getByText('no more listings eligible to be renewed');
      if (await said.first().waitFor({ timeout: this.waitMs }).then(() => true, () => false)) return [];
      throw strange;
    }
    await this.buttons.first().waitFor({ timeout: this.waitMs }).catch(() => {});
    if ((await this.buttons.count()) !== offered.length) throw strange;
    const rows = await this.buttons.evaluateAll((all) =>
      all.map((button) => {
        // The largest part of the page around this button without another one of them.
        let row: Element = button;
        while (row.parentElement && !all.some((other) => other !== button && row.parentElement!.contains(other))) {
          if (row.parentElement.getAttribute('role') === 'dialog') break;
          row = row.parentElement;
        }
        return row.textContent ?? '';
      }),
    );
    const squash = (text: string) => text.replace(/\s+/g, '');
    if (!offered.every((o, i) => squash(rows[i]!).includes(squash(o.title)))) throw strange;
    return offered.map((o, index) => ({ ...o, index }));
  }

  /** Whether it is renewed now. */
  async renew({ id, index }: Row): Promise<boolean> {
    const button = this.buttons.nth(index);
    await button.scrollIntoViewIfNeeded({ timeout: 10_000 });
    await button.click({ timeout: 10_000 });
    const problem = this.page.getByRole('dialog').filter({ hasText: 'Problem Renewing' });
    const renewed = await this.answers.saysRenewed(id, this.waitMs, () => problem.last().isVisible());
    if (!renewed && (await problem.last().isVisible())) {
      await problem.last().getByRole('button', { name: 'Close' }).last().click({ timeout: 5000 }).catch(() => {});
    }
    return renewed;
  }
}
