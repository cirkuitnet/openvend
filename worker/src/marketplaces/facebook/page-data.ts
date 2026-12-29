import type { Page, Response } from 'playwright';

/** Facebook's error code for "Rate limit exceeded", inside a response that says 200. */
const RATE_LIMITED = 1675004;

export type Json = Record<string, unknown>;

export const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Reads the JSON Facebook ships to its own page. The markup is obfuscated and changes often; the
 * data behind it has been steadier. The first part is in <script type="application/json"> blocks,
 * the rest arrives over /api/graphql.
 */
export abstract class PageData {
  /** Set when Facebook refuses to go on. */
  objection: string | null = null;
  /** Of all listings in the data, the seller's and others'. */
  readonly titlesSeen = new Set<string>();

  /** Called for every object in the data, with the name of the field it is in. */
  protected abstract add(o: Json, field: string): void;

  /** Returns a function that stops listening. */
  listen(page: Page): () => void {
    const onResponse = (res: Response) => {
      if (!res.url().includes('/api/graphql')) return;
      if (res.status() === 429) this.objection = 'too many requests';
      void res.text().then(
        (t) => this.addGraphql(t),
        () => {},
      );
    };
    page.on('response', onResponse);
    return () => void page.off('response', onResponse);
  }

  async addPage(page: Page): Promise<void> {
    const blocks = await page.$$eval('script[type="application/json"]', (ss) => ss.map((s) => s.textContent ?? ''));
    for (const b of blocks) this.addJson(b);
  }

  /** Several JSON documents, one per line, sometimes behind an anti-hijacking prefix. */
  addGraphql(text: string): void {
    for (const line of text.replace(/^for \(;;\);/, '').split('\n')) this.addJson(line);
  }

  addJson(text: string): void {
    if (!text.trim()) return;
    try {
      this.walk(JSON.parse(text));
    } catch {
      // Not every block is JSON we can read.
    }
  }

  private walk(node: unknown, field = ''): void {
    if (Array.isArray(node)) {
      for (const n of node) this.walk(n, field);
      return;
    }
    if (!isObject(node)) return;
    if (node.code === RATE_LIMITED || node.error === RATE_LIMITED) this.objection = 'too many requests';
    if (typeof node.marketplace_listing_title === 'string') this.titlesSeen.add(node.marketplace_listing_title);
    this.add(node, field);
    for (const [k, v] of Object.entries(node)) this.walk(v, k);
  }
}

/**
 * Which pictures an object has, and how large, without their addresses: "primary_listing_photo.image 261x261".
 * The size is what the data says, or else what the address asks for.
 */
export function picturesIn(o: Json, path = '', depth = 4): string[] {
  return Object.entries(o).flatMap(([key, value]) => {
    const here = path ? `${path}.${key}` : key;
    if (Array.isArray(value)) return value.slice(0, 1).flatMap((v) => (isObject(v) && depth ? picturesIn({ '0': v }, here, depth - 1) : []));
    if (!isObject(value)) return [];
    const inside = depth ? picturesIn(value, here, depth - 1) : [];
    if (typeof value.uri !== 'string') return inside;
    const size = value.width && value.height ? `${Number(value.width)}x${Number(value.height)}` : (/[sp](\d+x\d+)/.exec(value.uri)?.[1] ?? 'of unknown size');
    return [`${here} ${size}`, ...inside];
  });
}

/** The address of a photo object's image. */
export function imageOf(photo: unknown): string | undefined {
  const image = isObject(photo) && isObject(photo.image) ? photo.image : undefined;
  return typeof image?.uri === 'string' && URL.canParse(image.uri) ? image.uri : undefined;
}
