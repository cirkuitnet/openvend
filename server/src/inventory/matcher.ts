import type { ExternalListing } from '@openvend/contract';
import type { MatchCandidate } from '../db/schema.js';

/** Fields of an item the matcher looks at. */
export interface MatchableItem {
  id: string;
  sku: string | null;
  title: string;
  brand: string | null;
  size: string | null;
  price_cents: number | null;
  /**
   * Made from another listing in the same import. A shop is full of similar things ("Nike shirt
   * M"), so only the same title suggests that one item was listed twice.
   */
  sameImport?: boolean;
}

export type MatchDecision =
  | { kind: 'link'; itemId: string; reason: string }
  | { kind: 'review'; candidates: MatchCandidate[] }
  | { kind: 'create' };

/** Candidates at or above this score go to the review queue instead of becoming new items. */
export const REVIEW_THRESHOLD = 0.5;
const MAX_CANDIDATES = 3;
const SAME_BRAND = 0.1;
const SAME_SIZE = 0.05;
/** What a candidate can get on top of its title. */
const MAX_BONUS = SAME_BRAND + SAME_SIZE;
const ROUNDING = 0.001;

// Reseller shorthand and filler that says nothing about which item it is.
const STOPWORDS = new Set([
  'a', 'an', 'and', 'the', 'of', 'for', 'with', 'in', 'on', 'to', 'by', 'or', 'from',
  'new', 'nwt', 'nwot', 'nib', 'euc', 'guc', 'vgc', 'vtg', 'vintage', 'size', 'sz', 'womens',
  'women', 'mens', 'men', 'kids', 'free', 'shipping', 'ship', 'fast', 'lot', 'excellent',
  'condition', 'great', 'good', 'used', 'like', 'authentic', 'rare',
]);

export function normalizeText(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function titleTokens(title: string): Set<string> {
  return new Set(
    normalizeText(title)
      .split(' ')
      .filter((t) => t.length > 1 && !STOPWORDS.has(t)),
  );
}

/** Sørensen-Dice coefficient over title tokens. */
export function titleSimilarity(a: string, b: string): number {
  const ta = titleTokens(a);
  const tb = titleTokens(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared++;
  return (2 * shared) / (ta.size + tb.size);
}

const SIZE_NAMES: Record<string, string> = { small: 's', medium: 'm', large: 'l' };

/** The sizes and numbers in a title: "Women's jacket M, 32 in" has m and 32. */
function measures(title: string): Set<string> {
  return new Set(
    normalizeText(title.replace(/['’]s\b/gi, ''))
      .split(' ')
      .map((w) => SIZE_NAMES[w] ?? w)
      .flatMap((w) => /^(?:x*[sl]|m|\dx+l?)$/.exec(w)?.[0] ?? w.match(/\d+/g) ?? []),
  );
}

/**
 * Do these name another size, year or model? Shops photograph a shirt once and list it in M and L.
 * One that only says more than the other is no contradiction.
 */
export function measuresDiffer(a: string, b: string): boolean {
  const [x, y] = [measures(a), measures(b)];
  return [...x].some((m) => !y.has(m)) && [...y].some((m) => !x.has(m));
}

/** The clothing sizes a text names, each spelled one way: "X-Large", "Extra Large" and "XL" are all xl. */
function letterSizes(text: string): Set<string> {
  const words = normalizeText(
    text
      .replace(/['’]s\b/gi, '')
      // Not sizes: L.L.Bean, H&M.
      .replace(/\b\w(?:\s*[.&]\s*\w)+\b/g, ' '),
  )
    .replace(/\bextra (?=(?:extra |small|large))/g, 'x')
    .replace(/\b(x+) (?=x|small\b|large\b)/g, '$1')
    .replace(/(?<=\bx*)small\b/g, 's')
    .replace(/(?<=\bx*)large\b/g, 'l')
    .replace(/\bmedium\b/g, 'm')
    .replace(/\b(\d) ?xl?\b/g, (_, n: string) => (Number(n) < 9 ? `${'x'.repeat(Number(n))}l` : ' '))
    .split(' ');
  return new Set(words.filter((w) => /^(?:x*[sl]|m)$/.test(w)));
}

/** The one "32x30" in a text. */
function dimensions(text: string): string | null {
  const all = [...text.matchAll(/\b(\d{2,3})\s*[x×]\s*(\d{2,3})\b/gi)].map((m) => [m[1], m[2]].sort().join('x'));
  return all.length === 1 ? all[0]! : null;
}

/**
 * Do both name one size, and not the same? Much stricter than `measuresDiffer`, which only unticks a
 * suggestion: who isn't asked here may sell the same thing twice. So other numbers don't count, since
 * one title may have the model and the other the capacity.
 */
export function sizesDiffer(a: string, b: string): boolean {
  const [x, y] = [letterSizes(a), letterSizes(b)];
  if (x.size === 1 && y.size === 1 && [...x][0] !== [...y][0]) return true;
  const [p, q] = [dimensions(a), dimensions(b)];
  return p !== null && q !== null && p !== q;
}

export function sameText(a: string | null | undefined, b: string | null | undefined): boolean | null {
  if (!a || !b) return null;
  return normalizeText(a) === normalizeText(b);
}

export function scoreCandidate(listing: ExternalListing, item: MatchableItem): MatchCandidate {
  const reasons: string[] = [];
  const sim = titleSimilarity(listing.title, item.title);
  let score = sim;
  reasons.push(`title ${Math.round(sim * 100)}%`);

  const brand = sameText(listing.brand, item.brand);
  if (brand === true) {
    score += SAME_BRAND;
    reasons.push('same brand');
  } else if (brand === false) {
    score -= 0.2;
    reasons.push('different brand');
  }

  const size = sameText(listing.size, item.size);
  if (size === true) {
    score += SAME_SIZE;
    reasons.push('same size');
  } else if (size === false) {
    score -= 0.15;
    reasons.push('different size');
  }

  // Prices differ across marketplaces (fees, offers), so only a big gap counts against.
  if (listing.price && item.price_cents) {
    const a = listing.price.amountCents;
    const b = item.price_cents;
    const ratio = Math.min(a, b) / Math.max(a, b);
    if (ratio < 0.5) {
      score -= 0.1;
      reasons.push('price far apart');
    } else if (ratio > 0.9) {
      reasons.push('similar price');
    }
  }

  return { itemId: item.id, score: Math.max(0, Math.min(1, Number(score.toFixed(3)))), reasons };
}

/**
 * The items an import compares with. Scoring one is cheap, but every listing against every item is
 * millions of times, so a listing is only scored against items that share a word with it. Without
 * one in common nothing reaches the review threshold.
 */
export class MatchIndex {
  private readonly items: MatchableItem[] = [];
  private readonly bySku = new Map<string, number>();
  /** Places in `items`, in order. */
  private readonly byToken = new Map<string, number[]>();
  /** How many words each has. */
  private readonly lengths: number[] = [];

  constructor(items: Iterable<MatchableItem> = []) {
    for (const item of items) this.add(item);
  }

  add(item: MatchableItem): void {
    const at = this.items.push(item) - 1;
    const sku = item.sku?.trim().toLowerCase();
    if (sku && !this.bySku.has(sku)) this.bySku.set(sku, at);
    const tokens = titleTokens(item.title);
    this.lengths.push(tokens.size);
    for (const token of tokens) {
      const same = this.byToken.get(token);
      if (same) same.push(at);
      else this.byToken.set(token, [at]);
    }
  }

  withSku(sku: string): MatchableItem | undefined {
    const at = this.bySku.get(sku.trim().toLowerCase());
    return at === undefined ? undefined : this.items[at];
  }

  /** The items with enough words in common to be worth a look, in the order they were added. */
  like(title: string): MatchableItem[] {
    const tokens = titleTokens(title);
    const shared = new Map<number, number>();
    for (const token of tokens) for (const at of this.byToken.get(token) ?? []) shared.set(at, (shared.get(at) ?? 0) + 1);
    return [...shared]
      // The least the title has to bring, if everything else fits.
      .filter(([at, n]) => (2 * n) / (tokens.size + this.lengths[at]!) >= REVIEW_THRESHOLD - MAX_BONUS - ROUNDING)
      .map(([at]) => at)
      .sort((a, b) => a - b)
      .map((at) => this.items[at]!);
  }
}

/**
 * Decide what to do with an imported listing that OpenVend doesn't know yet.
 *
 * Only an exact SKU match links automatically. A wrong link means OpenVend would later
 * delist the wrong item when something sells, so fuzzy matches always go to a human.
 */
export function decideMatch(listing: ExternalListing, known: MatchIndex | readonly MatchableItem[]): MatchDecision {
  const index = known instanceof MatchIndex ? known : new MatchIndex(known);
  if (listing.sku) {
    const sku = listing.sku.trim().toLowerCase();
    const hit = sku ? index.withSku(sku) : undefined;
    if (hit) return { kind: 'link', itemId: hit.id, reason: 'sku' };
  }
  const title = normalizeText(listing.title);
  const candidates = index
    .like(listing.title)
    .filter((i) => !i.sameImport || normalizeText(i.title) === title)
    .map((i) => ({ item: i, candidate: scoreCandidate(listing, i) }))
    .filter(({ candidate }) => candidate.score >= REVIEW_THRESHOLD)
    // The same shirt in M and L.
    .filter(({ item: i }) => !sizesDiffer(listing.size ?? '', i.size ?? '') && !sizesDiffer(listing.title, i.title))
    .map(({ candidate }) => candidate)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_CANDIDATES);
  return candidates.length ? { kind: 'review', candidates } : { kind: 'create' };
}
