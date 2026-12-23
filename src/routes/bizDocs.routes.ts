import { Router, type RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { db, unwrap } from '../lib/supabase';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../lib/errors';
import { uuid } from '../lib/common';
import { authenticate } from '../middleware/auth';
import { emailEnabled, sendEmail } from '../lib/email';
import { notify } from '../services/notify';
import { canIssue, docHtml, nextNumber, newToken, publicView, shareLink, totals, type DocLine } from '../services/bizDocs';

/**
 * Quotes and invoices (migration 057) for landlords, estate managers, agents, developers and artisans. Documents only:
 * payments are arranged directly with the client and recorded here by the issuer. Clients open the share link
 * (rentcreeb.com/d/<token>) to view, print, and accept or decline a quote.
 */
const r = Router();
const U: RequestHandler[] = [authenticate];
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const LINE = z.object({ description: z.string().trim().min(1).max(200), qty: z.number().positive().max(100000), unitKobo: z.number().int().min(0).max(1e13) });
const BODY = z.object({
  kind: z.enum(['quote', 'invoice']), businessName: z.string().trim().max(120).nullable().optional(),
  clientName: z.string().trim().min(1).max(120), clientEmail: z.string().trim().email().max(200).nullable().optional().or(z.literal('').transform(() => null)),
  clientPhone: z.string().trim().max(30).nullable().optional(), clientAddress: z.string().trim().max(300).nullable().optional(),
  lines: z.array(LINE).min(1).max(50), discountKobo: z.number().int().min(0).max(1e13).default(0), vatPct: z.number().min(0).max(100).default(0),
  issueDate: day.optional(), dueDate: day.nullable().optional(), validUntil: day.nullable().optional(),
  notes: z.string().max(2000).nullable().optional(), terms: z.string().max(2000).nullable().optional(), propertyId: uuid.nullable().optional(),
});
const mustIssuer: RequestHandler = (req, _res, next) => { if (!canIssue(req.user)) return next(forbidden('Quotes and invoices are for landlords, managers, agents, developers and artisans', 'NOT_ALLOWED')); next(); };
const A: RequestHandler[] = [authenticate, mustIssuer];
const now = () => new Date().toISOString();
const row = (b: z.infer<typeof BODY>) => ({
  kind: b.kind, business_name: b.businessName ?? null, client_name: b.clientName, client_email: b.clientEmail ?? null, client_phone: b.clientPhone ?? null, client_address: b.clientAddress ?? null,
  lines: b.lines as DocLine[], vat_pct: b.vatPct, ...totals(b.lines, b.discountKobo, b.vatPct),
  issue_date: b.issueDate ?? new Date().toISOString().slice(0, 10), due_date: b.kind === 'invoice' ? b.dueDate ?? null : null, valid_until: b.kind === 'quote' ? b.validUntil ?? null : null,
  notes: b.notes ?? null, terms: b.terms ?? null, property_id: b.propertyId ?? null,
});
async function mine(userId: string, id: string) {
  const { data, error } = await db.from('biz_documents').select('*').eq('id', uuid.parse(id)).eq('issuer_id', userId).maybeSingle();
  if (error && ['42P01', 'PGRST205'].includes(error.code)) throw new HttpError(503, 'Quotes and invoices are being set up. Try again shortly.', 'NOT_READY');
  if (!data) throw notFound('Document not found');
  return data;
}
/** Insert with the next number; retries if two documents grab the same number at once. */
async function insertDoc(userId: string, kind: 'quote' | 'invoice', fields: Record<string, unknown>) {
  for (let i = 0; i < 4; i++) {
    const number = await nextNumber(userId, kind);
    const { data, error } = await db.from('biz_documents').insert({ ...fields, kind, issuer_id: userId, number, public_token: newToken() }).select().single();
    if (!error) return data;
    if (['42P01', 'PGRST205'].includes(error.code)) throw new HttpError(503, 'Quotes and invoices are being set up. Try again shortly.', 'NOT_READY');
    if (error.code !== '23505') throw error;
  }
  throw conflict('Could not number this document. Try again.');
}
const withLink = (d: any) => ({ ...d, shareUrl: shareLink(d.public_token) });

r.get('/', ...A, async (req, res) => {
  const q = z.object({ kind: z.enum(['quote', 'invoice']).optional(), status: z.string().max(20).optional() }).parse(req.query);
  let s = db.from('biz_documents').select('id, kind, number, status, client_name, total_kobo, paid_kobo, issue_date, due_date, valid_until, public_token, created_at').eq('issuer_id', req.user.id).order('created_at', { ascending: false }).limit(300);
  if (q.kind) s = s.eq('kind', q.kind);
  if (q.status) s = s.eq('status', q.status);
  const { data, error } = await s;
  if (error && !['42P01', 'PGRST205'].includes(error.code)) throw error;
  const today = new Date().toISOString().slice(0, 10);
  const list = (data ?? []).map((d: any) => ({ ...withLink(d), overdue: d.kind === 'invoice' && ['sent', 'partially_paid'].includes(d.status) && !!d.due_date && d.due_date < today }));
  const sum = (f: (d: any) => boolean, k = 'total_kobo') => list.filter(f).reduce((s2: number, d: any) => s2 + Number(d[k]) - (k === 'total_kobo' && d.paid_kobo ? Number(d.paid_kobo) : 0), 0);
  res.json({ documents: list, summary: { outstandingKobo: sum((d) => d.kind === 'invoice' && ['sent', 'partially_paid'].includes(d.status)), overdueKobo: sum((d) => d.overdue),
    openQuotes: list.filter((d: any) => d.kind === 'quote' && d.status === 'sent').length } });
});
r.post('/', ...A, async (req, res) => {
  const b = BODY.parse(req.body);
  if (b.kind === 'invoice' && b.dueDate && b.issueDate && b.dueDate < b.issueDate) throw badRequest('The due date is before the invoice date');
  const d = await insertDoc(req.user.id, b.kind, row(b));
  res.status(201).json({ document: withLink(d) });
});
r.get('/:id', ...A, async (req, res) => { res.json({ document: withLink(await mine(req.user.id, String(req.params.id))) }); });
r.patch('/:id', ...A, async (req, res) => {
  const d = await mine(req.user.id, String(req.params.id));
  if (d.status !== 'draft') throw badRequest('Only drafts can be edited. Void it and send a new one instead.', 'NOT_DRAFT');
  const b = BODY.parse({ ...req.body, kind: d.kind });
  const upd = unwrap(await db.from('biz_documents').update({ ...row(b), updated_at: now() }).eq('id', d.id).eq('status', 'draft').select().single());
  res.json({ document: withLink(upd) });
});
r.delete('/:id', ...A, async (req, res) => {
  const d = await mine(req.user.id, String(req.params.id));
  if (d.status !== 'draft') throw badRequest('Only drafts can be deleted. Void a sent document instead.', 'NOT_DRAFT');
  await db.from('biz_documents').delete().eq('id', d.id).eq('status', 'draft');
  res.status(204).end();
});
/** Marks it sent (drafts) and, when asked, emails the client the link. Returns the share link. */
r.post('/:id/send', ...A, async (req, res) => {
  const { email } = z.object({ email: z.boolean().default(false) }).parse(req.body ?? {});
  const d = await mine(req.user.id, String(req.params.id));
  if (d.status === 'void') throw badRequest('This document is void');
  const upd = d.status === 'draft' ? unwrap(await db.from('biz_documents').update({ status: 'sent', sent_at: now(), updated_at: now() }).eq('id', d.id).select().single()) : d;
  let emailed = false;
  if (email) {
    if (!d.client_email) throw badRequest('Add the client’s email first');
    if (!emailEnabled()) throw badRequest('Email isn’t switched on yet. Share the link instead.', 'NOT_CONFIGURED');
    const from = d.business_name || [req.user.first_name, req.user.last_name].filter(Boolean).join(' ') || 'A RentCreeb user';
    const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
    const what = d.kind === 'quote' ? 'a quotation' : 'an invoice';
    await sendEmail(d.client_email, `${from} sent you ${what} (${d.number})`,
      `<p>Hello ${esc(d.client_name)},</p><p>${esc(from)} sent you ${what} for <b>₦${(Number(d.total_kobo) / 100).toLocaleString('en-NG', { minimumFractionDigits: 2 })}</b>.</p>` +
      `<p><a href="${esc(shareLink(d.public_token))}" style="background:#2E62FF;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600">View ${d.kind === 'quote' ? 'quotation' : 'invoice'}</a></p>` +
      `<p style="color:#888;font-size:12px">Payment is arranged directly with ${esc(from)}; RentCreeb does not collect payment for this document.</p>`,
      // From the billing address under the issuer's name; the client's reply goes to the issuer.
      { key: 'email.bizdoc', sender: 'billing', fromName: `${from.replace(/rent\s*creeb/gi, '').replace(/[^\p{L}\p{N} &'.,-]/gu, '').trim().slice(0, 50) || 'A business'} via RentCreeb`, ...(req.user.email ? { replyTo: req.user.email } : {}) });
    emailed = true;
  }
  res.json({ document: withLink(upd), shareUrl: shareLink(d.public_token), emailed });
});
/** Issuer updates: payment received, accepted/declined on the client's behalf, or void. */
r.post('/:id/status', ...A, async (req, res) => {
  const b = z.object({ status: z.enum(['accepted', 'declined', 'paid', 'partially_paid', 'void', 'sent']), paidKobo: z.number().int().min(0).max(1e13).optional(),
    method: z.enum(['bank_transfer', 'cash', 'pos', 'cheque', 'other']).optional(), reference: z.string().trim().max(120).optional() }).parse(req.body);
  const d = await mine(req.user.id, String(req.params.id));
  if (d.status === 'void') throw badRequest('This document is void');
  if (['accepted', 'declined'].includes(b.status) && d.kind !== 'quote') throw badRequest('Only quotes are accepted or declined');
  if (['paid', 'partially_paid'].includes(b.status) && d.kind !== 'invoice') throw badRequest('Record payments on invoices');
  const patch: Record<string, unknown> = { status: b.status, updated_at: now() };
  if (b.status === 'paid') Object.assign(patch, { paid_kobo: d.total_kobo, paid_at: now(), payment_method: b.method ?? d.payment_method ?? null, payment_ref: b.reference ?? d.payment_ref ?? null });
  if (b.status === 'partially_paid') {
    const paid = Math.min(Number(b.paidKobo ?? 0), Number(d.total_kobo));
    if (!(paid > 0)) throw badRequest('Enter the amount received');
    Object.assign(patch, { paid_kobo: paid, status: paid >= Number(d.total_kobo) ? 'paid' : 'partially_paid', paid_at: paid >= Number(d.total_kobo) ? now() : null, payment_method: b.method ?? null, payment_ref: b.reference ?? null });
  }
  if (['accepted', 'declined'].includes(b.status)) Object.assign(patch, { decided_at: now(), decided_by_name: 'Recorded by the issuer' });
  if (b.status === 'sent' && d.status === 'draft') patch.sent_at = now();
  res.json({ document: withLink(unwrap(await db.from('biz_documents').update(patch).eq('id', d.id).select().single())) });
});
/** A new draft invoice from a quote (same client and lines). */
r.post('/:id/convert', ...A, async (req, res) => {
  const d = await mine(req.user.id, String(req.params.id));
  if (d.kind !== 'quote') throw badRequest('Only a quote can become an invoice');
  if (['declined', 'void'].includes(d.status)) throw badRequest('This quote was declined or voided');
  const { data: existing } = await db.from('biz_documents').select('id').eq('from_quote_id', d.id).neq('status', 'void').maybeSingle();
  if (existing) throw conflict('An invoice was already made from this quote', 'ALREADY_CONVERTED');
  const copy = { business_name: d.business_name, client_name: d.client_name, client_email: d.client_email, client_phone: d.client_phone, client_address: d.client_address, client_user_id: d.client_user_id,
    lines: d.lines, discount_kobo: d.discount_kobo, vat_pct: d.vat_pct, subtotal_kobo: d.subtotal_kobo, vat_kobo: d.vat_kobo, total_kobo: d.total_kobo, notes: d.notes, terms: d.terms, property_id: d.property_id, from_quote_id: d.id,
    due_date: new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10) };
  res.status(201).json({ document: withLink(await insertDoc(req.user.id, 'invoice', copy)) });
});
r.post('/:id/duplicate', ...A, async (req, res) => {
  const d = await mine(req.user.id, String(req.params.id));
  const copy = { business_name: d.business_name, client_name: d.client_name, client_email: d.client_email, client_phone: d.client_phone, client_address: d.client_address,
    lines: d.lines, discount_kobo: d.discount_kobo, vat_pct: d.vat_pct, subtotal_kobo: d.subtotal_kobo, vat_kobo: d.vat_kobo, total_kobo: d.total_kobo, notes: d.notes, terms: d.terms, property_id: d.property_id };
  res.status(201).json({ document: withLink(await insertDoc(req.user.id, d.kind, copy)) });
});
/** Printable copy for the issuer (opens in the app's document viewer and saves as PDF). */
r.get('/:id/html', ...A, async (req, res) => {
  const d = await mine(req.user.id, String(req.params.id));
  const { data: issuer } = await db.from('profiles').select('first_name, last_name, email, phone, nin_verified').eq('id', d.issuer_id).maybeSingle();
  res.set('Content-Type', 'text/html; charset=utf-8').set('Cache-Control', 'no-store').send(docHtml(publicView(d, issuer)));
});

// ───────── Client view (public, by private token) ─────────
const publicLimit = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false });
const TOKEN = z.string().regex(/^[A-Za-z0-9_-]{20,40}$/);
async function byToken(t: string) {
  const { data, error } = await db.from('biz_documents').select('*').eq('public_token', TOKEN.parse(t)).maybeSingle();
  if (error && ['42P01', 'PGRST205'].includes(error.code)) throw new HttpError(503, 'This document is temporarily unavailable', 'NOT_READY');
  if (!data || data.status === 'draft') throw notFound('Document not found');
  return data;
}
r.get('/public/:token', publicLimit, async (req, res) => {
  const d = await byToken(String(req.params.token));
  if (!d.viewed_at) void db.from('biz_documents').update({ viewed_at: now() }).eq('id', d.id).then(() => null, () => null);
  const { data: issuer } = await db.from('profiles').select('first_name, last_name, email, phone, nin_verified').eq('id', d.issuer_id).maybeSingle();
  res.set('Cache-Control', 'no-store').json({ document: publicView(d, issuer) });
});
r.get('/public/:token/html', publicLimit, async (req, res) => {
  const d = await byToken(String(req.params.token));
  const { data: issuer } = await db.from('profiles').select('first_name, last_name, email, phone, nin_verified').eq('id', d.issuer_id).maybeSingle();
  res.set('Content-Type', 'text/html; charset=utf-8').set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex').send(docHtml(publicView(d, issuer)));
});
r.post('/public/:token/respond', publicLimit, async (req, res) => {
  const b = z.object({ decision: z.enum(['accept', 'decline']), name: z.string().trim().min(2).max(120) }).parse(req.body);
  const d = await byToken(String(req.params.token));
  const v = publicView(d, null);
  if (!v.canRespond) throw badRequest(v.expired ? 'This quote has expired. Ask for a new one.' : 'This quote can no longer be answered', 'CLOSED');
  const status = b.decision === 'accept' ? 'accepted' : 'declined';
  const { data: upd } = await db.from('biz_documents').update({ status, decided_at: now(), decided_by_name: b.name, updated_at: now() }).eq('id', d.id).eq('status', 'sent').select('id').maybeSingle();
  if (!upd) throw conflict('This quote was already answered');
  void notify(d.issuer_id, 'announcement', `Quote ${d.number} ${status}`, `${b.name} ${status} your quote for ₦${(Number(d.total_kobo) / 100).toLocaleString('en-NG')}.`, { documentId: d.id });
  res.json({ ok: true, status });
});

export default r;
