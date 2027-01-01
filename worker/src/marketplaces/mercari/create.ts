import { AdapterError, type FieldOffer, type PostListingPayload, sizeAmong } from '@openvend/contract';
import type { Locator, Page } from 'playwright';
import { errorText, log } from '../../log.js';

export const SELL = '/sell/';
/** As many as the form takes. */
export const MAX_PHOTOS = 12;
/** Its form says "(min $1/max $2000)". */
export const MIN_CENTS = 100;
export const MAX_CENTS = 200_000;

type Pause = (minSeconds: number, maxSeconds: number) => Promise<void>;

/** How a listing ships, from the account's settings. Nothing said: as Mercari's form starts out. */
export interface Shipping {
  /** The buyer doesn't pay for shipping. Mercari's form starts with yes. */
  freeShipping: boolean;
  /** The seller brings their own label, without Mercari's. */
  ownLabel: boolean;
}

export const shippingFrom = (settings: Record<string, unknown> | undefined): Shipping => ({
  freeShipping: settings?.freeShipping !== false,
  ownLabel: settings?.ownLabel === true,
});

/**
 * Mercari's form for a new listing, worked by the names its own page gives its fields (data-testid).
 * Every field is read back, and anything unexpected ends the visit before the form is sent.
 *
 * As seen on 2026-12-30: photos, title, description, a category from a window with three levels, a brand
 * from a list that narrows as you type, a condition, a size for what has sizes, shipping (Mercari
 * suggests a label once there is a title and a category), who pays for it, and the price. Where the item
 * ships from is the account's own and stays.
 */
export class SellForm {
  constructor(
    private readonly page: Page,
    private readonly pause: Pause,
    /** Throws when Mercari objects. */
    private readonly check: () => Promise<void>,
    /** How long a field or button may take to show up. */
    private readonly patience: number,
  ) {}

  /** What the form has to hold when it is sent: each thing filled in, and how to see that it is still there. */
  private readonly filled: [name: string, still: () => Promise<boolean>][] = [];

  private offered: FieldOffer | undefined;

  /** The sizes the form offered for the category. None: it asked for no size. */
  get offers(): { offers?: FieldOffer } {
    return this.offered ? { offers: this.offered } : {};
  }

  private at(id: string): Locator {
    return this.page.locator(`[data-testid="${id}"]`);
  }

  async fillIn(post: PostListingPayload, photos: Buffer[], shipping: Shipping): Promise<void> {
    await this.appears(this.at('Title'), 'the title');
    // A note about templates lies over the form the first times.
    const note = this.at('ListingTemplatesEducationGotIt');
    if (await note.isVisible()) {
      await note.click({ timeout: this.patience });
      await this.pause(0.5, 1.5);
    }
    await this.step('the photos', () => this.addPhotos(photos.slice(0, MAX_PHOTOS)));
    await this.pause(2, 5);
    await this.step('the title', () => this.type('Title', post.title, 'title'));
    await this.pause(1, 3);
    await this.step('the description', () => this.type('Description', post.description.replace(/\r\n/g, '\n').trim(), 'description'));
    await this.pause(1, 3);
    await this.step('the category', () => this.category(post.details?.categoryId ?? ''));
    await this.pause(1, 3);
    // Emptied by a person stays empty.
    const said = (name: 'Brand' | 'Size', own?: string) => {
      const chosen = post.details?.aspects?.[name];
      return (chosen ? chosen[0] : own) ?? '';
    };
    await this.step('the brand', () => this.brand(said('Brand', post.brand)));
    await this.pause(1, 2);
    await this.step('the condition', () => this.condition(post.details?.conditionId ?? ''));
    await this.pause(1, 2);
    await this.step('the size', () => this.size(said('Size', post.size), post.details?.categoryId ?? ''));
    await this.pause(1, 3);
    await this.step('the shipping', () => this.shipping(shipping));
    await this.pause(1, 3);
    await this.step('the price', () => this.price(post.price.amountCents));
    await this.pause(1, 3);
    await this.step('Smart pricing', () => this.keepPrice());
    await this.pause(2, 4);
    await this.check();
  }

  /** One part of the form. When something in it doesn't go through, the error says which part, and the log what the page showed. */
  private async step(name: string, fill: () => Promise<void>): Promise<void> {
    try {
      await fill();
    } catch (err) {
      // Something for a person to settle isn't the page's doing. Anything else: keep what the page showed.
      if (err instanceof AdapterError && err.code !== 'error') throw err;
      if (err instanceof AdapterError) {
        log(`mercari new listing, stopped at ${name}: ${err.message}; ${await this.shows()}`);
        throw err;
      }
      log(`mercari new listing, stuck at ${name}: ${errorText(err)}; ${blocker(err)} ${await this.shows()}`);
      throw odd(`${name} didn't go through`);
    }
  }

  /** The button that puts the listing up, ready to click. */
  async toList(): Promise<Locator> {
    const list = this.at('ListButton').filter({ hasText: /^\s*List\s*$/ });
    if ((await list.count()) !== 1) throw odd('"List" wasn\'t there');
    if (!(await this.until(() => list.isEnabled()))) throw new AdapterError('unsupported', "Mercari won't accept this listing. Something it asks for may be missing");
    const said = await this.complaints();
    if (said) throw new AdapterError('unsupported', `Mercari's form says: ${said}`);
    return list;
  }

  /** What the form says is wrong, if anything. */
  async complaints(): Promise<string> {
    const problem = await this.page.locator('[data-testid*="Error"]:visible, [role="alert"]:visible').allInnerTexts().catch(() => []);
    return problem.map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' ').slice(0, 300);
  }

  /**
   * What the page shows, for the log: where it is, which windows are open with which buttons, what its own
   * buttons read. The form is the seller's own, so nobody else's data is on it.
   */
  async shows(): Promise<string> {
    const seen = await this.page
      .evaluate(() => {
        // A window that stays put on the screen has no offsetParent, so go by what it takes up.
        const visible = (el: Element) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
        const text = (el: Element) => (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
        // Also what lies over the page without calling itself a window.
        const over = [...document.querySelectorAll('body *')].filter((el) => {
          const style = getComputedStyle(el);
          const box = el.getBoundingClientRect();
          return style.position === 'fixed' && Number(style.zIndex) > 0 && box.width > 200 && box.height > 100 && !el.closest('[role="dialog"], [role="alertdialog"], header, nav');
        });
        const outer = over.filter((el) => !over.some((o) => o !== el && o.contains(el))).slice(0, 4);
        const windows = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]'), ...outer].filter(visible).map((d) => ({
          id: d.getAttribute('data-testid') ?? '',
          says: text(d),
          buttons: [...d.querySelectorAll('button, [role="button"], a')].filter(visible).slice(0, 8).map((b) => `${b.getAttribute('data-testid') ?? ''}:${text(b)}`),
        }));
        const buttons = ['ListButton', 'SaveDraftButton'].map((id) => {
          const b = document.querySelector(`[data-testid="${id}"]`);
          return b ? `${id}:${text(b)}${(b as HTMLButtonElement).disabled ? ' (off)' : ''}` : `${id}:none`;
        });
        const errors = [...document.querySelectorAll('[data-testid$="Error"], [role="alert"], [aria-invalid="true"]')].filter(visible).slice(0, 8).map((e) => `${e.getAttribute('data-testid') ?? e.getAttribute('name') ?? ''}:${text(e)}`);
        return { path: location.pathname, windows, buttons, errors };
      })
      .catch(() => null);
    return seen ? JSON.stringify(seen).slice(0, 1500) : 'nothing to read';
  }

  /** What a window over the form says, in Mercari's own words: one OpenVend doesn't know is for a person to read. */
  async windowSays(): Promise<string> {
    const texts = await this.page.locator('[role="dialog"]:visible:not([data-testid="ListingTemplatesEducationDialog"]), [role="alertdialog"]:visible').allInnerTexts().catch(() => []);
    return texts.map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' ').slice(0, 300);
  }

  /** Whether Mercari asks for a card or Instant Pay before it lists: a window only the seller can finish. */
  asksForCard(): Promise<boolean> {
    return this.at('AddCardButton').first().isVisible().catch(() => false);
  }

  /** A last look at everything, right before the click: one field can change another after it was filled in. */
  async verify(): Promise<void> {
    for (const [name, still] of this.filled) {
      if (!(await still().catch(() => false))) throw odd(`${name} changed after it was filled in`);
    }
    // A size it started asking for only later.
    if (!this.filled.some(([name]) => name === 'the size') && (await this.at('Size').count())) throw odd('it asks for a size after all');
  }

  /** Whether a choice is the one ticked. Null when the page doesn't say. */
  private ticked(choice: Locator): Promise<boolean | null> {
    return choice.first().evaluate((el) => {
      const input = el instanceof HTMLInputElement ? el : (el.querySelector('input') ?? (el instanceof HTMLLabelElement && el.htmlFor ? document.getElementById(el.htmlFor) : null));
      if (input instanceof HTMLInputElement) return input.checked;
      const said = el.getAttribute('aria-checked') ?? el.getAttribute('aria-pressed') ?? el.getAttribute('aria-selected');
      return said === null ? null : said === 'true';
    });
  }

  private async tick(choice: Locator, name: string): Promise<void> {
    await this.appears(choice, name);
    await choice.click({ timeout: this.patience });
    const still = async () => (await this.ticked(choice)) === true;
    if (!(await this.until(still))) throw odd(`it didn't take ${name}`);
    this.filled.push([name, still]);
  }

  private async addPhotos(photos: Buffer[]): Promise<void> {
    const input = this.at('SellPhotoInput');
    const files = photos.map((buffer, i) => ({ name: `photo-${i + 1}.jpg`, mimeType: 'image/jpeg', buffer }));
    // Hidden behind "Add up to 12 photos", so don't wait to see it.
    await input.first().waitFor({ state: 'attached', timeout: this.patience }).catch(() => {
      throw odd('there was no place for photos');
    });
    await input.first().setInputFiles(files, { timeout: 60_000 });
  }

  private async type(id: 'Title' | 'Description' | 'Price', text: string, name: string, took: (now: string) => boolean = (now) => now.replace(/\r\n/g, '\n').trim() === text): Promise<void> {
    const field = this.at(id);
    await this.appears(field, `the ${name}`);
    await field.click({ timeout: this.patience });
    await field.fill(text, { timeout: this.patience });
    await field.press('Tab');
    await this.pause(0.5, 1);
    const now = await field.inputValue();
    if (!took(now)) throw new AdapterError('unsupported', `Mercari changed the ${name} to "${now.slice(0, 100)}". Edit it and try again`);
    this.filled.push([`the ${name}`, async () => took(await field.inputValue())]);
  }

  /** "Home > Bedding": the group, the category, and then "All Bedding", which is that category by itself. */
  private async category(path: string): Promise<void> {
    const [top, second, ...more] = path.split(' > ');
    if (!top || !second || more.length) throw new AdapterError('unsupported', 'Choose a Mercari category first', { needsDetails: true });
    const field = this.at('SellCategoryFieldButton');
    await this.appears(field, 'the category');
    await field.click({ timeout: this.patience });
    const rows = this.at('CategoryDialogBody').locator('[data-testid="CategoryRow"]');
    const row = (name: string) => rows.filter({ hasText: new RegExp(`^\\s*${escape(name)}\\s*$`) });
    for (const name of [top, second]) {
      await this.appears(row(name).first(), `the category "${name}"`);
      await this.pause(0.5, 1.5);
      await row(name).first().click({ timeout: this.patience });
    }
    // Still open: there are narrower ones, and the whole of it is the last of them.
    await this.pause(0.5, 1.5);
    if (await this.at('CategoryDialogBody').isVisible()) {
      const all = row(`All ${second}`).first();
      await this.appears(all, `"All ${second}"`);
      await all.click({ timeout: this.patience });
    }
    // Exactly this one: a narrower one would read on after it.
    const still = async () => plain(await field.innerText()) === plain(path);
    if (!(await this.until(still))) throw odd(`it didn't take the category "${path}"`);
    this.filled.push(['the category', still]);
  }

  /**
   * Only a brand Mercari knows, under the name it knows it by. Any other is "No brand / Not sure", which
   * the form wants said: it doesn't list with the brand left open.
   */
  private async brand(name: string): Promise<void> {
    const field = this.at('Brand');
    await this.appears(field, 'the brand');
    if (!name.trim()) return this.noBrand();
    await field.click({ timeout: this.patience });
    await field.fill(name.trim(), { timeout: this.patience });
    await this.pause(1, 2);
    const option = this.at('Brand-option').filter({ hasText: new RegExp(`^\\s*${escape(name.trim())}\\s*$`, 'i') }).first();
    const found = await this.until(() => option.isVisible(), Math.min(this.patience, 5000));
    if (found) {
      await option.click({ timeout: this.patience });
      const still = async () => plain(await field.inputValue()) === plain(name);
      if (!(await this.until(still))) throw odd(`it didn't take the brand "${name}"`);
      this.filled.push(['the brand', still]);
      return;
    }
    await field.fill('', { timeout: this.patience });
    // Its list of brands stays open over what is below it until it is put away.
    await field.press('Escape');
    if (!(await this.until(async () => !(await this.at('Brand-option').first().isVisible()), Math.min(this.patience, 5000)))) {
      await field.evaluate((el) => (el as HTMLElement).blur());
      await this.until(async () => !(await this.at('Brand-option').first().isVisible()), Math.min(this.patience, 5000));
    }
    await this.pause(0.5, 1.5);
    await this.noBrand();
  }

  private async noBrand(): Promise<void> {
    const chip = this.at('NoBrandLink');
    await this.appears(chip, '"No brand"');
    const box = chip.locator('input[type="checkbox"]');
    if (!(await box.count())) throw odd('"No brand" isn\'t a box to tick');
    const label = chip.locator('label');
    if (!(await box.isChecked())) await ((await label.count()) ? label.first() : chip).click({ timeout: this.patience });
    const still = () => box.isChecked();
    if (!(await this.until(still))) throw odd('it didn\'t take "No brand"');
    this.filled.push(['"No brand"', still]);
  }

  /**
   * Mercari's form starts with "Smart pricing" on, which lowers the price by itself down to a floor. The
   * price is the seller's to set, so it goes off, through the window that asks whether one is sure.
   */
  private async keepPrice(): Promise<void> {
    const toggle = this.at('SmartPricingButton');
    const on = async () => ((await toggle.count()) ? (await toggle.first().getAttribute('aria-pressed')) === 'true' : false);
    if (await on()) {
      await toggle.first().click({ timeout: this.patience });
      const sure = this.page.locator('[role="dialog"]').filter({ hasText: /smart pricing/i }).getByRole('button', { name: 'Turn off', exact: true });
      // Asked or not, it has to end up off.
      if (await this.until(() => sure.isVisible(), Math.min(this.patience, 5000))) {
        await this.pause(0.5, 1.5);
        await sure.click({ timeout: this.patience });
      }
      if (!(await this.until(async () => !(await on())))) throw odd("it didn't switch Smart pricing off");
    }
    this.filled.push(['Smart pricing off', async () => !(await on())]);
  }

  private async condition(name: string): Promise<void> {
    const id = { New: 'ConditionNew', 'Like new': 'ConditionLikeNew', Good: 'ConditionGood', Fair: 'ConditionFair', Poor: 'ConditionPoor' }[name];
    if (!id) throw new AdapterError('unsupported', 'Choose a Mercari condition first', { needsDetails: true });
    await this.tick(this.at(id), `the condition "${name}"`);
  }

  /** Only what has sizes asks for one, and then it has to be one of Mercari's: "L (12-14)" for "L". */
  private async size(said: string, categoryId: string): Promise<void> {
    const field = this.at('Size');
    this.offered = { field: 'Size', categoryId, options: [] };
    if (!(await field.count())) return;
    await field.click({ timeout: this.patience });
    const options = this.at('Size-option');
    await this.appears(options.first(), 'the sizes');
    // The whole list, not what of it came first.
    for (let seen = 0, now = await options.count(); now !== seen; now = await options.count()) {
      seen = now;
      await this.page.waitForTimeout(500);
    }
    const offered = (await options.allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean);
    this.offered.options = [...new Set(offered)].slice(0, 500);
    const choice = sizeAmong(offered, said);
    if (!choice) {
      await this.page.keyboard.press('Escape');
      const list = offered.slice(0, 20).join(', ');
      throw new AdapterError('unsupported', `${said ? `Mercari doesn't have size "${said}"` : 'Mercari needs a size here'}. Choose one of: ${list}`, { needsDetails: true, ...this.offers });
    }
    await this.pause(0.5, 1.5);
    await options.filter({ hasText: new RegExp(`^\\s*${escape(choice)}\\s*$`) }).first().click({ timeout: this.patience });
    const still = async () => plain(await field.inputValue()) === plain(choice);
    if (!(await this.until(still))) throw odd(`it didn't take the size "${choice}"`);
    this.filled.push(['the size', still]);
  }

  private async shipping({ freeShipping, ownLabel }: Shipping): Promise<void> {
    // Where Mercari isn't sure of a label, neither way to ship is chosen yet. Its two round marks say which is.
    const mark = this.page.locator(`input[name="deliveryOptions"]#${ownLabel ? 'SOYO' : 'MERCARI'}`);
    const choice = this.at(ownLabel ? 'ShipOnYourOwn' : 'MercariShipping');
    const name = ownLabel ? '"Ship on your own"' : '"Prepaid label"';
    await this.appears(choice, name);
    if (!(await mark.count())) throw odd(`it doesn't say whether ${name} is chosen`);
    if (!(await mark.isChecked())) {
      await choice.click({ timeout: this.patience });
      if (!(await this.until(() => mark.isChecked()))) throw odd(`it didn't take ${name}`);
    }
    this.filled.push([name, () => mark.isChecked()]);
    if (ownLabel) return;
    await this.pause(1, 2);
    // Mercari suggests a label by itself once it knows what the item is.
    const label = this.at('SelectShipping');
    await this.appears(label, 'the shipping label');
    const suggested = async () => /\w/.test(await label.inputValue()) && !/to enable shipping/i.test(await label.inputValue());
    if (!(await this.until(suggested))) throw odd("it didn't suggest a shipping label");
    this.filled.push(['the shipping label', suggested]);
    const payer = this.at('ShippingPayerOption');
    await this.appears(payer, 'who pays for shipping');
    // "Yes" is free shipping, paid by the seller. Neither word or both: not something to guess at.
    const free = async () => {
      const text = await payer.innerText();
      const [yes, no] = [/\byes\b/i.test(text), /\bno\b/i.test(text)];
      return yes === no ? null : yes;
    };
    const now = await free();
    if (now === null) throw odd("it doesn't say who pays for shipping");
    if (now !== freeShipping) {
      await payer.click({ timeout: this.patience });
      const choice = this.at(freeShipping ? 'FreeShippingYesButton' : 'FreeShippingNoButton');
      await this.appears(choice, 'who pays for shipping');
      await choice.click({ timeout: this.patience });
      if (!(await this.until(async () => (await free()) === freeShipping))) throw odd("it didn't take who pays for shipping");
    }
    this.filled.push(['who pays for shipping', async () => (await free()) === freeShipping]);
  }

  private async price(cents: number): Promise<void> {
    await this.type('Price', cents % 100 ? (cents / 100).toFixed(2) : String(cents / 100), 'price', (now) => centsOf(now) === cents);
    const shown = this.at('ItemPrice');
    if (!(await shown.count())) return;
    const still = async () => centsOf(await shown.innerText()) === cents;
    if (!(await this.until(still))) throw odd("it didn't take the price");
    this.filled.push(['the price shown', still]);
  }

  private async appears(what: Locator, name: string): Promise<void> {
    await what.first().waitFor({ state: 'visible', timeout: this.patience }).catch(async () => {
      // Perhaps because Mercari had something to say.
      await this.check();
      throw odd(`${name} wasn't there`);
    });
  }

  private async until(ok: () => Promise<boolean>, patience = this.patience): Promise<boolean> {
    const deadline = Date.now() + patience;
    while (!(await ok().catch(() => false))) {
      if (Date.now() > deadline) return false;
      await this.page.waitForTimeout(250);
    }
    return true;
  }
}

/** For the log what was off, for a person that nothing went up. */
const odd = (what: string) => new AdapterError('error', `Mercari's listing page isn't as expected, so nothing was listed (${what})`);

const plain = (text: string) => text.replace(/\s+/g, ' ').replaceAll('’', "'").trim().toLowerCase();

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** "$1,250.50" as cents. Not a number: something else. */
function centsOf(text: string): number {
  const digits = text.replace(/[^\d.,]/g, '').replace(/,(?=\d{3}(\D|$))/g, '');
  return /^\d+(\.\d{1,2})?$/.test(digits) ? Math.round(Number(digits) * 100) : NaN;
}

/** What lay over the thing to click, as Playwright says it, for the log. */
function blocker(err: unknown): string {
  const over = /(<[^>]{0,120}>)…?<\/\w+> intercepts pointer events/.exec(err instanceof Error ? err.message : '')?.[1];
  return over ? `${over} was in the way;` : '';
}
