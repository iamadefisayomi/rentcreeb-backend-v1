import { Router, type RequestHandler } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { db } from '../lib/supabase';
import { badRequest } from '../lib/errors';
import { uuid } from '../lib/common';
import { authenticate } from '../middleware/auth';
import { assertKind, commit, KINDS, kindsFor, MAX_ROWS, parseFile, TEMPLATES, templateCsv, templateXlsx, undo, UNDO_HOURS, validate, type Kind } from '../services/imports';

/** Bulk spreadsheet import (migration 055): template → upload → preview with row errors → commit → undo within 24h. */
const r = Router();
const U: RequestHandler[] = [authenticate];
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });
const CTX = z.object({ propertyId: uuid.optional(), projectId: uuid.optional() });
const kindOf = (v: unknown) => z.enum(KINDS).parse(v) as Kind;

async function rowsFrom(req: any) {
  const f = req.file as Express.Multer.File | undefined;
  if (!f) throw badRequest('Attach a CSV or Excel (.xlsx) file');
  if (!/\.(csv|xlsx|txt)$/i.test(f.originalname) && !/csv|spreadsheetml|text\/plain|octet-stream/.test(f.mimetype)) throw badRequest('Upload a CSV or .xlsx file', 'BAD_FILE');
  return { rows: await parseFile(f.buffer, f.originalname), name: f.originalname.slice(0, 200) };
}

r.get('/kinds', ...U, (req, res) => {
  res.json({ kinds: kindsFor(req.user).map((k) => ({ kind: k, title: TEMPLATES[k].title, needs: TEMPLATES[k].needs ?? null,
    columns: TEMPLATES[k].cols.map((c) => ({ key: c.key, label: c.label, required: !!c.required, values: c.values ?? null, example: c.example })) })), maxRows: MAX_ROWS, undoHours: UNDO_HOURS });
});
r.get('/template/:kind', ...U, async (req, res) => {
  const kind = kindOf(req.params.kind); assertKind(req.user, kind);
  if (req.query.format === 'csv') { res.setHeader('content-type', 'text/csv; charset=utf-8'); res.setHeader('content-disposition', `attachment; filename="rentcreeb-${kind}-template.csv"`); return res.send(templateCsv(kind)); }
  res.setHeader('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'); res.setHeader('content-disposition', `attachment; filename="rentcreeb-${kind}-template.xlsx"`);
  res.send(await templateXlsx(kind));
});
r.post('/:kind/preview', ...U, upload.single('file'), async (req, res) => {
  const kind = kindOf(req.params.kind); const ctx = CTX.parse(req.body ?? {});
  const { rows } = await rowsFrom(req);
  const v = await validate(req.user, kind, rows, ctx);
  res.json({ ...v, rows: v.rows.slice(0, MAX_ROWS) });
});
r.post('/:kind/commit', ...U, upload.single('file'), async (req, res) => {
  const kind = kindOf(req.params.kind); const ctx = CTX.parse(req.body ?? {});
  const { rows, name } = await rowsFrom(req);
  res.status(201).json(await commit(req.user, kind, rows, ctx, name));
});
r.get('/jobs', ...U, async (req, res) => {
  const { data } = await db.from('import_jobs').select('id, kind, file_name, total_rows, created_rows, skipped_rows, status, errors, created_at, undone_at').eq('user_id', req.user.id).order('created_at', { ascending: false }).limit(50)
    .then((x) => x, () => ({ data: [] as any[] }));
  res.json({ jobs: (data ?? []).map((j: any) => ({ ...j, canUndo: j.status !== 'undone' && Date.now() - Date.parse(j.created_at) < UNDO_HOURS * 3600e3 })) });
});
r.post('/jobs/:id/undo', ...U, async (req, res) => { res.json(await undo(req.user, uuid.parse(req.params.id))); });

export default r;
