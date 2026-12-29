import { readFile } from 'node:fs/promises';
import { AiError } from '../ai/models.js';
import { photoForModel } from '../ai/photo.js';
import type { AiService } from '../ai/service.js';
import type { Database } from '../db/index.js';
import type { Matches, Unsure, UnsureSide } from './matches.js';
import type { PhotoStore } from './photos.js';

/** A model at home may need a minute for each. The rest have their turn a minute later. */
const AT_ONCE = 10;
/** After a failure: the model may be off, or its VPN down. Twice as long each time for the pair it was, up to a day. */
const WAIT_MS = 15 * 60_000;
const MAX_WAIT_MS = 24 * 3600_000;

/**
 * Where only the titles are alike, a connected AI looks at both photos, and those it is sure are two
 * different things are never shown to a person. It links and merges nothing.
 */
export class SecondLook {
  private running: Promise<number> | null = null;
  private waitUntil = 0;
  /** Pairs that failed, by key. It may be the pair, so it doesn't get in the way of the others. */
  private readonly failed = new Map<string, { times: number; until: number }>();

  constructor(
    private readonly db: Database,
    private readonly ai: AiService,
    private readonly matches: Matches,
    private readonly photos: PhotoStore,
  ) {}

  /** Judge a few pairs, then settle what needs nobody any more. One round at a time. Returns how many it judged. */
  run(now = Date.now()): Promise<number> {
    this.running ??= this.look(now).finally(() => (this.running = null));
    return this.running;
  }

  private async look(now: number): Promise<number> {
    let judged = 0;
    try {
      if (now >= this.waitUntil && (await this.ai.settings())?.reads_photos) {
        const pairs = (await this.matches.unsure()).filter((p) => now >= (this.failed.get(p.key)?.until ?? 0));
        for (const pair of pairs.slice(0, AT_ONCE)) {
          const times = this.failed.get(pair.key)?.times ?? 0;
          this.failed.set(pair.key, { times: times + 1, until: now + Math.min(MAX_WAIT_MS, WAIT_MS * 2 ** times) });
          if (!(await this.judge(pair))) continue;
          this.failed.delete(pair.key);
          judged++;
        }
      }
    } catch (err) {
      if (err instanceof AiError) this.waitUntil = now + WAIT_MS;
      throw err;
    } finally {
      if (judged) this.matches.forget();
      await this.matches.settle();
    }
    return judged;
  }

  private async judge({ key, sides }: Unsure): Promise<boolean> {
    const photos = await Promise.all(sides.map((side) => this.photo(side)));
    if (!photos[0] || !photos[1]) return false;
    const [a, b] = sides;
    const different = await this.ai.different([
      { title: a.title, size: a.size, photo: photos[0] },
      { title: b.title, size: b.size, photo: photos[1] },
    ]);
    await this.db
      .insertInto('match_opinion')
      .values({ key, different })
      .onConflict((c) => c.column('key').doUpdateSet({ different }))
      .execute();
    return true;
  }

  /** Null: gone in the meantime, or in a format that can't be read. */
  private async photo({ kind, id }: UnsureSide): Promise<Buffer | null> {
    const file = kind === 'listing' ? await readFile(this.photos.coverPath(id)).catch(() => null) : await this.photos.cover(id);
    return file && photoForModel(file).catch(() => null);
  }
}
