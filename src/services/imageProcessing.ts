import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

/**
 * Photo processing for uploads (moved here from the website so every client gets the same result).
 * - optimize: convert to WebP, max 1080px wide, quality 80.
 * - watermark: RentCreeb logo + "Posted on Rentcreeb" across the middle (property photos from the website).
 */
const LOGO = path.join(__dirname, '..', '..', 'assets', 'rentcreeb-watermark.png');
let logoBytes: Buffer | null | undefined;
const logo = () => (logoBytes === undefined ? (logoBytes = fs.existsSync(LOGO) ? fs.readFileSync(LOGO) : null) : logoBytes);

const PROCESSABLE = /^image\/(jpeg|png|webp|heic|heif)$/;

export type ProcessOptions = { watermark?: boolean; optimize?: boolean };

async function addWatermark(input: Buffer): Promise<Buffer> {
  const image = sharp(input).rotate(); // respect EXIF orientation before compositing
  const { width = 800, height = 600 } = await image.metadata();
  const mark = logo();
  if (width < 300 || height < 300 || !mark) return image.toBuffer();
  const logoLayer = await sharp(mark).resize({ width: Math.round(width * 0.35) }).ensureAlpha(0.25).png().toBuffer();
  const fontSize = Math.round(width * 0.04);
  const text = Buffer.from(
    `<svg width="${width}" height="${height}"><defs><filter id="s"><feDropShadow dx="0" dy="2" stdDeviation="3" flood-color="black" flood-opacity="0.5"/></filter></defs>` +
      `<text x="50%" y="60%" text-anchor="middle" font-size="${fontSize}" font-family="Poppins, Arial, sans-serif" fill="white" opacity="0.35" filter="url(#s)" font-weight="600">Posted on Rentcreeb</text></svg>`,
  );
  return image.composite([{ input: logoLayer, gravity: 'center' }, { input: text, top: 0, left: 0 }]).toBuffer();
}

/** Returns the processed bytes and mime type, or the original file when it is not an image we can process. */
export async function processImage(buf: Buffer, mime: string, opts: ProcessOptions): Promise<{ buffer: Buffer; mime: string; ext: string | null }> {
  if (!PROCESSABLE.test(mime) || (!opts.watermark && !opts.optimize)) return { buffer: buf, mime, ext: null };
  let out = opts.watermark ? await addWatermark(buf) : buf;
  if (opts.optimize) {
    out = await sharp(out).rotate().resize({ width: 1080, withoutEnlargement: true }).webp({ quality: 80 }).toBuffer();
    return { buffer: out, mime: 'image/webp', ext: 'webp' };
  }
  return { buffer: out, mime, ext: null };
}
