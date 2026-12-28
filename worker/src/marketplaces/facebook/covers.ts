import type { Page, Response } from 'playwright';
import type { Cover } from '../adapter.js';

/** Photos to hold on to at once. Without a listing by then, they are someone's profile picture or the like. */
const MAX_HELD = 300;
const MAX_BYTES = 1024 * 1024;
const MAX_HELD_BYTES = 50 * 1024 * 1024;

/** Keeps the pictures that "Your listings" shows anyway, so that the server needn't download them one by one. */
export class CoverKeeper {
  private readonly held = new Map<string, Buffer>();
  /** Listings that were saved, by the address of their first photo. */
  private readonly wanted = new Map<string, string>();
  sent = 0;
  refused = false;
  private bytes = 0;

  constructor(
    /** Listings that were there before. Their photos are stored, or on their way. */
    private readonly known: ReadonlySet<string>,
  ) {}

  /** Returns a function that stops listening. */
  listen(page: Page): () => void {
    const onResponse = (res: Response) => {
      if (res.request().resourceType() !== 'image' || !res.ok() || !res.url().startsWith('http')) return;
      if (Number(res.headers()['content-length'] ?? 0) > MAX_BYTES) return;
      void res.body().then(
        (body) => {
          if (!body.length || body.length > MAX_BYTES) return;
          this.drop(res.url());
          this.held.set(res.url(), body);
          this.bytes += body.length;
          while (this.held.size > MAX_HELD || this.bytes > MAX_HELD_BYTES) this.drop(this.held.keys().next().value!);
        },
        () => {},
      );
    };
    page.on('response', onResponse);
    return () => void page.off('response', onResponse);
  }

  private drop(url: string): void {
    this.bytes -= this.held.get(url)?.length ?? 0;
    this.held.delete(url);
  }

  /** These are on the server now. */
  saved(listings: { externalId: string; photoUrls?: string[] | undefined }[]): void {
    for (const { externalId, photoUrls } of listings) {
      const url = photoUrls?.[0];
      if (url && !this.known.has(externalId)) this.wanted.set(url, externalId);
    }
  }

  /** Up to `max` photos of saved listings. Each only once: if sending fails, the server downloads it. */
  take(max: number): Cover[] {
    const covers: Cover[] = [];
    for (const [url, body] of this.held) {
      if (covers.length === max) break;
      const externalId = this.wanted.get(url);
      if (!externalId) continue;
      covers.push({ externalId, url, body });
      this.drop(url);
      this.wanted.delete(url);
    }
    return covers;
  }
}
