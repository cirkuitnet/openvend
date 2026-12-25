import { AdapterError, type PostListingPayload } from '@openvend/contract';
import type { Locator, Page } from 'playwright';

export const CREATE_ITEM = '/marketplace/create/item';
/** As many as the form takes. */
const MAX_PHOTOS = 10;

type Pause = (minSeconds: number, maxSeconds: number) => Promise<void>;

/**
 * Facebook's form for an item, worked by the names a screen reader would read out: the markup
 * changes often, those less so. Every field is read back, and anything unexpected ends the visit
 * before the form is published.
 *
 * As seen on 2026-12-24: photos, "Title", "Price" (whole dollars), "Category" (a menu of buttons),
 * "Condition" (a list of options) and "Description", then "Next" to delivery, "Next" to groups, and
 * "Publish". Delivery, location and groups stay as they are.
 */
export class CreateForm {
  constructor(
    private readonly page: Page,
    private readonly pause: Pause,
    /** Throws when Facebook objects. */
    private readonly check: () => Promise<void>,
    /** How long a field or button may take to show up. */
    private readonly patience: number,
  ) {}

  async fillIn(post: PostListingPayload, photos: Buffer[]): Promise<void> {
    await this.addPhotos(photos.slice(0, MAX_PHOTOS));
    await this.pause(2, 5);
    await this.type('Title', post.title, (now) => now === post.title);
    // The other fields may only appear once there is a title.
    await this.pause(1, 3);
    const { amountCents: cents } = post.price;
    await this.type('Price', cents % 100 ? (cents / 100).toFixed(2) : String(cents / 100), (now) => centsOf(now) === cents);
    await this.pause(1, 3);
    await this.pick('Category', post.details?.categoryId ?? '');
    await this.pause(1, 3);
    await this.pick('Condition', post.details?.conditionId ?? '');
    await this.pause(1, 3);
    if (post.description.trim()) await this.describe(post.description.trim());
    await this.pause(2, 4);
    await this.check();
    await this.photosArrived(Math.min(photos.length, MAX_PHOTOS));
  }

  /** Go on to the last page of the form. Returns the button that publishes, ready to click. */
  async toPublish(): Promise<Locator> {
    const publish = this.button('Publish');
    const next = this.button('Next');
    for (let pages = 0; pages < 4; pages++) {
      await this.appears(publish.or(next).first(), '"Next" or "Publish"');
      // Greyed out while photos are on their way, or while something is missing.
      const ready = await this.until(async () => (await usable(publish)) || (await usable(next)));
      if (!ready) throw odd('it doesn\'t let us go on. Something it asks for may be missing');
      if (await usable(publish)) return publish;
      await next.click({ timeout: this.patience });
      await this.pause(3, 6);
      await this.check();
    }
    throw odd('"Publish" wasn\'t there');
  }

  private button(name: string): Locator {
    return this.page.getByRole('button', { name, exact: true }).first();
  }

  private async addPhotos(photos: Buffer[]): Promise<void> {
    const input = this.page.locator('input[type="file"][accept*="image"]').first();
    const files = photos.map((buffer, i) => ({ name: `photo-${i + 1}.jpg`, mimeType: 'image/jpeg', buffer }));
    // Hidden behind "Add photos", so don't wait to see it.
    await input.waitFor({ state: 'attached', timeout: this.patience }).catch(() => {
      throw odd('there was no place for photos');
    });
    await input.setInputFiles(files, { timeout: 60_000 });
  }

  /** The form counts them, like "Photos · 2 / 10". Where it doesn't, there's nothing to go by. */
  private async photosArrived(sent: number): Promise<void> {
    const counter = this.page.getByText(/\b\d+\s*\/\s*10\b/).first();
    if (!(await counter.count())) return;
    const count = async () => Number(/(\d+)\s*\/\s*10\b/.exec((await counter.textContent()) ?? '')?.[1]);
    if (!(await this.until(async () => (await count()) === sent))) throw odd(`it took ${await count()} of ${sent} photos`);
  }

  private async type(name: string, text: string, took: (now: string) => boolean): Promise<void> {
    const field = this.page.getByRole('textbox', { name, exact: true }).first();
    await this.appears(field, `"${name}"`);
    await field.click({ timeout: this.patience });
    await field.fill(text, { timeout: this.patience });
    // Leave the field: some only settle on a value then.
    await field.press('Tab');
    await this.pause(0.5, 1);
    const now = await field.inputValue();
    if (!took(now)) throw new AdapterError('unsupported', `Facebook didn't take the ${name.toLowerCase()} "${text}". It made "${now}" of it`);
  }

  private async pick(name: string, choice: string): Promise<void> {
    // Named, or with its name written in it. What is chosen already may follow.
    const called = new RegExp(`^\\s*${name}\\b`);
    const boxes = this.page.getByRole('combobox');
    const box = this.page.getByRole('combobox', { name: called }).or(boxes.filter({ hasText: called })).first();
    await this.appears(box, `"${name}"`);
    await box.click({ timeout: this.patience });
    // "Garden" is called "Garden Shipping available".
    const exactly = new RegExp(`^\\s*${escape(choice).replace(/'/g, "['’]")}\\s*(Shipping available\\s*)?$`, 'i');
    const option = this.page
      .getByRole('option', { name: exactly })
      .or(this.page.getByRole('radio', { name: exactly }))
      .or(this.page.getByRole('menuitem', { name: exactly }))
      .or(this.page.getByRole('button', { name: exactly }))
      .first();
    await this.appears(option, `the ${name.toLowerCase()} "${choice}"`);
    await this.pause(0.5, 1.5);
    await option.click({ timeout: this.patience });
    const wanted = plain(choice);
    const shown = async () => plain([await box.innerText(), await box.getAttribute('aria-label'), await box.inputValue().catch(() => '')].join(' '));
    if (!(await this.until(async () => (await shown()).includes(wanted)))) throw odd(`it didn't take the ${name.toLowerCase()} "${choice}"`);
  }

  private async describe(text: string): Promise<void> {
    const field = this.page.getByRole('textbox', { name: 'Description', exact: true }).first();
    const more = this.page.getByRole('button', { name: /^More details/ }).first();
    if (!(await field.isVisible()) && (await more.isVisible())) {
      await more.click({ timeout: this.patience });
      await this.pause(1, 2);
    }
    const same = (now: string) => now.replace(/\r\n/g, '\n').trim() === text;
    await this.type('Description', text.replace(/\r\n/g, '\n'), same);
  }

  private async appears(what: Locator, name: string): Promise<void> {
    await what.waitFor({ state: 'visible', timeout: this.patience }).catch(async () => {
      // Perhaps because Facebook had something to say.
      await this.check();
      throw odd(`${name} wasn't there`);
    });
  }

  private async until(ok: () => Promise<boolean>): Promise<boolean> {
    const deadline = Date.now() + this.patience;
    while (!(await ok())) {
      if (Date.now() > deadline) return false;
      await this.page.waitForTimeout(250);
    }
    return true;
  }
}

const odd = (what: string) => new AdapterError('error', `Facebook's form for a new listing looks different than expected: ${what}`);

const usable = async (button: Locator) => (await button.isVisible()) && (await button.isEnabled());

const plain = (text: string) => text.replace(/\s+/g, ' ').replaceAll('’', "'").trim().toLowerCase();

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** "$1,250.50" as cents. Not a number: something else. */
function centsOf(text: string): number {
  const digits = text.replace(/[^\d.,]/g, '').replace(/,(?=\d{3}(\D|$))/g, '');
  return /^\d+(\.\d{1,2})?$/.test(digits) ? Math.round(Number(digits) * 100) : NaN;
}
