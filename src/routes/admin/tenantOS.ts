import type { Router } from 'express';
import { z } from 'zod';
import { db } from '../../lib/supabase';
import { badRequest, notFound } from '../../lib/errors';
import { uuid } from '../../lib/common';
import { notify } from '../../services/notify';
import { signPrivateUrl } from '../../lib/bunny';
import { audit, PERSON } from './shared';

/**
 * Admin: Tenant OS (migration 053). Complaint cases (assign, notes, resolve, appeals), challenges to rental records,
 * deposit disputes, application oversight (metadata only: never tenants' documents) and tenant KPIs. Every change is
 * audited; opening complaint evidence is audited too.
 */
export function mountTenantOS(r: Router) {
  const soft = <T>(p: PromiseLike<{ data: T | null; error: any }>, fb: T) => Promise.resolve(p).then((x) => (x.error ? fb : (x.data ?? fb)), () => fb);

  // ───────── Complaint cases ─────────
  r.get('/cases', async (req, res) => {
    const q = z.object({ status: z.string().max(20).default('active'), category: z.string().max(40).optional(), urgent: z.enum(['true', 'false']).optional() }).parse(req.query);
    let s = db.from('support_cases').select(`id, ref, category, title, status, urgent, created_at, updated_at, assigned_to, subject_type, subject_id,
      complainant:profiles!support_cases_complainant_id_fkey(${PERSON}), against:profiles!support_cases_against_user_id_fkey(${PERSON}), assignee:profiles!support_cases_assigned_to_fkey(${PERSON})`)
      .order('urgent', { ascending: false }).order('created_at', { ascending: true }).limit(400);
    if (q.status === 'active') s = s.in('status', ['open', 'assigned', 'investigating', 'awaiting_info', 'appealed']); else if (q.status !== 'all') s = s.eq('status', q.status);
    if (q.category) s = s.eq('category', q.category);
    if (q.urgent) s = s.eq('urgent', q.urgent === 'true');
    res.json({ cases: await soft(s, [] as any[]) });
  });
  r.get('/cases/:id', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { data: c } = await db.from('support_cases').select(`*, complainant:profiles!support_cases_complainant_id_fkey(${PERSON}), against:profiles!support_cases_against_user_id_fkey(${PERSON})`).eq('id', id).maybeSingle();
    if (!c) throw notFound('Case not found');
    const { data: ev } = await db.from('case_events').select('*, actor:profiles!case_events_actor_id_fkey(first_name, last_name, role)').eq('case_id', id).order('created_at');
    res.json({ case: { ...c, evidenceCount: (c.evidence ?? []).length, evidence: undefined }, events: ev ?? [] });
  });
  r.get('/cases/:id/evidence', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { data: c } = await db.from('support_cases').select('evidence').eq('id', id).maybeSingle();
    if (!c) throw notFound('Case not found');
    await audit(req, 'case.evidence_opened', 'support_case', id, { files: (c.evidence ?? []).length });
    res.json({ urls: (c.evidence ?? []).map((p: string) => signPrivateUrl(p, 300)) });
  });
  r.post('/cases/:id/update', async (req, res) => {
    const b = z.object({ status: z.enum(['assigned', 'investigating', 'awaiting_info', 'resolved', 'closed']).optional(), assignToMe: z.boolean().optional(),
      note: z.string().trim().max(2000).optional(), internal: z.boolean().default(true), resolution: z.string().trim().max(2000).optional() }).parse(req.body);
    const id = uuid.parse(req.params.id);
    const { data: c } = await db.from('support_cases').select('*').eq('id', id).maybeSingle();
    if (!c) throw notFound('Case not found');
    if (b.status === 'resolved' && !b.resolution) throw badRequest('Write the resolution the complainant will see');
    if (b.status === 'awaiting_info' && (!b.note || b.internal)) throw badRequest('Ask the complainant what you need (a note visible to them)');
    const now = new Date().toISOString();
    const patch: any = { updated_at: now };
    if (b.assignToMe) { patch.assigned_to = req.user.id; if (c.status === 'open') patch.status = 'assigned'; }
    if (b.status) patch.status = b.status;
    if (b.status === 'resolved') { patch.resolution = b.resolution; patch.resolved_at = now; }
    if (b.status === 'closed') patch.closed_at = now;
    await db.from('support_cases').update(patch).eq('id', id);
    if (b.note) await db.from('case_events').insert({ case_id: id, actor_id: req.user.id, kind: 'note', body: b.note, internal: b.internal });
    if (b.status) await db.from('case_events').insert({ case_id: id, actor_id: req.user.id, kind: 'status', body: b.status === 'resolved' ? b.resolution : b.status, internal: false });
    await audit(req, 'case.updated', 'support_case', id, { status: b.status ?? null, assigned: !!b.assignToMe, internalNote: !!(b.note && b.internal) });
    if (b.status || (b.note && !b.internal)) void notify(c.complainant_id, 'support', `Case ${c.ref}: ${b.status === 'resolved' ? 'resolved' : b.status === 'awaiting_info' ? 'we need more information' : 'update'}`,
      (b.status === 'resolved' ? b.resolution : b.note ?? `Status: ${b.status}`)!.slice(0, 160), { caseId: id });
    res.json({ ok: true });
  });

  // ───────── Challenges to rental records ─────────
  r.get('/record-challenges', async (req, res) => {
    const { status } = z.object({ status: z.enum(['open', 'upheld', 'corrected', 'rejected', 'all']).default('open') }).parse(req.query);
    let s = db.from('record_challenges').select(`*, p:profiles!record_challenges_user_id_fkey(${PERSON})`).order('created_at').limit(300);
    if (status !== 'all') s = s.eq('status', status);
    res.json({ challenges: await soft(s, [] as any[]) });
  });
  r.post('/record-challenges/:id/resolve', async (req, res) => {
    const b = z.object({ status: z.enum(['upheld', 'corrected', 'rejected']), resolution: z.string().trim().min(5).max(1000) }).parse(req.body);
    const id = uuid.parse(req.params.id);
    const { data } = await db.from('record_challenges').update({ status: b.status, resolution: b.resolution, resolved_by: req.user.id, resolved_at: new Date().toISOString() }).eq('id', id).eq('status', 'open').select('user_id').maybeSingle();
    if (!data) throw notFound('Open challenge not found');
    await audit(req, 'record_challenge.resolved', 'record_challenge', id, b);
    void notify(data.user_id, 'support', b.status === 'rejected' ? 'Record challenge not upheld' : 'Your record was reviewed', b.resolution.slice(0, 160), { challengeId: id });
    res.json({ ok: true });
  });

  // ───────── Deposit disputes ─────────
  r.get('/deposit-disputes', async (req, res) => {
    const { status } = z.object({ status: z.enum(['disputed', 'all']).default('disputed') }).parse(req.query);
    let s = db.from('deposit_reconciliations').select(`*, tenant:profiles!deposit_reconciliations_tenant_id_fkey(${PERSON}), landlord:profiles!deposit_reconciliations_landlord_id_fkey(${PERSON}), tenancies(properties(title))`)
      .order('updated_at', { ascending: false }).limit(300);
    if (status !== 'all') s = s.eq('status', status);
    res.json({ disputes: await soft(s, [] as any[]) });
  });
  r.get('/deposit-disputes/:id/evidence', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { data: x } = await db.from('deposit_reconciliations').select('deductions').eq('id', id).maybeSingle();
    if (!x) throw notFound('Not found');
    await audit(req, 'deposit.evidence_opened', 'deposit_reconciliation', id, {});
    res.json({ deductions: (x.deductions ?? []).map((d: any) => ({ ...d, evidence: (d.evidence ?? []).map((p: string) => signPrivateUrl(p, 300)) })) });
  });
  r.post('/deposit-disputes/:id/resolve', async (req, res) => {
    const b = z.object({ refundKobo: z.number().int().min(0), resolution: z.string().trim().min(5).max(2000) }).parse(req.body);
    const id = uuid.parse(req.params.id);
    const { data: x } = await db.from('deposit_reconciliations').select('*').eq('id', id).eq('status', 'disputed').maybeSingle();
    if (!x) throw notFound('Open dispute not found');
    if (b.refundKobo > Number(x.deposit_kobo)) throw badRequest('Refund can’t be more than the deposit');
    await db.from('deposit_reconciliations').update({ status: 'resolved', refund_kobo: b.refundKobo, deductions_kobo: Number(x.deposit_kobo) - b.refundKobo, resolution: b.resolution,
      resolved_by: req.user.id, resolved_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('id', id);
    await audit(req, 'deposit.dispute_resolved', 'deposit_reconciliation', id, { refundKobo: b.refundKobo, previousRefund: Number(x.refund_kobo) });
    const msg = `Outcome: ₦${(b.refundKobo / 100).toLocaleString('en-NG')} to be refunded. ${b.resolution}`.slice(0, 200);
    void notify(x.tenant_id, 'tenancy', 'Deposit dispute decided', msg, { reconciliationId: id });
    void notify(x.landlord_id, 'tenancy', 'Deposit dispute decided', `${msg} Mark it refunded once paid.`, { reconciliationId: id });
    res.json({ ok: true });
  });

  // ───────── Applications: metadata only ─────────
  r.get('/rental-applications', async (req, res) => {
    const { status } = z.object({ status: z.string().max(20).optional() }).parse(req.query);
    let s = db.from('rental_applications').select(`id, status, created_at, submitted_at, decided_at, expires_at, decision_note, properties(title, area),
      tenant:profiles!rental_applications_tenant_id_fkey(${PERSON}), owner:profiles!rental_applications_owner_id_fkey(${PERSON})`).neq('status', 'draft').order('updated_at', { ascending: false }).limit(300);
    if (status) s = s.eq('status', status);
    res.json({ applications: await soft(s, [] as any[]), note: 'Documents are not shown here. Tenants’ files are only visible to the owner they applied to.' });
  });

  // ───────── Tenant KPIs (spec §30) ─────────
  r.get('/tenant-kpis', async (_req, res) => {
    const since = new Date(Date.now() - 30 * 864e5).toISOString();
    const count = async (t: string, f: (q: any) => any = (q) => q) => { try { const { count: n, error } = await f(db.from(t).select('*', { count: 'exact', head: true })); return error ? null : n ?? 0; } catch { return null; } };
    const [tenants, verified, newTenants, active, apps, approved, accepted, insp, attended, rpPaid, rpOverdue, maint, maintDone, goals, cases, openCases, renewalsAccepted, renewals] = await Promise.all([
      count('profiles', (q) => q.eq('role', 'tenant')), count('profiles', (q) => q.eq('role', 'tenant').eq('nin_verified', true)), count('profiles', (q) => q.eq('role', 'tenant').gte('created_at', since)),
      count('tenancies', (q) => q.eq('status', 'active')),
      count('rental_applications', (q) => q.neq('status', 'draft').gte('created_at', since)), count('rental_applications', (q) => q.in('status', ['approved', 'offer_accepted', 'offer_declined']).gte('created_at', since)),
      count('rental_applications', (q) => q.eq('status', 'offer_accepted').gte('created_at', since)),
      count('bookings', (q) => q.gte('scheduled_at', since).lte('scheduled_at', new Date().toISOString())), count('bookings', (q) => q.gte('scheduled_at', since).eq('status', 'completed')),
      count('rent_payments', (q) => q.eq('status', 'paid').gte('paid_at', since)), count('rent_payments', (q) => q.neq('status', 'paid').lt('due_date', new Date().toISOString().slice(0, 10))),
      count('maintenance_requests', (q) => q.gte('created_at', since)), count('maintenance_requests', (q) => q.eq('status', 'completed').gte('created_at', since)),
      count('rentsave_plans', (q) => q.in('status', ['active', 'paused'])), count('support_cases', (q) => q.gte('created_at', since)),
      count('support_cases', (q) => q.in('status', ['open', 'assigned', 'investigating', 'awaiting_info', 'appealed'])),
      count('lease_renewals', (q) => q.eq('status', 'accepted').gte('created_at', since)), count('lease_renewals', (q) => q.gte('created_at', since)),
    ]);
    const pct = (a: number | null, b: number | null) => (a == null || !b ? null : Math.round((a / b) * 100));
    res.json({
      window: '30 days',
      acquisition: { tenants, newTenants, verifiedTenants: verified, verificationRate: pct(verified, tenants) },
      discovery: { inspections: insp, inspectionAttendanceRate: pct(attended, insp), applications: apps, approvalRate: pct(approved, apps), applicationsToTenancy: accepted },
      rental: { activeTenancies: active, rentPaymentsPaid: rpPaid, rentOverdue: rpOverdue, renewalRate: pct(renewalsAccepted, renewals) },
      engagement: { maintenanceRequests: maint, maintenanceCompletionRate: pct(maintDone, maint), rentkeepaGoals: goals },
      support: { casesOpened: cases, casesOpen: openCases },
    });
  });
}
