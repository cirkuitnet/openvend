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
  let different = 0;
  for (let diff = BigInt(`0x${a}`) ^ BigInt(`0x${b}`); diff; diff &= diff - 1n) {
    if (++different > SAME_PICTURE) return false;
  }
  return true;
}
