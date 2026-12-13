import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { authenticate, requirePhoneVerified } from '../middleware/auth';
import { badRequest } from '../lib/errors';
import { uploadToBunny } from '../lib/bunny';
import { processImage } from '../services/imageProcessing';

const r = Router();
r.use(authenticate, requirePhoneVerified);

const PUBLIC_FOLDERS = ['avatars', 'properties', 'maintenance', 'jobs', 'portfolio', 'chat', 'reports'] as const;
const PRIVATE_FOLDERS = ['artisan-docs', 'property-docs', 'chat-files', 'user-docs'] as const;
const ALLOWED = /^(image\/(jpeg|png|webp|heic|heif)|video\/(mp4|quicktime)|application\/pdf)$/;
/** Extra document types accepted only in private folders (chat files, personal documents). */
const OFFICE = /^(application\/(msword|vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet)|vnd\.ms-excel)|text\/plain)$/;
// Android pickers sometimes send image/jpg or a bare type; normalise from the extension when needed.
const EXT: Record<string, string> = { doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', txt: 'text/plain', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif', mp4: 'video/mp4', mov: 'video/quicktime', pdf: 'application/pdf' };
const mimeOf = (f: Express.Multer.File) => { const m = f.mimetype === 'image/jpg' ? 'image/jpeg' : f.mimetype; return ALLOWED.test(m) || OFFICE.test(m) ? m : EXT[f.originalname.split('.').pop()?.toLowerCase() ?? ''] ?? m; };

/**
 * What the bytes actually are. The declared type and the file name come from the client and can't be trusted: a file
 * called x.html sent as "image/png" would otherwise be stored as-is, and the CDN serves files by extension.
 */
export function sniff(b: Buffer): string | null {
  const at = (i: number, s: string) => b.subarray(i, i + s.length).toString('latin1') === s;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (at(0, '\x89PNG')) return 'image/png';
  if (at(0, 'RIFF') && at(8, 'WEBP')) return 'image/webp';
  if (at(4, 'ftyp')) {
    const brand = b.subarray(8, 12).toString('latin1');
    if (/^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(brand)) return 'image/heic';
    if (brand === 'qt  ') return 'video/quicktime';
    return 'video/mp4'; // isom, mp41, mp42, avc1, M4V, 3gp…
  }
  if (at(0, '%PDF-')) return 'application/pdf';
  if (at(0, 'PK\x03\x04')) return 'zip'; // docx / xlsx
  if (b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0) return 'ole'; // doc / xls
  return null;
}
/** The declared type is accepted only when the content agrees with it. */
export function contentMatches(declared: string, b: Buffer) {
  const got = sniff(b);
  if (declared === 'image/heif') return got === 'image/heic';
  if (declared.startsWith('video/')) return got === 'video/mp4' || got === 'video/quicktime';
  if (/officedocument/.test(declared)) return got === 'zip';
  if (declared === 'application/msword' || declared === 'application/vnd.ms-excel') return got === 'ole';
  if (declared === 'text/plain') return !b.subarray(0, 4096).includes(0) && !/<\s*(script|html|svg|iframe)/i.test(b.subarray(0, 4096).toString('utf8'));
  return got === declared;
}
/** The stored extension comes from the verified type, never from the client's file name. */
const EXT_OF: Record<string, string> = Object.fromEntries(Object.entries(EXT).filter(([e]) => !['jpeg'].includes(e)).map(([e, m]) => [m, e]));
export const storedName = (original: string, mime: string) =>
  `${original.replace(/\.[^.]*$/, '').replace(/[^\w\- ]+/g, '').trim().slice(0, 80) || 'file'}.${EXT_OF[mime] ?? 'bin'}`;

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024, files: 10 } });

/**
 * POST /uploads?folder=properties   (multipart, field "files", up to 10)
 * Public folders return CDN urls. `artisan-docs` goes to the private zone and returns only a storage path.
 * Optional image processing (public folders only): `optimize=1` → WebP, max 1080px; `watermark=1` → RentCreeb
 * watermark (properties folder). The website sends both for listing photos; the app sends neither (unchanged).
 */
const flag = z.preprocess((v) => v === '1' || v === 'true', z.boolean()).default(false);
r.post('/', upload.array('files', 10), async (req, res) => {
  const { folder, optimize, watermark } = z.object({ folder: z.enum([...PUBLIC_FOLDERS, ...PRIVATE_FOLDERS]), optimize: flag, watermark: flag }).parse(req.query);
  const files = (req.files as Express.Multer.File[]) ?? [];
  if (!files.length) throw badRequest('No files uploaded');
  const isPrivate = (PRIVATE_FOLDERS as readonly string[]).includes(folder);
  for (const f of files) {
    f.mimetype = mimeOf(f);
    if (!ALLOWED.test(f.mimetype) && !(isPrivate && OFFICE.test(f.mimetype))) throw badRequest(`Unsupported file type: ${f.mimetype}`, 'BAD_FILE_TYPE');
    if (!contentMatches(f.mimetype, f.buffer)) throw badRequest(`${f.originalname} is not a valid ${f.mimetype.split('/')[1]} file`, 'BAD_FILE_CONTENT');
  }
  if (!isPrivate && files.some((f) => f.mimetype === 'application/pdf') && folder !== 'chat') throw badRequest('PDFs are not allowed here');

  const out = await Promise.all(files.map(async (f) => {
    const p = isPrivate ? { buffer: f.buffer, mime: f.mimetype, ext: null } : await processImage(f.buffer, f.mimetype, { optimize, watermark: watermark && folder === 'properties' }).catch(() => { throw badRequest(`Could not read the image ${f.originalname}`, 'BAD_IMAGE'); });
    const name = storedName(f.originalname, p.mime);
    const { url, path } = await uploadToBunny(p.buffer, `${folder}/${req.user.id}`, name, isPrivate, p.mime);
    return { url, path, name, size: p.buffer.length, type: p.mime.startsWith('video') ? 'video' : p.mime.startsWith('image') ? 'image' : 'document', mime: p.mime };
  }));
  res.status(201).json({ files: out });
});

export default r;
