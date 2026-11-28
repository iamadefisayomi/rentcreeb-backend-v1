import sharp from 'sharp';

/** Optional photo processing for uploads: `optimize` converts to WebP, max 1080px wide, quality 80. */
const PROCESSABLE = /^image\/(jpeg|png|webp|heic|heif)$/;

export type ProcessOptions = { optimize?: boolean };

/** Returns the processed bytes and mime type, or the original file when it is not an image we can process. */
export async function processImage(buf: Buffer, mime: string, opts: ProcessOptions): Promise<{ buffer: Buffer; mime: string; ext: string | null }> {
  if (!PROCESSABLE.test(mime) || !opts.optimize) return { buffer: buf, mime, ext: null };
  const out = await sharp(buf).rotate().resize({ width: 1080, withoutEnlargement: true }).webp({ quality: 80 }).toBuffer();
  return { buffer: out, mime: 'image/webp', ext: 'webp' };
}
