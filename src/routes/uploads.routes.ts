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
  for (const f of files) { f.mimetype = mimeOf(f); if (!ALLOWED.test(f.mimetype) && !(isPrivate && OFFICE.test(f.mimetype))) throw badRequest(`Unsupported file type: ${f.mimetype}`, 'BAD_FILE_TYPE'); }
  if (!isPrivate && files.some((f) => f.mimetype === 'application/pdf') && folder !== 'chat') throw badRequest('PDFs are not allowed here');

  const out = await Promise.all(files.map(async (f) => {
    const p = isPrivate ? { buffer: f.buffer, mime: f.mimetype, ext: null } : await processImage(f.buffer, f.mimetype, { optimize, watermark: watermark && folder === 'properties' }).catch(() => { throw badRequest(`Could not read the image ${f.originalname}`, 'BAD_IMAGE'); });
    const name = p.ext ? f.originalname.replace(/\.[^.]+$/, '') + '.' + p.ext : f.originalname;
    const { url, path } = await uploadToBunny(p.buffer, `${folder}/${req.user.id}`, name, isPrivate, p.mime);
    return { url, path, name, size: p.buffer.length, type: p.mime.startsWith('video') ? 'video' : p.mime.startsWith('image') ? 'image' : 'document', mime: p.mime };
  }));
  res.status(201).json({ files: out });
});

export default r;
