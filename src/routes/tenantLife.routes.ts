import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { randomInt } from 'node:crypto';
import { db, unwrap } from '../lib/supabase';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { uuid, fullName } from '../lib/common';
import { authenticate } from '../middleware/auth';
import { notify } from '../services/notify';
import { serveNotice } from '../services/tenancyNotices';
import { longDate } from '../services/agreementTemplates';
import { teamAccess } from '../services/teams';
import { signPrivateUrl } from '../lib/bunny';
import { CHECKLISTS, MEMBER_PERMS, reconcile, tenancyAccess } from '../services/tenantOS';
import { provider as utilityProvider, verifyCustomer } from '../services/utilities';

/**
 * Tenant OS (migration 053), part 2: move-out (notice, inspection, final statement), deposit reconciliation (every
 * deduction has a reason and evidence; disputes go to RentCreeb), households and joint tenants, estate announcements,
 * shared facilities and visitor passes, saved utility accounts (own only), complaints with case references, record
 * challenges and moving checklists. RentCreeb records deposits and refunds; it does not hold or move that money.
 */
const r = Router();
const U: RequestHandler[] = [authenticate];
const nm = (p: any) => fullName(p ?? {}) || 'RentCreeb user';
const today = () => new Date().toISOString().slice(0, 10);
const privatePath = (userId: string) => z.string().startsWith(`user-docs/${userId}/`).max(500);
async function access(userId: string, tenancyId: string, perm?: typeof MEMBER_PERMS[number]) {
  const a = await tenancyAccess(userId, uuid.parse(tenancyId), perm);
  if (a) return a;
  // Landlord's team members with the tenancies permission act for the landlord.
  const { data: t } = await db.from('tenancies').select('*').eq('id', tenancyId).maybeSingle();
  if (t && (await teamAccess(userId, t.landlord_id, 'tenancies'))) return { t, role: 'landlord' as const, canSign: false };
  throw notFound('Tenancy not found');
}
async function propertyOwner(userId: string, propertyId: string) {
  const { data: p } = await db.from('properties').select('id, title, owner_id').eq('id', uuid.parse(propertyId)).maybeSingle();
  if (!p) throw notFound('Property not found');
  if (p.owner_id !== userId && !(await teamAccess(userId, p.owner_id, 'tenancies'))) throw forbidden('Only the property’s owner or manager can do this');
  return p;
}
/** Active tenants and household members of a property who receive announcements. */
async function residents(propertyId: string) {
  const { data: ts } = await db.from('tenancies').select('id, tenant_id').eq('property_id', propertyId).eq('status', 'active');
  const ids = new Set((ts ?? []).map((t: any) => t.tenant_id).filter(Boolean));
  if ((ts ?? []).length) {
    const { data: ms } = await db.from('tenancy_members').select('user_id, permissions').in('tenancy_id', ts!.map((t: any) => t.id)).eq('status', 'active');
    for (const m of ms ?? []) if (m.user_id && (m.permissions ?? []).includes('announcements')) ids.add(m.user_id);
  }
  return [...ids] as string[];
}
async function residentOf(userId: string, propertyId: string) {
  const { data: ts } = await db.from('tenancies').select('id, tenant_id').eq('property_id', propertyId).eq('status', 'active');
  const mine = (ts ?? []).find((t: any) => t.tenant_id === userId);
  if (mine) return mine.id as string;
  if ((ts ?? []).length) {
    const { data: m } = await db.from('tenancy_members').select('tenancy_id').eq('user_id', userId).eq('status', 'active').in('tenancy_id', ts!.map((t: any) => t.id)).limit(1).maybeSingle();
    if (m) return m.tenancy_id as string;
  }
  return null;
}

// ───────── Move-out ─────────
r.get('/tenancies/:id/move-out', ...U, async (req, res) => {
  const { t, role } = await access(req.user.id, String(req.params.id));
  const [{ data: due }, { data: bills }, { data: recon }, { data: reports }] = await Promise.all([
    db.from('rent_payments').select('id, amount_kobo, due_date, status').eq('tenancy_id', t.id).neq('status', 'paid').lte('due_date', t.terminates_on ?? t.vacate_on ?? '2999-01-01'),
    db.from('bill_items').select('id, amount_kobo, status, bills(title, due_date)').eq('tenancy_id', t.id).in('status', ['due', 'overdue']).then((x) => x, () => ({ data: [] as any[] })),
    db.from('deposit_reconciliations').select('*').eq('tenancy_id', t.id).order('created_at', { ascending: false }).limit(1).maybeSingle().then((x) => x, () => ({ data: null })),
    db.from('condition_reports').select('id, kind, status, created_at').eq('tenancy_id', t.id).order('created_at').then((x) => x, () => ({ data: [] as any[] })),
  ]);
  res.json({
    role, status: t.move_out_status ?? 'none', noticeGivenAt: t.vacate_notice_at ?? t.notice_given_at, vacateOn: t.vacate_on ?? t.terminates_on, noticeDays: t.notice_days ?? null,
    inspectionAt: t.move_out_inspection_at ?? null, forwardingAddress: role === 'tenant' || role === 'landlord' ? t.forwarding_address ?? null : null,
    depositKobo: Number(t.deposit_kobo ?? 0), depositHeldBy: t.deposit_held_by ?? 'landlord',
    outstanding: { rentKobo: (due ?? []).reduce((s: number, x: any) => s + Number(x.amount_kobo), 0), rent: due ?? [], billsKobo: (bills ?? []).reduce((s: number, x: any) => s + Number(x.amount_kobo), 0), bills: bills ?? [] },
    reconciliation: recon ?? null, conditionReports: reports ?? [],
    note: 'RentCreeb records the deposit and its reconciliation. The deposit itself is held by the landlord, not by RentCreeb.',
  });
});
r.post('/tenancies/:id/notice', ...U, async (req, res) => {
  const b = z.object({ vacateOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), reason: z.string().trim().max(500).optional(), forwardingAddress: z.string().trim().max(300).optional() }).parse(req.body);
  const { t, role, canSign } = await access(req.user.id, String(req.params.id));
  if (!(role === 'tenant' || (role === 'joint_tenant' && canSign))) throw forbidden('Only a tenant on the agreement can give notice');
  if (t.status !== 'active') throw badRequest('This tenancy has ended', 'BAD_STATE');
  if (t.terminates_on || t.vacate_notice_at) throw conflict('Notice has already been given', 'NOTICE_GIVEN');
  if (b.vacateOn <= today()) throw badRequest('Pick a date in the future');
  const days = Math.round((Date.parse(b.vacateOn) - Date.parse(today())) / 864e5);
  const required = Number(t.notice_days ?? 0);
  const now = new Date().toISOString();
  const patch: any = { notice_given_at: now, notice_days: days, terminates_on: b.vacateOn, termination_reason: 'tenant_notice' };
  const { error } = await db.from('tenancies').update({ ...patch, vacate_notice_at: now, vacate_on: b.vacateOn, move_out_status: 'notice_given', forwarding_address: b.forwardingAddress ?? null }).eq('id', t.id);
  if (error) await db.from('tenancies').update(patch).eq('id', t.id);
  await db.from('lease_renewals').update({ status: 'cancelled', responded_at: now }).eq('tenancy_id', t.id).eq('status', 'pending');
  // The written notice (from the tenant's own template or the standard), downloadable by both sides.
  void serveNotice({ tenancyId: t.id, kind: 'tenant_notice', issuerId: req.user.id, reason: b.reason ?? null, noticeDays: days, effectiveOn: b.vacateOn,
    values: { vacate_date: longDate(b.vacateOn), forwarding_address: b.forwardingAddress ?? '' } });
  void notify(t.landlord_id, 'tenancy', 'Notice to vacate', `${nm(req.user)} will move out on ${b.vacateOn}${b.reason ? `: ${b.reason.slice(0, 100)}` : ''}.`, { tenancyId: t.id });
  res.json({ ok: true, shorterThanAgreed: required > 0 && days < required, requiredDays: required || null,
    note: required > 0 && days < required ? `Your agreement asks for ${required} days’ notice. Talk to your landlord about the shorter period.` : 'Notice recorded. Book the move-out inspection next.' });
});
r.post('/tenancies/:id/move-out-inspection', ...U, async (req, res) => {
  const { at } = z.object({ at: z.string().datetime({ offset: true }) }).parse(req.body);
  const { t, role } = await access(req.user.id, String(req.params.id));
  if (!['tenant', 'joint_tenant', 'landlord'].includes(role)) throw forbidden();
  await db.from('tenancies').update({ move_out_inspection_at: at, move_out_status: 'inspection_scheduled' }).eq('id', t.id);
  const other = role === 'landlord' ? t.tenant_id : t.landlord_id;
  if (other) void notify(other, 'tenancy', 'Move-out inspection booked', new Date(at).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lagos' }), { tenancyId: t.id });
  res.json({ ok: true });
});
r.post('/tenancies/:id/forwarding-address', ...U, async (req, res) => {
  const { address } = z.object({ address: z.string().trim().min(5).max(300) }).parse(req.body);
  const { t, role } = await access(req.user.id, String(req.params.id));
  if (role !== 'tenant') throw forbidden();
  await db.from('tenancies').update({ forwarding_address: address }).eq('id', t.id);
  await db.from('tenant_profiles').upsert({ user_id: req.user.id, forwarding_address: address, updated_at: new Date().toISOString() }, { onConflict: 'user_id' }).then(() => null, () => null);
  res.json({ ok: true });
});
/** Final statement: every rent obligation and payment, bills, deposit outcome. */
r.get('/tenancies/:id/statement', ...U, async (req, res) => {
  const { t, role } = await access(req.user.id, String(req.params.id));
  if (!['tenant', 'joint_tenant', 'landlord'].includes(role)) throw forbidden();
  const [{ data: pays }, { data: bills }, { data: recon }, { data: p }] = await Promise.all([
    db.from('rent_payments').select('due_date, amount_kobo, status, paid_at, method, reference').eq('tenancy_id', t.id).order('due_date'),
    db.from('bill_items').select('amount_kobo, status, paid_at, bills(title, category, due_date)').eq('tenancy_id', t.id).then((x) => x, () => ({ data: [] as any[] })),
    db.from('deposit_reconciliations').select('deposit_kobo, deductions, deductions_kobo, refund_kobo, status, refunded_at').eq('tenancy_id', t.id).order('created_at', { ascending: false }).limit(1).maybeSingle().then((x) => x, () => ({ data: null })),
    db.from('properties').select('title, address').eq('id', t.property_id).maybeSingle(),
  ]);
  const paid = (pays ?? []).filter((x: any) => x.status === 'paid').reduce((s: number, x: any) => s + Number(x.amount_kobo), 0);
  const owing = (pays ?? []).filter((x: any) => x.status !== 'paid' && x.due_date <= today()).reduce((s: number, x: any) => s + Number(x.amount_kobo), 0);
  res.json({ property: p, leaseStart: t.lease_start, leaseEnd: t.lease_end, endedOn: t.completed_at ?? (t.status === 'ended' ? t.terminates_on : null), rentKobo: Number(t.rent_kobo), frequency: t.frequency,
    payments: pays ?? [], bills: bills ?? [], totals: { paidKobo: paid, overdueKobo: owing }, deposit: recon ?? { deposit_kobo: Number(t.deposit_kobo ?? 0), status: 'not_reconciled' }, generatedAt: new Date().toISOString() });
});

// ───────── Deposit (recorded, not held) and reconciliation ─────────
r.post('/tenancies/:id/deposit', ...U, async (req, res) => {
  const { depositKobo } = z.object({ depositKobo: z.number().int().min(0) }).parse(req.body);
  const { t, role } = await access(req.user.id, String(req.params.id));
  if (role !== 'landlord') throw forbidden('The landlord records the deposit');
  await db.from('tenancies').update({ deposit_kobo: depositKobo }).eq('id', t.id);
  if (t.tenant_id) void notify(t.tenant_id, 'tenancy', 'Deposit recorded', `Your landlord recorded a security deposit of ₦${(depositKobo / 100).toLocaleString('en-NG')}. Check it matches what you paid.`, { tenancyId: t.id });
  res.json({ ok: true });
});
r.post('/tenancies/:id/reconciliation', ...U, async (req, res) => {
  const b = z.object({ deductions: z.array(z.object({ reason: z.string().trim().min(4).max(300), amountKobo: z.number().int().positive(), evidence: z.array(privatePath(req.user.id)).max(10).default([]) })).max(20) }).parse(req.body);
  const { t, role } = await access(req.user.id, String(req.params.id));
  if (role !== 'landlord') throw forbidden('The landlord proposes the reconciliation');
  if (!t.tenant_id) throw badRequest('This tenancy has no tenant account', 'NO_TENANT');
  const dep = Number(t.deposit_kobo ?? 0);
  if (!dep) throw badRequest('Record the deposit amount first', 'NO_DEPOSIT');
  // Damage deductions must show evidence: no unexplained deductions.
  const bad = b.deductions.find((d) => !d.evidence.length);
  if (bad) throw badRequest(`Add photos or documents for “${bad.reason}”`, 'EVIDENCE_REQUIRED');
  let sums; try { sums = reconcile(dep, b.deductions); } catch (e: any) { throw badRequest(e.message, 'BAD_DEDUCTIONS'); }
  const { data, error } = await db.from('deposit_reconciliations').insert({ tenancy_id: t.id, landlord_id: t.landlord_id, tenant_id: t.tenant_id, deposit_kobo: dep, deductions: b.deductions,
    deductions_kobo: sums.deductionsKobo, refund_kobo: sums.refundKobo }).select().single();
  if (error) { if (error.code === '23505') throw conflict('A reconciliation is already open for this tenancy', 'OPEN'); throw error; }
  await db.from('tenancies').update({ move_out_status: 'reconciling' }).eq('id', t.id);
  void notify(t.tenant_id, 'tenancy', 'Deposit reconciliation to review', `Refund ₦${(sums.refundKobo / 100).toLocaleString('en-NG')}, deductions ₦${(sums.deductionsKobo / 100).toLocaleString('en-NG')}. Review the reasons and evidence.`, { tenancyId: t.id, reconciliationId: data.id });
  res.status(201).json({ reconciliation: data });
});
async function reconFor(id: string, userId: string) {
  const { data: x } = await db.from('deposit_reconciliations').select('*').eq('id', uuid.parse(id)).maybeSingle();
  if (!x) throw notFound('Reconciliation not found');
  if (x.tenant_id === userId) return { x, role: 'tenant' as const };
  if (x.landlord_id === userId || (await teamAccess(userId, x.landlord_id, 'tenancies'))) return { x, role: 'landlord' as const };
  throw notFound('Reconciliation not found');
}
r.get('/reconciliations/:id/evidence', ...U, async (req, res) => {
  const { x } = await reconFor(String(req.params.id), req.user.id);
  res.json({ deductions: (x.deductions ?? []).map((d: any) => ({ ...d, evidence: (d.evidence ?? []).map((p: string) => signPrivateUrl(p, 300)) })) });
});
r.post('/reconciliations/:id/:action', ...U, async (req, res) => {
  const action = z.enum(['accept', 'dispute', 'refunded', 'confirm-received']).parse(req.params.action);
  const { x, role } = await reconFor(String(req.params.id), req.user.id);
  const now = new Date().toISOString();
  if (action === 'accept' || action === 'dispute') {
    if (role !== 'tenant' || x.status !== 'proposed') throw badRequest('Nothing to answer', 'BAD_STATE');
    if (action === 'accept') {
      await db.from('deposit_reconciliations').update({ status: 'accepted', updated_at: now }).eq('id', x.id);
      void notify(x.landlord_id, 'tenancy', 'Deposit reconciliation accepted', `Refund ₦${(Number(x.refund_kobo) / 100).toLocaleString('en-NG')} to the tenant and mark it refunded.`, { reconciliationId: x.id });
      return res.json({ status: 'accepted' });
    }
    const { reason } = z.object({ reason: z.string().trim().min(10).max(2000) }).parse(req.body);
    await db.from('deposit_reconciliations').update({ status: 'disputed', dispute_reason: reason, updated_at: now }).eq('id', x.id);
    const c = await db.from('support_cases').insert({ complainant_id: req.user.id, category: 'deposit', subject_type: 'deposit', subject_id: x.id, against_user_id: x.landlord_id,
      title: 'Deposit deductions disputed', description: reason }).select('ref').single().then((r) => r.data, () => null);
    void notify(x.landlord_id, 'tenancy', 'Deposit deductions disputed', `${reason.slice(0, 120)}${c?.ref ? ` (case ${c.ref})` : ''}`, { reconciliationId: x.id });
    return res.json({ status: 'disputed', caseRef: c?.ref ?? null });
  }
  if (action === 'refunded') {
    const b = z.object({ reference: z.string().trim().min(3).max(120), evidencePath: privatePath(req.user.id).optional() }).parse(req.body);
    if (role !== 'landlord' || !['accepted', 'resolved'].includes(x.status)) throw badRequest('The tenant needs to accept first (or RentCreeb resolves a dispute)', 'BAD_STATE');
    await db.from('deposit_reconciliations').update({ status: 'refunded', refund_reference: b.reference, refund_evidence_path: b.evidencePath ?? null, refunded_at: now, updated_at: now }).eq('id', x.id);
    void notify(x.tenant_id, 'tenancy', 'Deposit refund sent', `Reference ${b.reference}. Confirm once it reaches you.`, { reconciliationId: x.id });
    return res.json({ status: 'refunded' });
  }
  if (role !== 'tenant' || x.status !== 'refunded') throw badRequest('Nothing to confirm yet', 'BAD_STATE');
  await db.from('deposit_reconciliations').update({ tenant_confirmed_at: now, updated_at: now }).eq('id', x.id);
  await db.from('tenancies').update({ move_out_status: 'completed', completed_at: now, status: 'ended' }).eq('id', x.tenancy_id).not('terminates_on', 'is', null);
  void notify(x.landlord_id, 'tenancy', 'Tenancy completed', 'The tenant confirmed the deposit refund. The tenancy is closed.', { tenancyId: x.tenancy_id });
  res.json({ status: 'completed' });
});

// ───────── Households and joint tenants ─────────
r.get('/tenancies/:id/members', ...U, async (req, res) => {
  const { t } = await access(req.user.id, String(req.params.id));
  const { data } = await db.from('tenancy_members').select('id, name, relation, kind, permissions, can_sign, status, user_id, invite_email, invite_phone, created_at').eq('tenancy_id', t.id).neq('status', 'removed').order('created_at');
  res.json({ members: data ?? [], permissions: MEMBER_PERMS });
});
r.post('/tenancies/:id/members', ...U, async (req, res) => {
  const b = z.object({ name: z.string().trim().min(2).max(120), email: z.string().email().optional(), phone: z.string().max(30).optional(), relation: z.string().max(60).optional(),
    kind: z.enum(['household', 'joint_tenant']).default('household'), permissions: z.array(z.enum(MEMBER_PERMS)).max(6).default(['view_property', 'announcements']), canSign: z.boolean().default(false) }).parse(req.body);
  const { t, role } = await access(req.user.id, String(req.params.id));
  if (role !== 'tenant') throw forbidden('Only the primary tenant manages the household');
  if (!b.email && !b.phone) throw badRequest('Give an email or phone number');
  if (b.canSign && b.kind !== 'joint_tenant') throw badRequest('Only joint tenants can sign or change the agreement');
  let userId: string | null = null;
  if (b.email) userId = (await db.from('profiles').select('id').ilike('email', b.email.replace(/[%_]/g, '')).maybeSingle()).data?.id ?? null;
  if (!userId && b.phone) userId = (await db.from('profiles').select('id').eq('phone', b.phone).maybeSingle()).data?.id ?? null;
  if (userId === req.user.id) throw badRequest('That’s you');
  const { data, error } = await db.from('tenancy_members').insert({ tenancy_id: t.id, invited_by: req.user.id, user_id: userId, invite_email: b.email ?? null, invite_phone: b.phone ?? null,
    name: b.name, relation: b.relation ?? null, kind: b.kind, permissions: b.permissions, can_sign: b.canSign }).select().single();
  if (error) { if (error.code === '23505') throw conflict('Already in this household', 'DUPLICATE'); throw error; }
  if (userId) void notify(userId, 'tenancy', 'Household invitation', `${nm(req.user)} added you to their home on RentCreeb. Accept to see it.`, { membershipId: data.id });
  if (b.kind === 'joint_tenant') void notify(t.landlord_id, 'tenancy', 'Joint tenant added', `${nm(req.user)} added ${b.name} as a joint tenant.`, { tenancyId: t.id });
  res.status(201).json({ member: data, invited: !!userId, note: userId ? 'Invitation sent.' : 'They’ll see the invitation when they sign up with this email or phone.' });
});
r.patch('/members/:id', ...U, async (req, res) => {
  const b = z.object({ permissions: z.array(z.enum(MEMBER_PERMS)).max(6).optional(), remove: z.boolean().optional() }).parse(req.body);
  const { data: m } = await db.from('tenancy_members').select('*, tenancies(tenant_id)').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!m || (m.tenancies?.tenant_id !== req.user.id && m.user_id !== req.user.id)) throw notFound('Member not found');
  if (b.permissions && m.tenancies?.tenant_id !== req.user.id) throw forbidden();
  await db.from('tenancy_members').update(b.remove ? { status: 'removed' } : { permissions: b.permissions }).eq('id', m.id);
  res.json({ ok: true });
});
r.get('/memberships', ...U, async (req, res) => {
  const { data } = await db.from('tenancy_members').select('id, kind, permissions, can_sign, status, tenancy_id, tenancies(id, lease_start, lease_end, properties(id, title, area)), inviter:profiles!tenancy_members_invited_by_fkey(first_name, last_name)')
    .eq('user_id', req.user.id).neq('status', 'removed').then((x) => x, () => ({ data: [] as any[] }));
  res.json({ memberships: data ?? [] });
});
r.post('/memberships/:id/accept', ...U, async (req, res) => {
  const { data } = await db.from('tenancy_members').update({ status: 'active' }).eq('id', uuid.parse(req.params.id)).eq('user_id', req.user.id).eq('status', 'invited').select('id').maybeSingle();
  if (!data) throw notFound('Invitation not found');
  res.json({ ok: true });
});

// ───────── Estate community ─────────
r.get('/tenancies/:id/home', ...U, async (req, res) => {
  const { t, role } = await access(req.user.id, String(req.params.id), 'view_property');
  const [{ data: p }, { data: ann }, { data: fac }, { data: landlord }] = await Promise.all([
    db.from('properties').select('id, title, address, area, city').eq('id', t.property_id).maybeSingle(),
    db.from('estate_announcements').select('*').eq('property_id', t.property_id).or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`).order('pinned', { ascending: false }).order('created_at', { ascending: false }).limit(30).then((x) => x, () => ({ data: [] as any[] })),
    db.from('estate_facilities').select('*').eq('property_id', t.property_id).eq('active', true).then((x) => x, () => ({ data: [] as any[] })),
    db.from('profiles').select('id, first_name, last_name, phone, avatar_url').eq('id', t.landlord_id).maybeSingle(),
  ]);
  res.json({ role, property: p, landlord: landlord ? { id: landlord.id, name: nm(landlord), phone: role === 'member' ? null : landlord.phone, avatarUrl: landlord.avatar_url } : null,
    announcements: ann ?? [], facilities: fac ?? [], emergency: 'In an emergency call 112 (or 767 in Lagos). RentCreeb support doesn’t replace the police, fire service or ambulance.' });
});
r.get('/properties/:pid/announcements', ...U, async (req, res) => {
  const p = await propertyOwner(req.user.id, String(req.params.pid));
  const { data } = await db.from('estate_announcements').select('*').eq('property_id', p.id).order('created_at', { ascending: false }).limit(100);
  res.json({ announcements: data ?? [], residents: (await residents(p.id)).length });
});
r.post('/properties/:pid/announcements', ...U, async (req, res) => {
  const b = z.object({ kind: z.enum(['general', 'water', 'electricity', 'waste', 'security', 'maintenance', 'rules', 'emergency']).default('general'), title: z.string().trim().min(3).max(140),
    body: z.string().trim().min(3).max(3000), pinned: z.boolean().default(false), expiresAt: z.string().datetime({ offset: true }).optional() }).parse(req.body);
  const p = await propertyOwner(req.user.id, String(req.params.pid));
  const a = unwrap(await db.from('estate_announcements').insert({ property_id: p.id, author_id: req.user.id, kind: b.kind, title: b.title, body: b.body, pinned: b.pinned, expires_at: b.expiresAt ?? null }).select().single());
  const to = await residents(p.id);
  // Residents never see each other's details: one notification each.
  for (const u of to) void notify(u, b.kind === 'emergency' ? 'security_alert' : 'announcement', `${b.kind === 'emergency' ? '🚨 ' : ''}${b.title}`, b.body.slice(0, 160), { propertyId: p.id, announcementId: a.id });
  res.status(201).json({ announcement: a, sentTo: to.length });
});
r.delete('/announcements/:id', ...U, async (req, res) => {
  const { data: a } = await db.from('estate_announcements').select('id, property_id').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!a) throw notFound('Announcement not found');
  await propertyOwner(req.user.id, a.property_id);
  await db.from('estate_announcements').delete().eq('id', a.id);
  res.status(204).end();
});
r.post('/properties/:pid/facilities', ...U, async (req, res) => {
  const b = z.object({ name: z.string().trim().min(2).max(80), kind: z.enum(['pool', 'gym', 'hall', 'meeting_room', 'parking', 'sports', 'workspace', 'other']).default('other'),
    rules: z.string().max(1000).optional(), opens: z.string().regex(/^\d{2}:\d{2}$/).default('07:00'), closes: z.string().regex(/^\d{2}:\d{2}$/).default('21:00'), maxHours: z.number().int().min(1).max(24).default(2) }).parse(req.body);
  const p = await propertyOwner(req.user.id, String(req.params.pid));
  res.status(201).json({ facility: unwrap(await db.from('estate_facilities').insert({ property_id: p.id, owner_id: req.user.id, name: b.name, kind: b.kind, rules: b.rules ?? null, opens: b.opens, closes: b.closes, max_hours: b.maxHours }).select().single()) });
});
r.patch('/facilities/:id', ...U, async (req, res) => {
  const b = z.object({ active: z.boolean().optional(), rules: z.string().max(1000).optional() }).parse(req.body);
  const { data: f } = await db.from('estate_facilities').select('id, property_id').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!f) throw notFound('Facility not found');
  await propertyOwner(req.user.id, f.property_id);
  await db.from('estate_facilities').update(b).eq('id', f.id);
  res.json({ ok: true });
});
r.get('/facilities/:id/bookings', ...U, async (req, res) => {
  const { data: f } = await db.from('estate_facilities').select('*').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!f) throw notFound('Facility not found');
  const mine = await residentOf(req.user.id, f.property_id);
  if (!mine) await propertyOwner(req.user.id, f.property_id);
  const { data } = await db.from('facility_bookings').select('id, starts_at, ends_at, user_id').eq('facility_id', f.id).eq('status', 'booked').gte('ends_at', new Date().toISOString()).order('starts_at').limit(200);
  // Other residents' bookings show only as busy slots.
  res.json({ facility: f, slots: (data ?? []).map((x: any) => ({ id: x.user_id === req.user.id ? x.id : null, startsAt: x.starts_at, endsAt: x.ends_at, mine: x.user_id === req.user.id })) });
});
r.post('/facilities/:id/book', ...U, async (req, res) => {
  const b = z.object({ startsAt: z.string().datetime({ offset: true }), hours: z.number().int().min(1).max(24) }).parse(req.body);
  const { data: f } = await db.from('estate_facilities').select('*').eq('id', uuid.parse(req.params.id)).eq('active', true).maybeSingle();
  if (!f) throw notFound('Facility not found');
  const tenancyId = await residentOf(req.user.id, f.property_id);
  if (!tenancyId) throw forbidden('Only residents can book this facility');
  if (b.hours > f.max_hours) throw badRequest(`Up to ${f.max_hours} hours per booking`);
  const start = new Date(b.startsAt); if (start.getTime() < Date.now()) throw badRequest('Pick a future time');
  const end = new Date(start.getTime() + b.hours * 3600e3);
  const hhmm = (d: Date) => d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Africa/Lagos' });
  if (hhmm(start) < f.opens || hhmm(end) > f.closes || hhmm(end) <= hhmm(start)) throw badRequest(`Open ${f.opens}–${f.closes}`);
  const { data, error } = await db.from('facility_bookings').insert({ facility_id: f.id, user_id: req.user.id, tenancy_id: tenancyId, starts_at: start.toISOString(), ends_at: end.toISOString() }).select().single();
  if (error) { if (error.code === '23P01') throw conflict('That time is already booked', 'TAKEN'); throw error; }
  res.status(201).json({ booking: data });
});
r.post('/facility-bookings/:id/cancel', ...U, async (req, res) => {
  const { data } = await db.from('facility_bookings').update({ status: 'cancelled' }).eq('id', uuid.parse(req.params.id)).eq('user_id', req.user.id).eq('status', 'booked').select('id').maybeSingle();
  if (!data) throw notFound('Booking not found');
  res.json({ ok: true });
});
r.get('/tenancies/:id/visitors', ...U, async (req, res) => {
  const { t } = await access(req.user.id, String(req.params.id));
  const { data } = await db.from('visitor_passes').select('*').eq('tenancy_id', t.id).order('expected_at', { ascending: false }).limit(100);
  res.json({ visitors: data ?? [] });
});
r.post('/tenancies/:id/visitors', ...U, async (req, res) => {
  const b = z.object({ name: z.string().trim().min(2).max(120), phone: z.string().max(30).optional(), expectedAt: z.string().datetime({ offset: true }) }).parse(req.body);
  const { t, role } = await access(req.user.id, String(req.params.id));
  if (role === 'landlord') throw forbidden('Residents create visitor passes');
  const pass = unwrap(await db.from('visitor_passes').insert({ tenancy_id: t.id, host_id: req.user.id, visitor_name: b.name, visitor_phone: b.phone ?? null, expected_at: b.expectedAt, code: String(randomInt(100000, 999999)) }).select().single());
  res.status(201).json({ visitor: pass, share: `Your RentCreeb visitor code is ${pass.code} for ${new Date(b.expectedAt).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lagos' })}. Show it at the gate.` });
});
r.post('/visitors/:id/cancel', ...U, async (req, res) => {
  const { data } = await db.from('visitor_passes').update({ status: 'cancelled' }).eq('id', uuid.parse(req.params.id)).eq('host_id', req.user.id).eq('status', 'active').select('id').maybeSingle();
  if (!data) throw notFound('Pass not found');
  res.json({ ok: true });
});
/** Gate check: the property's owner/manager looks up a code and checks the visitor in. */
r.post('/properties/:pid/visitors/check-in', ...U, async (req, res) => {
  const { code } = z.object({ code: z.string().regex(/^\d{6}$/) }).parse(req.body);
  const p = await propertyOwner(req.user.id, String(req.params.pid));
  const { data: ts } = await db.from('tenancies').select('id').eq('property_id', p.id).eq('status', 'active');
  const { data: v } = (ts ?? []).length ? await db.from('visitor_passes').select('*').in('tenancy_id', ts!.map((t: any) => t.id)).eq('code', code).eq('status', 'active').maybeSingle() : { data: null };
  if (!v) throw notFound('No active pass with that code');
  if (Math.abs(Date.parse(v.expected_at) - Date.now()) > 24 * 3600e3) throw badRequest('This pass isn’t for today', 'WRONG_DAY');
  await db.from('visitor_passes').update({ status: 'used', checked_in_at: new Date().toISOString() }).eq('id', v.id);
  void notify(v.host_id, 'tenancy', 'Your visitor has arrived', `${v.visitor_name} was checked in at the gate.`, { visitorId: v.id });
  res.json({ ok: true, visitor: { name: v.visitor_name } });
});

// ───────── Saved utility accounts: your own only ─────────
r.get('/utility-accounts', ...U, async (req, res) => {
  const { data, error } = await db.from('tenant_utility_accounts').select('*').eq('user_id', req.user.id).order('is_default', { ascending: false }).order('created_at');
  if (error && error.code !== '42P01' && error.code !== 'PGRST205') throw error;
  res.json({ accounts: data ?? [] });
});
r.post('/utility-accounts', ...U, async (req, res) => {
  const b = z.object({ category: z.enum(['electricity', 'water', 'internet', 'tv', 'waste', 'gas']), provider: z.string().min(2).max(60), accountNumber: z.string().trim().min(4).max(40),
    meterType: z.enum(['prepaid', 'postpaid']).optional(), label: z.string().max(60).optional(), tenancyId: uuid.optional(), verify: z.boolean().default(true) }).parse(req.body);
  if (b.tenancyId) await access(req.user.id, b.tenancyId, 'pay_bills');
  let verifiedName: string | null = null;
  const prov = utilityProvider(b.provider);
  if (b.verify && prov) {
    const v = await verifyCustomer(prov, b.accountNumber, b.meterType).catch(() => null);
    if (v && !v.ok) throw badRequest(v.message, 'NOT_VERIFIED');
    verifiedName = v?.ok ? v.customerName : null;
  }
  const { data, error } = await db.from('tenant_utility_accounts').insert({ user_id: req.user.id, tenancy_id: b.tenancyId ?? null, category: b.category, provider: b.provider, account_number: b.accountNumber,
    meter_type: b.meterType ?? null, label: b.label ?? null, verified_name: verifiedName, verified_at: verifiedName ? new Date().toISOString() : null }).select().single();
  if (error) { if (error.code === '23505') throw conflict('You’ve already saved this account', 'DUPLICATE'); throw error; }
  res.status(201).json({ account: data });
});
r.delete('/utility-accounts/:id', ...U, async (req, res) => { await db.from('tenant_utility_accounts').delete().eq('id', uuid.parse(req.params.id)).eq('user_id', req.user.id); res.status(204).end(); });

// ───────── Complaints / cases (open to every signed-in user) ─────────
const CATS = ['landlord_misconduct', 'agent_misconduct', 'artisan_misconduct', 'payment', 'refund', 'incorrect_listing', 'misrepresentation', 'access', 'maintenance_negligence', 'harassment', 'fraud', 'privacy', 'utility', 'inspection', 'deposit', 'other'] as const;
const EMERGENCY = 'If anyone is in danger, call 112 (or 767 in Lagos) first. RentCreeb support doesn’t replace the police, fire service or ambulance.';
r.post('/cases', ...U, async (req, res) => {
  const b = z.object({ category: z.enum(CATS), title: z.string().trim().min(4).max(160), description: z.string().trim().min(10).max(4000),
    subjectType: z.enum(['user', 'property', 'tenancy', 'job', 'booking', 'payment', 'utility_order', 'application', 'deposit', 'shortlet']).optional(), subjectId: uuid.optional(),
    againstUserId: uuid.optional(), evidence: z.array(privatePath(req.user.id)).max(10).default([]), urgent: z.boolean().default(false) }).parse(req.body);
  const c = unwrap(await db.from('support_cases').insert({ complainant_id: req.user.id, category: b.category, title: b.title, description: b.description, subject_type: b.subjectType ?? null,
    subject_id: b.subjectId ?? null, against_user_id: b.againstUserId ?? null, evidence: b.evidence, urgent: b.urgent }).select().single());
  await db.from('case_events').insert({ case_id: c.id, actor_id: req.user.id, kind: 'created', body: b.description }).then(() => null, () => null);
  void notify(req.user.id, 'support', `Case ${c.ref} opened`, 'We’ll review it and keep you updated here.', { caseId: c.id });
  res.status(201).json({ case: c, emergency: EMERGENCY });
});
r.get('/cases', ...U, async (req, res) => {
  const { data, error } = await db.from('support_cases').select('id, ref, category, title, status, urgent, created_at, updated_at, resolution').eq('complainant_id', req.user.id).order('created_at', { ascending: false });
  if (error && error.code !== '42P01' && error.code !== 'PGRST205') throw error;
  res.json({ cases: data ?? [], emergency: EMERGENCY });
});
async function caseFor(id: string, userId: string) {
  const { data: c } = await db.from('support_cases').select('*').eq('id', uuid.parse(id)).eq('complainant_id', userId).maybeSingle();
  if (!c) throw notFound('Case not found');
  return c;
}
r.get('/cases/:id', ...U, async (req, res) => {
  const c = await caseFor(String(req.params.id), req.user.id);
  const { data: ev } = await db.from('case_events').select('id, kind, body, created_at, actor_id').eq('case_id', c.id).eq('internal', false).order('created_at');
  res.json({ case: { ...c, evidence: (c.evidence ?? []).map((p: string) => signPrivateUrl(p, 300)) }, events: ev ?? [], emergency: EMERGENCY });
});
r.post('/cases/:id/message', ...U, async (req, res) => {
  const b = z.object({ body: z.string().trim().min(2).max(2000), evidence: z.array(privatePath(req.user.id)).max(5).default([]) }).parse(req.body);
  const c = await caseFor(String(req.params.id), req.user.id);
  if (c.status === 'closed') throw badRequest('This case is closed', 'CLOSED');
  if (b.evidence.length) await db.from('support_cases').update({ evidence: [...(c.evidence ?? []), ...b.evidence].slice(0, 30), updated_at: new Date().toISOString() }).eq('id', c.id);
  await db.from('case_events').insert({ case_id: c.id, actor_id: req.user.id, kind: b.evidence.length ? 'evidence' : 'note', body: b.body });
  if (c.status === 'awaiting_info') await db.from('support_cases').update({ status: 'investigating', updated_at: new Date().toISOString() }).eq('id', c.id);
  res.json({ ok: true });
});
r.post('/cases/:id/appeal', ...U, async (req, res) => {
  const { reason } = z.object({ reason: z.string().trim().min(10).max(2000) }).parse(req.body);
  const c = await caseFor(String(req.params.id), req.user.id);
  if (c.status !== 'resolved') throw badRequest('You can appeal once a case is resolved', 'BAD_STATE');
  await db.from('support_cases').update({ status: 'appealed', appeal_reason: reason, appealed_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('id', c.id);
  await db.from('case_events').insert({ case_id: c.id, actor_id: req.user.id, kind: 'appeal', body: reason });
  res.json({ status: 'appealed' });
});

// ───────── Challenge a record about you ─────────
r.get('/challenges', ...U, async (req, res) => {
  const { data } = await db.from('record_challenges').select('*').eq('user_id', req.user.id).order('created_at', { ascending: false }).then((x) => x, () => ({ data: [] as any[] }));
  res.json({ challenges: data ?? [] });
});
r.post('/challenges', ...U, async (req, res) => {
  const b = z.object({ recordType: z.enum(['rent_payment', 'deposit', 'reference', 'condition_report', 'review', 'other']), recordId: uuid.optional(), reason: z.string().trim().min(10).max(2000) }).parse(req.body);
  const c = unwrap(await db.from('record_challenges').insert({ user_id: req.user.id, record_type: b.recordType, record_id: b.recordId ?? null, reason: b.reason }).select().single());
  res.status(201).json({ challenge: c, note: 'RentCreeb will review the record. While it’s open, the record is shown as “under review”.' });
});

// ───────── Moving checklists ─────────
r.get('/checklists/:kind', ...U, async (req, res) => {
  const kind = z.enum(['move_in', 'move_out']).parse(req.params.kind);
  const tenancyId = req.query.tenancyId ? uuid.parse(req.query.tenancyId) : null;
  let q = db.from('move_checklists').select('*').eq('user_id', req.user.id).eq('kind', kind);
  q = tenancyId ? q.eq('tenancy_id', tenancyId) : q.is('tenancy_id', null);
  const { data } = await q.maybeSingle().then((x) => x, () => ({ data: null }));
  const done = (data?.done ?? {}) as Record<string, string>;
  res.json({ kind, tenancyId, items: CHECKLISTS[kind].map(([key, label]) => ({ key, label, doneAt: done[key] ?? null })), progress: Math.round((Object.keys(done).length / CHECKLISTS[kind].length) * 100) });
});
r.post('/checklists/:kind', ...U, async (req, res) => {
  const kind = z.enum(['move_in', 'move_out']).parse(req.params.kind);
  const b = z.object({ key: z.string().max(40), done: z.boolean(), tenancyId: uuid.optional() }).parse(req.body);
  if (!CHECKLISTS[kind].some(([k]) => k === b.key)) throw badRequest('Unknown item');
  if (b.tenancyId) await access(req.user.id, b.tenancyId);
  let q = db.from('move_checklists').select('*').eq('user_id', req.user.id).eq('kind', kind);
  q = b.tenancyId ? q.eq('tenancy_id', b.tenancyId) : q.is('tenancy_id', null);
  const { data: cur } = await q.maybeSingle();
  const done = { ...((cur?.done ?? {}) as Record<string, string>) };
  if (b.done) done[b.key] = new Date().toISOString(); else delete done[b.key];
  if (cur) await db.from('move_checklists').update({ done, updated_at: new Date().toISOString() }).eq('id', cur.id);
  else await db.from('move_checklists').insert({ user_id: req.user.id, tenancy_id: b.tenancyId ?? null, kind, done });
  res.json({ ok: true, progress: Math.round((Object.keys(done).length / CHECKLISTS[kind].length) * 100) });
});

export default r;
