import sharp from 'sharp';
import type { PhotoIssue } from '../db/schema.js';

export interface PhotoCheck {
  issues: PhotoIssue[];
  fingerprint: string | null;
}

const SIDE = 512;
const TILE = 32;
/** Tiles with less contrast than this (variance) show a wall or the sky: no edges to judge. */
const PLAIN = 60;
/**
 * How much of a tile's contrast is fine detail. In sharp photos the best tiles reach 0.6 and up,
 * out of focus ones stay below 0.2.
 */
const SHARP = 0.2;
/** The brightest tenth of a photo starts here or higher, unless it is badly underexposed. */
const BRIGHT = 85;

/**
 * Fingerprints this many of 64 bits apart, or fewer, show the same picture. A copy at another size
 * differs in up to 7, other pictures in 20 or more.
 */
const SAME_PICTURE = 7;

/** Look at a photo without any AI. Formats the server can't read pass without a finding. */
export async function checkPhoto(body: Buffer): Promise<PhotoCheck> {
  try {
    const image = sharp(body).rotate().flatten({ background: '#ffffff' }).greyscale();
    const { data, info } = await image
      .clone()
      .resize(SIDE, SIDE, { fit: 'inside', withoutEnlargement: true })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const small = await image.clone().resize(9, 8, { fit: 'fill' }).raw().toBuffer();
    const issues: PhotoIssue[] = [];
    if (isDark(data)) issues.push('dark');
    if (isBlurry(data, info.width, info.height)) issues.push('blurry');
    return { issues, fingerprint: fingerprintOf(small) };
  } catch {
    return { issues: [], fingerprint: null };
  }
}

function isDark(pixels: Uint8Array): boolean {
  const sorted = Uint8Array.from(pixels).sort();
  return sorted[Math.floor(sorted.length * 0.9)]! < BRIGHT;
}

/** The sharpest tenth decides: a blurred background behind a sharp item is fine. */
function isBlurry(px: Uint8Array, width: number, height: number): boolean {
  const detail: number[] = [];
  for (let top = 1; top + TILE < height; top += TILE) {
    for (let left = 1; left + TILE < width; left += TILE) {
      let sum = 0;
      let squares = 0;
      let edges = 0;
      for (let y = top; y < top + TILE; y++) {
        for (let x = left; x < left + TILE; x++) {
          const i = y * width + x;
          const v = px[i]!;
          const edge = 4 * v - px[i - 1]! - px[i + 1]! - px[i - width]! - px[i + width]!;
          sum += v;
          squares += v * v;
          edges += edge * edge;
        }
      }
      const n = TILE * TILE;
      const contrast = squares / n - (sum / n) ** 2;
      if (contrast > PLAIN) detail.push(edges / n / contrast);
    }
  }
  if (!detail.length) return false;
  detail.sort((a, b) => b - a);
  return detail[Math.ceil(detail.length / 10) - 1]! < SHARP;
}

/** One bit per pair of neighbours in a 9 by 8 version: is the left one brighter? */
function fingerprintOf(px: Uint8Array): string | null {
  if (Math.max(...px) - Math.min(...px) < 16) return null;
  let bits = 0n;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) bits = (bits << 1n) | (px[y * 9 + x]! > px[y * 9 + x + 1]! ? 1n : 0n);
  }
  return bits.toString(16).padStart(16, '0');
}

export function samePicture(a: string, b: string): boolean {
  return bitsApart(halves(a), halves(b)) <= SAME_PICTURE;
}

type Halves = [number, number];
const halves = (fingerprint: string): Halves => [parseInt(fingerprint.slice(0, 8), 16), parseInt(fingerprint.slice(8), 16)];
const bitsApart = (a: Halves, b: Halves) => bitsSet(a[0] ^ b[0]) + bitsSet(a[1] ^ b[1]);

/** Adds them up in pairs, then in fours, then in eights. A loop over the bits takes several times as long. */
function bitsSet(n: number): number {
  n -= (n >>> 1) & 0x55555555;
  n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
  return Math.imul((n + (n >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

/**
 * Finds the same picture among thousands. Fingerprints at most seven bits apart have at least one
 * of eight parts in common, so only those are compared.
 */
export class PictureIndex<T> {
  /** By the number of the part and its eight bits. */
  private readonly parts: { bits: Halves; value: T }[][] = Array.from({ length: 8 * 256 }, () => []);

  add(fingerprint: string, value: T): void {
    const bits = halves(fingerprint);
    for (let n = 0; n < 8; n++) this.parts[place(bits, n)]!.push({ bits, value });
  }

  /** Everything added with the same picture, each once. */
  find(fingerprint: string): Set<T> {
    const bits = halves(fingerprint);
    const found = new Set<T>();
    for (let n = 0; n < 8; n++) {
      for (const e of this.parts[place(bits, n)]!) if (bitsApart(bits, e.bits) <= SAME_PICTURE) found.add(e.value);
    }
    return found;
  }
}

const place = (bits: Halves, n: number) => n * 256 + ((bits[n >> 2]! >>> (8 * (n & 3))) & 255);
