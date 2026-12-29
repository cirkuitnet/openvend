import sharp from 'sharp';
import type { PhotoIssue } from '../db/schema.js';

export interface PhotoCheck {
  issues: PhotoIssue[];
  fingerprint: string | null;
  long_side: number | null;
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

/** How many bits a fingerprint has per side: one for each of the picture's 16 by 16 lowest frequencies. */
const FREQUENCIES = 16;
/** The picture is shrunk to this first. */
const SAMPLE = 64;
/**
 * Fingerprints this many of 256 bits apart, or fewer, show the same picture. A smaller or poorer copy
 * differs in up to 22, one with a little cut off in about 60. The closest two of 1,090 different things
 * from one shop, many on the same hanger, were 78 apart. Another photo of the same thing is as far
 * away as any other picture, so a large distance says nothing.
 */
const SAME_PICTURE = 56;

/** Look at a photo without any AI. Formats the server can't read pass without a finding. */
export async function checkPhoto(body: Buffer): Promise<PhotoCheck> {
  try {
    const image = sharp(body).rotate().flatten({ background: '#ffffff' }).greyscale();
    const { width, height } = await sharp(body).metadata();
    const { data, info } = await image
      .clone()
      .resize(SIDE, SIDE, { fit: 'inside', withoutEnlargement: true })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const small = await image.clone().resize(SAMPLE, SAMPLE, { fit: 'fill' }).raw().toBuffer();
    const issues: PhotoIssue[] = [];
    if (isDark(data)) issues.push('dark');
    if (isBlurry(data, info.width, info.height)) issues.push('blurry');
    return { issues, fingerprint: fingerprintOf(small), long_side: Math.max(width, height) };
  } catch {
    return { issues: [], fingerprint: null, long_side: null };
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

/** The cosines that turn a row of pixels into its frequencies, without the average. */
const WAVES = Array.from({ length: FREQUENCIES }, (_, f) =>
  Float64Array.from({ length: SAMPLE }, (_, x) => Math.cos(((2 * x + 1) * (f + 1) * Math.PI) / (2 * SAMPLE))),
);

/** One bit per frequency: is it stronger than half of them? The idea is that of pHash and PDQ. */
function fingerprintOf(px: Uint8Array): string | null {
  if (Math.max(...px) - Math.min(...px) < 16) return null;
  const rows = WAVES.map((wave) =>
    Float64Array.from({ length: SAMPLE }, (_, y) => {
      let sum = 0;
      for (let x = 0; x < SAMPLE; x++) sum += px[y * SAMPLE + x]! * wave[x]!;
      return sum;
    }),
  );
  const strengths = WAVES.flatMap((wave) =>
    rows.map((row) => {
      let sum = 0;
      for (let y = 0; y < SAMPLE; y++) sum += row[y]! * wave[y]!;
      return sum;
    }),
  );
  const middle = [...strengths].sort((a, b) => a - b)[strengths.length / 2]!;
  let hex = '';
  for (let n = 0; n < strengths.length; n += 4) {
    let digit = 0;
    for (let k = 0; k < 4; k++) digit = digit * 2 + (strengths[n + k]! >= middle ? 1 : 0);
    hex += digit.toString(16);
  }
  return hex;
}

export function samePicture(a: string, b: string): boolean {
  return bitsApart(words(a), words(b)) <= SAME_PICTURE;
}

/** Eight times 32 bits. */
const words = (fingerprint: string) => Int32Array.from({ length: 8 }, (_, n) => parseInt(fingerprint.slice(8 * n, 8 * n + 8), 16));

function bitsApart(a: Int32Array, b: Int32Array): number {
  let sum = 0;
  for (let n = 0; n < 8; n++) sum += bitsSet(a[n]! ^ b[n]!);
  return sum;
}

function isSame(a: Int32Array, b: Int32Array): boolean {
  let sum = 0;
  // Most are out after two or three.
  for (let n = 0; n < 8 && sum <= SAME_PICTURE; n++) sum += bitsSet(a[n]! ^ b[n]!);
  return sum <= SAME_PICTURE;
}

/** Adds them up in pairs, then in fours, then in eights. A loop over the bits takes several times as long. */
function bitsSet(n: number): number {
  n -= (n >>> 1) & 0x55555555;
  n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
  return Math.imul((n + (n >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

const PARTS = 32;

/**
 * Finds the same picture among thousands. Only those with one of 32 parts in common are
 * compared. Without one, two that are 56 bits apart would need a differing bit in every part, which
 * happens about once in a thousand times.
 */
export class PictureIndex<T> {
  /** By the number of the part and its eight bits. */
  private readonly parts: { bits: Int32Array; value: T }[][] = Array.from({ length: PARTS * 256 }, () => []);

  add(fingerprint: string, value: T): void {
    const entry = { bits: words(fingerprint), value };
    for (let n = 0; n < PARTS; n++) this.parts[place(entry.bits, n)]!.push(entry);
  }

  /** Everything added with the same picture, each once. */
  find(fingerprint: string): Set<T> {
    const bits = words(fingerprint);
    const found = new Set<T>();
    for (let n = 0; n < PARTS; n++) {
      for (const e of this.parts[place(bits, n)]!) if (isSame(bits, e.bits)) found.add(e.value);
    }
    return found;
  }
}

const place = (bits: Int32Array, n: number) => n * 256 + ((bits[n >> 2]! >>> (8 * (n & 3))) & 255);
