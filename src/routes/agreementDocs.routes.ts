import { Router, type RequestHandler, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import PDFDocument from 'pdfkit';
import { z } from 'zod';
import { db, dbError, unwrap } from '../lib/supabase';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../lib/errors';
import { fullName, uuid } from '../lib/common';
import { authenticate } from '../middleware/auth';
import { emailEnabled, sendEmail } from '../lib/email';
import { sendSms } from '../lib/sms';
import { env } from '../config/env';
import { notify } from '../services/notify';
import { newToken } from '../services/bizDocs';
import { clausesFor, fillClauses, type Clause } from '../services/agreementTemplates';
import { noticeHash } from '../services/tenancyNotices';
import { loadSubject, shortletValues, SUBJECT_TYPES, type SubjectType } from '../services/agreementDocs';

/**
 * Agreement documents on records of other flows (migration 065), mounted on /agreements/docs:
 * management agreements, letters of offer, developer reservations and sales, commission and collaboration agreements,
 * maintenance contracts, listing owner mandates and short-let booking terms. Same steps for all:
 *   POST /          create a draft from the issuer's template, filled in from the record
 *   PATCH /:id      issuer edits the wording (draft or after a decline)
 *   POST /:id/send  issuer signs (if a party) and sends; others are notified, people without an account get a link
 *   POST /:id/sign  a party with an account signs in the app; signed when everyone has
 *   public /public/:token(/sign|/decline) for parties without an account (rentcreeb.com/s/<token>)
 */
const r = Router();
const A: RequestHandler[] = [authenticate];
const now = () => new Date().toISOString();
const TYPE = z.enum(SUBJECT_TYPES as [SubjectType, ...SubjectType[]]);
const CLAUSES = z.array(z.object({ heading: z.string().trim().min(1).max(200), body: z.string().trim().min(1).max(6000) })).min(1).max(60);
const notReady = (error: any) => error && ['42P01', 'PGRST205'].includes(error.code);
const NOT_READY = () => new HttpError(503, 'Agreements are being set up. Try again shortly.', 'NOT_READY');
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
export const signLink = (token: string) => `${env.WEB_BASE_URL}/s/${token}`;

async function docWithSigners(id: string) {
  const { data, error } = await db.from('agreement_documents').select('*, agreement_signers(*)').eq('id', uuid.parse(id)).maybeSingle();
  if (notReady(error)) throw NOT_READY();
  if (!data) throw notFound('Agreement not found');
  (data as any).agreement_signers = ((data as any).agreement_signers ?? []).sort((a: any, b: any) => a.position - b.position);
  return data as any;
}
/** The document plus what this user may do with it. Signers see it once sent; issuers and members of the record always. */
async function access(id: string, userId: string) {
  const d = await docWithSigners(id);
  const signers: any[] = d.agreement_signers;
  const mySigner = signers.find((s) => s.user_id === userId) ?? null;
  const issuer = d.issuer_id === userId;
  let member = issuer || !!mySigner;
  if (!member) { try { member = (await loadSubject(d.subject_type, d.subject_id)).members.includes(userId); } catch { member = false; } }
  if (!member || (!issuer && d.status === 'draft')) throw notFound('Agreement not found');
  return { d, signers, mySigner, issuer };
}
const view = (d: any, userId: string) => ({
  ...d, agreement_signers: undefined,
  signers: (d.agreement_signers ?? []).map((s: any) => ({
    id: s.id, label: s.label, name: s.name, userId: s.user_id, external: !s.user_id, signature: s.signature, signedAt: s.signed_at, viewedAt: s.viewed_at,
    // Only the issuer may pass the private link on.
    shareUrl: d.issuer_id === userId && !s.user_id && s.public_token && d.status === 'sent' ? signLink(s.public_token) : null,
  })),
  isIssuer: d.issuer_id === userId,
  canSign: d.status === 'sent' && (d.agreement_signers ?? []).some((s: any) => s.user_id === userId && !s.signed_at),
});

// ───────── Short-let terms a guest reads before booking (no document yet) ─────────
r.get('/shortlet-terms/:propertyId', ...A, async (req, res) => {
  const { data: p } = await db.from('properties').select('id, owner_id').eq('id', uuid.parse(req.params.propertyId)).maybeSingle();
  if (!p) throw notFound('Listing not found');
  const tpl = await clausesFor(p.owner_id, 'shortlet_house_rules');
  res.json({ title: tpl.title, clauses: fillClauses(tpl.clauses, { ...(await shortletValues(p.id)), guest_name: fullName(req.user) || 'The Guest' }) });
});

// ───────── List / create ─────────
r.get('/', ...A, async (req, res) => {
  const q = z.object({ subjectType: TYPE, subjectId: uuid }).parse(req.query);
  const s = await loadSubject(q.subjectType, q.subjectId);
  if (!s.members.includes(req.user.id)) throw notFound('Not found');
  const { data, error } = await db.from('agreement_documents').select('*, agreement_signers(*)').eq('subject_type', s.type).eq('subject_id', s.id).order('created_at', { ascending: false });
  const docs = notReady(error) ? [] : (data ?? []);
  if (error && !notReady(error)) throw dbError(error);
  const issuer = s.issuers.includes(req.user.id);
  res.json({
    docs: docs.filter((d: any) => issuer || d.issuer_id === req.user.id || d.status !== 'draft').map((d: any) => { d.agreement_signers = (d.agreement_signers ?? []).sort((a: any, b: any) => a.position - b.position); return view(d, req.user.id); }),
    canCreate: issuer && s.type !== 'shortlet_booking', needsParty: !!s.needsParty, templateKey: s.templateKey, label: s.label,
  });
});
r.post('/', ...A, async (req, res) => {
  const b = z.object({ subjectType: TYPE, subjectId: uuid, party: z.object({ name: z.string().trim().min(2).max(120), phone: z.string().trim().max(30).optional(), email: z.string().trim().email().max(200).optional().or(z.literal('').transform(() => undefined)) }).optional() }).parse(req.body);
  if (b.subjectType === 'shortlet_booking') throw badRequest('Short-let terms are recorded when the guest books');
  const s = await loadSubject(b.subjectType, b.subjectId);
  if (!s.issuers.includes(req.user.id)) throw forbidden('You can’t prepare this agreement');
  const { data: live, error: liveErr } = await db.from('agreement_documents').select('id, status, version').eq('subject_type', s.type).eq('subject_id', s.id).neq('status', 'void').order('created_at', { ascending: false });
  if (notReady(liveErr)) throw NOT_READY();
  if ((live ?? []).some((d: any) => ['draft', 'sent', 'declined'].includes(d.status))) throw conflict('There is already an agreement in progress here. Open it, or withdraw it first.', 'IN_PROGRESS');
  const parties = await s.parties(req.user.id, b.party);
  const tpl = await clausesFor(req.user.id, s.templateKey);
  const fields = await s.values(req.user.id, b.party);
  const clauses = fillClauses(tpl.clauses, fields);
  const version = Math.max(0, ...(live ?? []).map((d: any) => Number(d.version))) + 1;
  // A new signed version replaces the old one.
  if ((live ?? []).length) await db.from('agreement_documents').update({ status: 'void', updated_at: now() }).eq('subject_type', s.type).eq('subject_id', s.id).eq('status', 'signed');
  const doc = unwrap(await db.from('agreement_documents').insert({ subject_type: s.type, subject_id: s.id, template_key: s.templateKey, issuer_id: req.user.id, title: tpl.title, fields, clauses, version }).select().single());
  const ins = await db.from('agreement_signers').insert(parties.map((p, i) => ({ document_id: doc.id, position: i, label: p.label, user_id: p.userId ?? null, name: p.name, phone: p.phone ?? null, email: p.email ?? null })));
  if (ins.error) throw dbError(ins.error);
  res.status(201).json({ doc: view(await docWithSigners(doc.id), req.user.id) });
});

r.get('/:id', ...A, async (req, res) => {
  const { d } = await access(String(req.params.id), req.user.id);
  res.json({ doc: view(d, req.user.id), hashOk: !d.content_hash || d.content_hash === noticeHash(d.fields, d.clauses) });
});
r.patch('/:id', ...A, async (req, res) => {
  const { d, issuer } = await access(String(req.params.id), req.user.id);
  if (!issuer) throw forbidden('Only the person who prepared it can edit it');
  if (!['draft', 'declined'].includes(d.status)) throw badRequest('A sent or signed agreement cannot be edited. Withdraw it and start a new one.', 'LOCKED');
  const b = z.object({ title: z.string().trim().min(2).max(140).optional(), clauses: CLAUSES.optional() }).parse(req.body);
  unwrap(await db.from('agreement_documents').update({ ...b, status: 'draft', declined_reason: null, declined_by: null, updated_at: now() }).eq('id', d.id).select('id').single());
  res.json({ doc: view(await docWithSigners(d.id), req.user.id) });
});

/** Issuer signs (when a party) and sends. Everyone's earlier signatures are cleared: they sign this exact text. */
r.post('/:id/send', ...A, async (req, res) => {
  const { d, issuer, mySigner } = await access(String(req.params.id), req.user.id);
  if (!issuer) throw forbidden('Only the person who prepared it can send it');
  if (!['draft', 'declined', 'sent'].includes(d.status)) throw badRequest('This agreement can no longer be sent', 'BAD_STATE');
  const b = z.object({ signature: z.string().trim().min(2).max(120).optional() }).parse(req.body ?? {});
  if (mySigner && !b.signature && !mySigner.signed_at) throw badRequest('Type your name to sign', 'SIGNATURE_REQUIRED');
  const hash = noticeHash(d.fields, d.clauses); const at = now();
  if (d.status !== 'sent') await db.from('agreement_signers').update({ signature: null, signed_at: null, sign_meta: null }).eq('document_id', d.id);
  if (mySigner && b.signature) await db.from('agreement_signers').update({ signature: b.signature, signed_at: at, sign_meta: { ip: req.ip, userAgent: String(req.headers['user-agent'] ?? '').slice(0, 200), hash, method: 'in_app' } }).eq('id', mySigner.id);
  await db.from('agreement_documents').update({ status: 'sent', content_hash: hash, sent_at: at, declined_reason: null, declined_by: null, updated_at: at }).eq('id', d.id);
  const from = fullName(req.user) || 'A RentCreeb user';
  const sent: string[] = [];
  for (const s of d.agreement_signers as any[]) {
    if (s.id === mySigner?.id) continue;
    if (s.user_id) { await notify(s.user_id, 'lease_agreement', 'Agreement to sign', `${from} sent you ${d.title} to read and sign in the app.`, { agreementDocId: d.id, subjectType: d.subject_type, subjectId: d.subject_id }); sent.push(s.name); continue; }
    const token = s.public_token ?? newToken();
    if (!s.public_token) await db.from('agreement_signers').update({ public_token: token }).eq('id', s.id);
    const link = signLink(token);
    let reached = false;
    if (s.phone) reached = (await sendSms(s.phone, `RentCreeb: ${from} asks you to read and sign "${d.title}". Open: ${link}`).catch(() => null))?.ok ?? false;
    if (s.email && emailEnabled()) reached = (await sendEmail(s.email, `${from} sent you an agreement to sign`, `<p>Hello ${esc(s.name)},</p><p>${esc(from)} asks you to read and sign <b>${esc(d.title)}</b>.</p><p><a href="${esc(link)}" style="background:#2E62FF;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600">Read and sign</a></p><p style="color:#666;font-size:12px">Only sign if you agree to the terms. RentCreeb never asks you to pay to sign.</p>`, { key: 'email.agreement_signer' }).catch(() => false)) || reached;
    if (reached) sent.push(s.name);
  }
  await finishIfSigned(d.id);
  res.json({ doc: view(await docWithSigners(d.id), req.user.id), notified: sent });
});

/** Marks the document signed once every party has, and runs the flow's own follow-up. */
async function finishIfSigned(id: string) {
  const d = await docWithSigners(id);
  if (d.status !== 'sent' || !(d.agreement_signers as any[]).every((s) => s.signed_at)) return d;
  const at = now();
  await db.from('agreement_documents').update({ status: 'signed', signed_at: at, updated_at: at }).eq('id', d.id).eq('status', 'sent');
  for (const s of d.agreement_signers as any[]) if (s.user_id) void notify(s.user_id, 'lease_agreement', 'Agreement signed by everyone ✅', `${d.title} is signed. Download the PDF in the app.`, { agreementDocId: d.id, subjectType: d.subject_type, subjectId: d.subject_id });
  if (!(d.agreement_signers as any[]).some((s) => s.user_id === d.issuer_id)) void notify(d.issuer_id, 'lease_agreement', 'Agreement signed ✅', `${d.title} is signed by everyone.`, { agreementDocId: d.id });
  try { const s = await loadSubject(d.subject_type, d.subject_id); await s.onSigned?.(d.id); } catch { /* the document is signed either way */ }
  return d;
}
r.post('/:id/sign', ...A, async (req, res) => {
  const b = z.object({ signature: z.string().trim().min(2).max(120), agree: z.literal(true) }).parse(req.body);
  const { d, mySigner } = await access(String(req.params.id), req.user.id);
  if (!mySigner) throw forbidden('You are not a party to this agreement');
  if (d.status !== 'sent') throw badRequest('This agreement is not waiting for signatures', 'BAD_STATE');
  if (mySigner.signed_at) throw conflict('You have already signed', 'ALREADY_SIGNED');
  if (d.content_hash !== noticeHash(d.fields, d.clauses)) throw conflict('This agreement changed after it was sent. Ask for it to be sent again.', 'CHANGED');
  await db.from('agreement_signers').update({ signature: b.signature, signed_at: now(), sign_meta: { ip: req.ip, userAgent: String(req.headers['user-agent'] ?? '').slice(0, 200), hash: d.content_hash, method: 'in_app' } }).eq('id', mySigner.id).is('signed_at', null);
  if (d.issuer_id !== req.user.id) void notify(d.issuer_id, 'lease_agreement', 'Agreement signed', `${mySigner.name} signed ${d.title}.`, { agreementDocId: d.id, subjectType: d.subject_type, subjectId: d.subject_id });
  await finishIfSigned(d.id);
  res.json({ doc: view(await docWithSigners(d.id), req.user.id) });
});
r.post('/:id/decline', ...A, async (req, res) => {
  const b = z.object({ reason: z.string().trim().min(2).max(500) }).parse(req.body);
  const { d, mySigner } = await access(String(req.params.id), req.user.id);
  if (!mySigner || d.issuer_id === req.user.id) throw forbidden();
  if (d.status !== 'sent') throw badRequest('This agreement is not waiting for signatures', 'BAD_STATE');
  await db.from('agreement_documents').update({ status: 'declined', declined_reason: b.reason, declined_by: mySigner.name, updated_at: now() }).eq('id', d.id);
  void notify(d.issuer_id, 'lease_agreement', 'Changes requested on an agreement', `${mySigner.name}: ${b.reason.slice(0, 140)}`, { agreementDocId: d.id, subjectType: d.subject_type, subjectId: d.subject_id });
  res.json({ status: 'declined' });
});
r.post('/:id/void', ...A, async (req, res) => {
  const { d, issuer } = await access(String(req.params.id), req.user.id);
  if (!issuer) throw forbidden();
  await db.from('agreement_documents').update({ status: 'void', updated_at: now() }).eq('id', d.id);
  for (const s of d.agreement_signers as any[]) if (s.user_id && s.user_id !== req.user.id && d.status !== 'draft') void notify(s.user_id, 'lease_agreement', 'Agreement withdrawn', `${d.title} was withdrawn.`, { agreementDocId: d.id });
  res.json({ status: 'void' });
});

function pdf(res: Response, d: any) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${String(d.template_key).replace(/_/g, '-')}-${String(d.id).slice(0, 8)}.pdf"`);
  const doc = new PDFDocument({ margin: 50, size: 'A4' }); doc.pipe(res);
  const t = (s: string) => s.replace(/₦\s?/g, 'NGN ');
  doc.fontSize(20).fillColor('#2E62FF').text('RentCreeb').fillColor('#000');
  doc.moveDown(0.5).fontSize(16).text(t(d.title), { align: 'center' }).moveDown(0.3);
  doc.fontSize(9).fillColor('#666').text(d.status === 'signed' ? 'Signed electronically on RentCreeb' : `Status: ${d.status}`, { align: 'center' }).fillColor('#000').moveDown(1);
  (d.clauses as Clause[]).forEach((c, i) => { doc.fontSize(11.5).text(t(`${i + 1}. ${c.heading}`)).moveDown(0.2); doc.fontSize(10.5).text(t(c.body), { align: 'justify' }).moveDown(0.7); });
  doc.moveDown(1);
  for (const s of d.agreement_signers as any[]) {
    const how = s.sign_meta?.method === 'accepted_at_booking' ? ' (accepted when booking)' : s.sign_meta?.method === 'link' ? ' (signed by link)' : '';
    doc.fontSize(10.5).fillColor('#666').text(`${s.label}: `, { continued: true }).fillColor('#000').text(s.signed_at ? `${s.signature} · signed ${new Date(s.signed_at).toLocaleString('en-NG')}${how}` : `${s.name} · not signed`).moveDown(0.5);
  }
  if (d.content_hash) doc.moveDown(0.5).fontSize(8).fillColor('#888').text(`Document fingerprint (SHA-256): ${d.content_hash}`);
  doc.moveDown(0.5).fontSize(8).fillColor('#888').text('Prepared on RentCreeb from a template. A starting point, not legal advice.');
  doc.end();
}
r.get('/:id/pdf', ...A, async (req, res) => { const { d } = await access(String(req.params.id), req.user.id); pdf(res, d); });

// ───────── Parties without an account (public, by private token) ─────────
const publicLimit = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false });
const TOKEN = z.string().regex(/^[A-Za-z0-9_-]{20,40}$/);
async function byToken(token: string) {
  const { data: s, error } = await db.from('agreement_signers').select('*').eq('public_token', TOKEN.parse(token)).maybeSingle();
  if (notReady(error)) throw NOT_READY();
  if (!s) throw notFound('Agreement not found');
  const d = await docWithSigners(s.document_id);
  if (d.status === 'draft') throw notFound('Agreement not found');
  return { s: s as any, d };
}
const publicView = (s: any, d: any) => ({
  title: d.title, status: d.status, clauses: d.clauses, you: { label: s.label, name: s.name, signedAt: s.signed_at, signature: s.signature },
  parties: (d.agreement_signers as any[]).map((x) => ({ label: x.label, name: x.name, signedAt: x.signed_at })),
  canSign: d.status === 'sent' && !s.signed_at,
});
r.get('/public/:token', publicLimit, async (req, res) => {
  const { s, d } = await byToken(String(req.params.token));
  if (!s.viewed_at) void db.from('agreement_signers').update({ viewed_at: now() }).eq('id', s.id).then(() => null, () => null);
  res.set('Cache-Control', 'no-store').json({ agreement: publicView(s, d) });
});
r.post('/public/:token/sign', publicLimit, async (req, res) => {
  const b = z.object({ name: z.string().trim().min(2).max(120), agree: z.literal(true) }).parse(req.body);
  const { s, d } = await byToken(String(req.params.token));
  if (d.status !== 'sent' || s.signed_at) throw badRequest(s.signed_at ? 'You have already signed' : 'This agreement can no longer be signed', 'CLOSED');
  if (d.content_hash !== noticeHash(d.fields, d.clauses)) throw conflict('This agreement changed after it was sent. Ask for it to be sent again.', 'CHANGED');
  await db.from('agreement_signers').update({ signature: b.name, signed_at: now(), sign_meta: { ip: req.ip, userAgent: String(req.headers['user-agent'] ?? '').slice(0, 200), hash: d.content_hash, method: 'link' } }).eq('id', s.id).is('signed_at', null);
  void notify(d.issuer_id, 'lease_agreement', 'Agreement signed', `${b.name} signed ${d.title}.`, { agreementDocId: d.id, subjectType: d.subject_type, subjectId: d.subject_id });
  const after = await finishIfSigned(d.id);
  const fresh = await docWithSigners(after.id);
  res.json({ ok: true, agreement: publicView(fresh.agreement_signers.find((x: any) => x.id === s.id), fresh) });
});
r.post('/public/:token/decline', publicLimit, async (req, res) => {
  const b = z.object({ reason: z.string().trim().max(500).optional() }).parse(req.body ?? {});
  const { s, d } = await byToken(String(req.params.token));
  if (d.status !== 'sent' || s.signed_at) throw badRequest('This agreement can no longer be answered', 'CLOSED');
  await db.from('agreement_documents').update({ status: 'declined', declined_reason: b.reason || 'Declined', declined_by: s.name, updated_at: now() }).eq('id', d.id).eq('status', 'sent');
  void notify(d.issuer_id, 'lease_agreement', 'Agreement declined', `${s.name} declined ${d.title}${b.reason ? `: ${b.reason.slice(0, 120)}` : '.'}`, { agreementDocId: d.id, subjectType: d.subject_type, subjectId: d.subject_id });
  res.json({ ok: true });
});

export default r;
