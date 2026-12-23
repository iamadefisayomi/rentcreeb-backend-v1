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
import { heldRoles } from '../services/teams';
import { newToken } from '../services/bizDocs';
import {
  clausesFor, fillClauses, longDate, placeholders, savedTemplate, templateByKey, templatesForRole, tenancyValues, type Clause,
} from '../services/agreementTemplates';
import { noticeHash, serveNotice, TENANCY_JOIN } from '../services/tenancyNotices';

/**
 * Agreement templates, guarantor undertakings and tenancy notices (migration 065), mounted on /agreements.
 *   • /templates: the standard templates for the user's role, their own edited copies, and a filled-in PDF of any of them.
 *   • Guarantor undertakings on a tenancy: prepared by the landlord (or the tenant), sent by the landlord, signed by the
 *     guarantor through a private link (rentcreeb.com/g/<token>, public routes below).
 *   • Notices on a tenancy: listed and downloaded here; served from the tenancy flows (give notice, move out) and the
 *     7-day notice to recover possession below.
 */
const r = Router();
const A: RequestHandler[] = [authenticate];
const CLAUSES = z.array(z.object({ heading: z.string().trim().min(1).max(200), body: z.string().trim().min(1).max(6000) })).min(1).max(60);
const now = () => new Date().toISOString();
const today = () => now().slice(0, 10);
const roleOf = (user: any) => heldRoles(user)[0] ?? user.role;
const notReady = (error: any) => error && ['42P01', 'PGRST205'].includes(error.code);
const NOT_READY = () => new HttpError(503, 'Agreements are being set up. Try again shortly.', 'NOT_READY');
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
export const guarantorLink = (token: string) => `${env.WEB_BASE_URL}/g/${token}`;

/** A4 PDF of a clause document with a signature block. */
function clausesPdf(res: Response, o: { filename: string; title: string; subtitle?: string; clauses: Clause[]; signatures: [string, string][]; hash?: string | null; note?: string }) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${o.filename}"`);
  const doc = new PDFDocument({ margin: 50, size: 'A4' });
  doc.pipe(res);
  doc.fontSize(20).fillColor('#2E62FF').text('RentCreeb').fillColor('#000');
  doc.moveDown(0.5).fontSize(16).text(o.title, { align: 'center' }).moveDown(0.3);
  if (o.subtitle) doc.fontSize(9).fillColor('#666').text(o.subtitle, { align: 'center' }).fillColor('#000');
  doc.moveDown(1);
  // The built-in PDF font has no ₦ glyph (receipts print NGN for the same reason).
  const pdfText = (s: string) => s.replace(/₦\s?/g, 'NGN ');
  o.clauses.forEach((c, i) => { doc.fontSize(11.5).text(pdfText(`${i + 1}. ${c.heading}`)).moveDown(0.2); doc.fontSize(10.5).text(pdfText(c.body), { align: 'justify' }).moveDown(0.7); });
  doc.moveDown(1);
  for (const [k, v] of o.signatures) doc.fontSize(10.5).fillColor('#666').text(k, { continued: true }).fillColor('#000').text(`   ${v}`).moveDown(0.6);
  if (o.hash) doc.moveDown(0.5).fontSize(8).fillColor('#888').text(`Document fingerprint (SHA-256): ${o.hash}`);
  doc.moveDown(0.5).fontSize(8).fillColor('#888').text(o.note ?? 'Prepared on RentCreeb from a standard template. A starting point, not legal advice.');
  doc.end();
}

// ═════════ Template library ═════════
r.get('/templates', ...A, async (req, res) => {
  const list = templatesForRole(roleOf(req.user));
  const { data, error } = await db.from('agreement_templates').select('template_key, title, updated_at').eq('owner_id', req.user.id);
  const mine = new Map(((error ? [] : data) ?? []).map((x: any) => [x.template_key, x]));
  res.json({
    templates: list.map((t) => ({ key: t.key, title: (mine.get(t.key) as any)?.title ?? t.title, standardTitle: t.title, summary: t.summary, category: t.category, edited: mine.has(t.key), updatedAt: (mine.get(t.key) as any)?.updated_at ?? null })),
  });
});
function mustSee(user: any, key: string) {
  const t = templateByKey(key);
  if (!t || !(t.roles as string[]).includes(roleOf(user))) throw notFound('Template not found');
  return t;
}
r.get('/templates/:key', ...A, async (req, res) => {
  const t = mustSee(req.user, String(req.params.key));
  const mine = await savedTemplate(req.user.id, t.key);
  const clauses = mine?.clauses ?? t.clauses;
  res.json({
    template: { key: t.key, title: mine?.title ?? t.title, standardTitle: t.title, summary: t.summary, category: t.category, signatories: t.signatories, edited: !!mine, updatedAt: mine?.updated_at ?? null },
    clauses, standard: t.clauses, fields: placeholders(clauses),
  });
});
/** Saves the user's own copy (replacing any earlier one). */
r.put('/templates/:key', ...A, async (req, res) => {
  const t = mustSee(req.user, String(req.params.key));
  const b = z.object({ title: z.string().trim().min(2).max(140).optional(), clauses: CLAUSES }).parse(req.body);
  const { data, error } = await db.from('agreement_templates').upsert({ owner_id: req.user.id, template_key: t.key, title: b.title ?? t.title, clauses: b.clauses, updated_at: now() }, { onConflict: 'owner_id,template_key' }).select().single();
  if (notReady(error)) throw NOT_READY();
  if (error) throw dbError(error);
  res.json({ saved: data, fields: placeholders(b.clauses) });
});
/** Back to the standard template. */
r.delete('/templates/:key', ...A, async (req, res) => {
  const t = mustSee(req.user, String(req.params.key));
  await db.from('agreement_templates').delete().eq('owner_id', req.user.id).eq('template_key', t.key);
  res.status(204).end();
});
/** The template filled in with `v` (base64url JSON of placeholder → value), as a PDF to print, sign or share. */
r.get('/templates/:key/pdf', ...A, async (req, res) => {
  const t = mustSee(req.user, String(req.params.key));
  let values: Record<string, string> = {};
  if (req.query.v) {
    try { values = z.record(z.string(), z.string().max(2000)).parse(JSON.parse(Buffer.from(String(req.query.v), 'base64url').toString('utf8'))); }
    catch { throw badRequest('Those details could not be read', 'BAD_VALUES'); }
  }
  const { title, clauses } = await clausesFor(req.user.id, t.key);
  clausesPdf(res, {
    filename: `${t.key.replace(/_/g, '-')}.pdf`, title, subtitle: `Prepared on ${longDate(today())}`, clauses: fillClauses(clauses, { date: longDate(today()), ...values }),
    signatures: t.signatories.map((s) => [s, 'Signature ______________________   Date ____________'] as [string, string]),
  });
});

// ═════════ Tenancy helpers ═════════
async function tenancyFor(id: string, userId: string) {
  const { data } = await db.from('tenancies').select(TENANCY_JOIN).eq('id', uuid.parse(id)).maybeSingle();
  if (!data) throw notFound('Tenancy not found');
  if (![(data as any).landlord_id, (data as any).tenant_id].includes(userId)) throw forbidden();
  return data as any;
}
const sideOf = (t: any, userId: string) => (t.landlord_id === userId ? 'landlord' : 'tenant') as 'landlord' | 'tenant';

// ═════════ Guarantor undertakings ═════════
const GUARANTOR = z.object({
  guarantorName: z.string().trim().min(2).max(120), guarantorPhone: z.string().trim().max(30).optional(), guarantorEmail: z.string().trim().email().max(200).optional().or(z.literal('').transform(() => undefined)),
  guarantorAddress: z.string().trim().max(300).optional(), guarantorOccupation: z.string().trim().max(120).optional(), guarantorRelationship: z.string().trim().max(80).optional(),
  liabilityCapKobo: z.number().int().min(0).max(1e13).optional(),
});
async function guarantorFor(id: string, userId: string) {
  const { data: g, error } = await db.from('guarantor_undertakings').select('*').eq('id', uuid.parse(id)).maybeSingle();
  if (notReady(error)) throw NOT_READY();
  if (!g || ![g.landlord_id, g.tenant_id].includes(userId)) throw notFound('Guarantor undertaking not found');
  return g as any;
}
const withLink = (g: any) => ({ ...g, public_token: undefined, shareUrl: g.public_token && g.status === 'sent' ? guarantorLink(g.public_token) : null });

r.get('/tenancies/:id/guarantors', ...A, async (req, res) => {
  const t = await tenancyFor(String(req.params.id), req.user.id);
  const { data, error } = await db.from('guarantor_undertakings').select('*').eq('tenancy_id', t.id).order('created_at', { ascending: false });
  if (notReady(error)) return res.json({ guarantors: [], role: sideOf(t, req.user.id) });
  if (error) throw dbError(error);
  res.json({ guarantors: (data ?? []).map(withLink), role: sideOf(t, req.user.id) });
});
/** Landlord or tenant prepares one from the landlord's template, filled in with the tenancy and guarantor details. */
r.post('/tenancies/:id/guarantors', ...A, async (req, res) => {
  const t = await tenancyFor(String(req.params.id), req.user.id);
  if (t.status === 'ended') throw badRequest('This tenancy has ended', 'BAD_STATE');
  const b = GUARANTOR.parse(req.body);
  const tpl = await clausesFor(t.landlord_id, 'guarantor_undertaking');
  const cap = b.liabilityCapKobo ?? Number(t.rent_kobo) ?? 0;
  const fields = {
    ...tenancyValues(t), guarantor_name: b.guarantorName, guarantor_phone: b.guarantorPhone ?? '', guarantor_email: b.guarantorEmail ?? '', guarantor_address: b.guarantorAddress ?? '',
    guarantor_occupation: b.guarantorOccupation ?? '', guarantor_relationship: b.guarantorRelationship ?? '', liability_cap: (cap / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 }),
  };
  const { data, error } = await db.from('guarantor_undertakings').insert({
    tenancy_id: t.id, landlord_id: t.landlord_id, tenant_id: t.tenant_id, created_by: req.user.id, title: tpl.title,
    guarantor_name: b.guarantorName, guarantor_phone: b.guarantorPhone ?? null, guarantor_email: b.guarantorEmail ?? null, guarantor_address: b.guarantorAddress ?? null,
    guarantor_occupation: b.guarantorOccupation ?? null, guarantor_relationship: b.guarantorRelationship ?? null, liability_cap_kobo: cap,
    fields, clauses: fillClauses(tpl.clauses, fields),
  }).select().single();
  if (notReady(error)) throw NOT_READY();
  if (error) throw dbError(error);
  if (req.user.id === t.tenant_id) await notify(t.landlord_id, 'lease_agreement', 'Guarantor details added', `${fullName(req.user) || 'Your tenant'} added ${b.guarantorName} as their guarantor. Review and send the undertaking for signing.`, { tenancyId: t.id, guarantorId: data.id });
  res.status(201).json({ guarantor: withLink(data) });
});
/** Landlord edits the wording (or the guarantor's details) while it is a draft or was declined. */
r.patch('/guarantors/:gid', ...A, async (req, res) => {
  const g = await guarantorFor(String(req.params.gid), req.user.id);
  if (g.landlord_id !== req.user.id) throw forbidden('Only the landlord can edit the undertaking');
  if (!['draft', 'declined'].includes(g.status)) throw badRequest('A sent or signed undertaking cannot be edited. Withdraw it and start a new one.', 'LOCKED');
  const b = GUARANTOR.partial().extend({ title: z.string().trim().min(2).max(140).optional(), clauses: CLAUSES.optional() }).parse(req.body);
  const patch: Record<string, unknown> = { status: 'draft', updated_at: now() };
  if (b.title) patch.title = b.title;
  if (b.clauses) patch.clauses = b.clauses;
  const map: [keyof typeof b, string][] = [['guarantorName', 'guarantor_name'], ['guarantorPhone', 'guarantor_phone'], ['guarantorEmail', 'guarantor_email'], ['guarantorAddress', 'guarantor_address'], ['guarantorOccupation', 'guarantor_occupation'], ['guarantorRelationship', 'guarantor_relationship'], ['liabilityCapKobo', 'liability_cap_kobo']];
  for (const [k, col] of map) if (b[k] !== undefined) patch[col] = b[k];
  res.json({ guarantor: withLink(unwrap(await db.from('guarantor_undertakings').update(patch).eq('id', g.id).select().single())) });
});
/** Landlord locks the text and sends the private signing link to the guarantor (SMS / email when available). */
r.post('/guarantors/:gid/send', ...A, async (req, res) => {
  const g = await guarantorFor(String(req.params.gid), req.user.id);
  if (g.landlord_id !== req.user.id) throw forbidden('Only the landlord can send the undertaking');
  if (!['draft', 'declined', 'sent'].includes(g.status)) throw badRequest('This undertaking can no longer be sent', 'BAD_STATE');
  const token = g.public_token ?? newToken();
  const upd = unwrap(await db.from('guarantor_undertakings').update({ status: 'sent', public_token: token, sent_at: now(), content_hash: noticeHash(g.fields, g.clauses), declined_reason: null, updated_at: now() }).eq('id', g.id).select().single());
  const link = guarantorLink(token);
  const landlord = fullName(req.user) || 'A landlord';
  let sms = false, emailed = false;
  if (g.guarantor_phone) sms = !!(await sendSms(g.guarantor_phone, `RentCreeb: ${landlord} asks you to review and sign a guarantor undertaking for ${g.fields?.tenant_name ?? 'a tenant'}. Open: ${link}`).then((x: any) => x?.ok !== false, () => false));
  if (g.guarantor_email && emailEnabled()) {
    emailed = await sendEmail(g.guarantor_email, `Guarantor undertaking to sign for ${g.fields?.tenant_name ?? 'a tenant'}`,
      `<p>Hello ${esc(g.guarantor_name)},</p><p>${esc(landlord)} asks you to stand as guarantor for <b>${esc(g.fields?.tenant_name)}</b>'s tenancy of ${esc(g.fields?.property_address)}. Your liability is limited to <b>₦${esc(g.fields?.liability_cap)}</b>.</p>` +
      `<p><a href="${esc(link)}" style="background:#2E62FF;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600">Read and sign</a></p><p style="color:#666;font-size:12px">Only sign if you know the tenant and agree to the terms. RentCreeb never asks you to pay to sign.</p>`, { key: 'email.guarantor' })
      .catch(() => false);
  }
  if (g.tenant_id) await notify(g.tenant_id, 'lease_agreement', 'Guarantor undertaking sent', `${g.guarantor_name} has been asked to sign your guarantor undertaking.`, { tenancyId: g.tenancy_id, guarantorId: g.id });
  res.json({ guarantor: withLink(upd), shareUrl: link, sms, emailed });
});
r.post('/guarantors/:gid/void', ...A, async (req, res) => {
  const g = await guarantorFor(String(req.params.gid), req.user.id);
  const mineDraft = g.created_by === req.user.id && g.status === 'draft';
  if (g.landlord_id !== req.user.id && !mineDraft) throw forbidden();
  if (g.status === 'void') return res.json({ status: 'void' });
  await db.from('guarantor_undertakings').update({ status: 'void', updated_at: now() }).eq('id', g.id);
  res.json({ status: 'void' });
});
r.get('/guarantors/:gid/pdf', ...A, async (req, res) => {
  const g = await guarantorFor(String(req.params.gid), req.user.id);
  clausesPdf(res, {
    filename: `guarantor-undertaking-${String(g.id).slice(0, 8)}.pdf`, title: g.title,
    subtitle: g.status === 'signed' ? 'Signed electronically on RentCreeb' : `Status: ${g.status}`, clauses: g.clauses,
    signatures: [['Guarantor', g.guarantor_signature ? `${g.guarantor_signature} · signed ${new Date(g.guarantor_signed_at).toLocaleString('en-NG')}` : 'not signed']], hash: g.content_hash,
  });
});

// ───────── Guarantor's view (public, by private token) ─────────
const publicLimit = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false });
const TOKEN = z.string().regex(/^[A-Za-z0-9_-]{20,40}$/);
async function byToken(token: string) {
  const { data, error } = await db.from('guarantor_undertakings').select('*').eq('public_token', TOKEN.parse(token)).maybeSingle();
  if (notReady(error)) throw NOT_READY();
  if (!data || data.status === 'draft') throw notFound('Undertaking not found');
  return data as any;
}
const publicView = (g: any) => ({
  title: g.title, status: g.status, clauses: g.clauses, guarantorName: g.guarantor_name, tenantName: g.fields?.tenant_name ?? null, landlordName: g.fields?.landlord_name ?? null,
  propertyAddress: g.fields?.property_address ?? null, liabilityCap: g.fields?.liability_cap ?? null, sentAt: g.sent_at,
  signedBy: g.guarantor_signature, signedAt: g.guarantor_signed_at, canSign: g.status === 'sent',
});
r.get('/guarantor/public/:token', publicLimit, async (req, res) => {
  const g = await byToken(String(req.params.token));
  if (!g.viewed_at) void db.from('guarantor_undertakings').update({ viewed_at: now() }).eq('id', g.id).then(() => null, () => null);
  res.set('Cache-Control', 'no-store').json({ undertaking: publicView(g) });
});
r.post('/guarantor/public/:token/sign', publicLimit, async (req, res) => {
  const b = z.object({ name: z.string().trim().min(2).max(120), agree: z.literal(true) }).parse(req.body);
  const g = await byToken(String(req.params.token));
  if (g.status !== 'sent') throw badRequest(g.status === 'signed' ? 'This undertaking is already signed' : 'This undertaking can no longer be signed', 'CLOSED');
  if (g.content_hash !== noticeHash(g.fields, g.clauses)) throw conflict('This undertaking changed after it was sent. Ask the landlord to send it again.', 'CHANGED');
  const signedAt = now();
  const { data: upd } = await db.from('guarantor_undertakings').update({
    status: 'signed', guarantor_signature: b.name, guarantor_signed_at: signedAt, updated_at: signedAt,
    guarantor_sign_meta: { ip: req.ip, userAgent: String(req.headers['user-agent'] ?? '').slice(0, 200), hash: g.content_hash, method: 'link' },
  }).eq('id', g.id).eq('status', 'sent').select().single();
  if (!upd) throw conflict('This undertaking was already answered');
  for (const who of [g.landlord_id, g.tenant_id].filter(Boolean)) await notify(who, 'lease_agreement', 'Guarantor undertaking signed ✅', `${b.name} signed the guarantor undertaking for ${g.fields?.tenant_name ?? 'the tenancy'}.`, { tenancyId: g.tenancy_id, guarantorId: g.id });
  res.json({ ok: true, undertaking: publicView(upd) });
});
r.post('/guarantor/public/:token/decline', publicLimit, async (req, res) => {
  const b = z.object({ reason: z.string().trim().max(500).optional() }).parse(req.body ?? {});
  const g = await byToken(String(req.params.token));
  if (g.status !== 'sent') throw badRequest('This undertaking can no longer be answered', 'CLOSED');
  await db.from('guarantor_undertakings').update({ status: 'declined', declined_reason: b.reason || 'Declined by the guarantor', updated_at: now() }).eq('id', g.id).eq('status', 'sent');
  for (const who of [g.landlord_id, g.tenant_id].filter(Boolean)) await notify(who, 'lease_agreement', 'Guarantor declined', `${g.guarantor_name} declined to sign${b.reason ? `: ${b.reason.slice(0, 120)}` : '.'}`, { tenancyId: g.tenancy_id, guarantorId: g.id });
  res.json({ ok: true });
});

// ═════════ Tenancy notices ═════════
r.get('/tenancies/:id/notices', ...A, async (req, res) => {
  const t = await tenancyFor(String(req.params.id), req.user.id);
  const { data, error } = await db.from('tenancy_notices').select('*').eq('tenancy_id', t.id).order('served_at', { ascending: false });
  const notices = notReady(error) ? [] : (data ?? []);
  if (error && !notReady(error)) throw dbError(error);
  const ntq = notices.find((n: any) => n.kind === 'notice_to_quit');
  const recoverServed = notices.some((n: any) => n.kind === 'notice_recover_possession');
  res.json({
    notices, role: sideOf(t, req.user.id),
    // The 7-day notice comes after a notice to quit has run out.
    canServeRecovery: sideOf(t, req.user.id) === 'landlord' && !!ntq && !!(ntq.effective_on ?? t.terminates_on) && String(ntq.effective_on ?? t.terminates_on) < today() && !recoverServed,
  });
});
async function noticeFor(id: string, userId: string) {
  const { data: n, error } = await db.from('tenancy_notices').select('*').eq('id', uuid.parse(id)).maybeSingle();
  if (notReady(error)) throw NOT_READY();
  if (!n || ![n.issuer_id, n.recipient_id].includes(userId)) throw notFound('Notice not found');
  return n as any;
}
r.get('/notices/:nid/pdf', ...A, async (req, res) => {
  const n = await noticeFor(String(req.params.nid), req.user.id);
  const { data: issuer } = await db.from('profiles').select('first_name, last_name').eq('id', n.issuer_id).maybeSingle();
  clausesPdf(res, {
    filename: `${n.kind.replace(/_/g, '-')}-${String(n.id).slice(0, 8)}.pdf`, title: n.title, subtitle: `Served on ${longDate(n.served_at)} through RentCreeb`, clauses: n.clauses,
    signatures: [['Served by', `${fullName(issuer ?? {}) || '-'} · ${new Date(n.served_at).toLocaleString('en-NG')}`], ...(n.acknowledged_at ? [['Received', `acknowledged in the app ${new Date(n.acknowledged_at).toLocaleString('en-NG')}`] as [string, string]] : [])],
    hash: n.content_hash, note: 'Served through RentCreeb. This notice does not by itself allow anyone to remove a tenant: possession can only be recovered with a court order.',
  });
});
r.post('/notices/:nid/acknowledge', ...A, async (req, res) => {
  const n = await noticeFor(String(req.params.nid), req.user.id);
  if (n.recipient_id !== req.user.id) throw forbidden();
  if (!n.acknowledged_at) await db.from('tenancy_notices').update({ acknowledged_at: now() }).eq('id', n.id);
  res.json({ ok: true });
});
/** After a notice to quit runs out and the tenant is still there: 7 days' notice of the owner's intention to recover possession. */
r.post('/tenancies/:id/notices/recover-possession', ...A, async (req, res) => {
  const t = await tenancyFor(String(req.params.id), req.user.id);
  if (t.landlord_id !== req.user.id) throw forbidden('Only the landlord can serve this notice');
  const { data: ntq } = await db.from('tenancy_notices').select('*').eq('tenancy_id', t.id).eq('kind', 'notice_to_quit').order('served_at', { ascending: false }).limit(1).maybeSingle();
  if (!ntq) throw badRequest('Serve a notice to quit first', 'NO_NTQ');
  const quit = String(ntq.effective_on ?? t.terminates_on ?? '');
  if (!quit || quit >= today()) throw badRequest(`The notice to quit runs until ${longDate(quit)}. This notice can be served after that date.`, 'TOO_EARLY');
  const { count } = await db.from('tenancy_notices').select('id', { count: 'exact', head: true }).eq('tenancy_id', t.id).eq('kind', 'notice_recover_possession');
  if (count) throw conflict('This notice has already been served', 'ALREADY_SERVED');
  const recovery = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);
  const n = await serveNotice({ tenancyId: t.id, kind: 'notice_recover_possession', issuerId: req.user.id, noticeDays: 7, effectiveOn: recovery,
    values: { ntq_date: longDate(ntq.served_at), quit_date: longDate(quit), recovery_date: longDate(recovery) } });
  if (!n) throw NOT_READY();
  if (t.tenant_id) await notify(t.tenant_id, 'lease_terminated', "7 days' notice from your landlord", `Your landlord intends to recover possession of the home after ${longDate(recovery)}. Read the notice in the app.`, { tenancyId: t.id, noticeId: n.id });
  const phone = t.invite_phone;
  if (phone && !t.tenant_id) await sendSms(phone, `RentCreeb: your landlord has served 7 days' notice of intention to recover possession of ${t.properties?.title ?? 'your home'}, after ${recovery}.`).catch(() => null);
  res.status(201).json({ notice: n });
});

export default r;
