import sharp from 'sharp';
import { AiError } from './models.js';

/** Enough to read a label. Larger only costs more. */
const MAX_SIDE = 1280;

/** A small JPEG for a model. Leaves behind what phones add to a photo, like where it was taken. */
export async function photoForModel(body: Buffer): Promise<Buffer> {
  try {
    return await sharp(body)
      .rotate() // As the camera was held. That note is left behind too.
      .resize(MAX_SIDE, MAX_SIDE, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 82 })
      .toBuffer();
  } catch (err) {
    throw new AiError('The AI can’t use this photo. Save it as a JPEG and add it again.', { cause: err });
  }
}

/** A plain red picture, to find out whether a model sees photos. */
export function redSquare(): Promise<Buffer> {
  return sharp({ create: { width: 256, height: 256, channels: 3, background: '#e01010' } }).jpeg().toBuffer();
}
