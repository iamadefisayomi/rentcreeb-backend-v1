import type { Router } from 'express';
import { z } from 'zod';
import { db } from '../../lib/supabase';
import { badRequest, notFound } from '../../lib/errors';
import { uuid } from '../../lib/common';
import { signPrivateUrl } from '../../lib/bunny';
import { OPEN_APPLICATION, logActivity, refreshListing, soft, tell } from '../../services/coTenancy';
import { applyApproval } from '../cotenancy.routes';
import { audit } from './shared';

/**
 * Admin: Co-Tenancy (migration 058). Listing review (consent documents, suspension, removal), application oversight
 * (metadata and suspicious patterns only: never applicants' documents or incomes), agreements, payments, disputes,
 * replacements, the activity log and KPIs. Opening a consent document or dispute evidence is audited.
 */
export function mountCoTenancy(r: Router) {
  const P = `id, first_name, last_name, email, phone, role, avatar_url, nin_verified`;

  r.get('/cotenancy/kpis', async (_req, res) => {
    const since = new Date(Date.now() - 30 * 864e5).toISOString();
    const c = async (t: string, f: (q: any) => any = (q) => q) => { try { const { count, error } = await f(db.from(t).select('*', { count: 'exact', head: true })); return error ? null : count ?? 0; } catch { return null; } };
    const [live, pending, suspended, apps30, accepted30, active, pendingAg, overdue, disputes, replacements] = await Promise.all([
      c('co_tenancy_listings', (q) => q.in('status', ['published', 'application_in_progress', 'reserved', 'occupied'])),
      c('co_tenancy_listings', (q) => q.in('status', ['pending_verification', 'pending_landlord_approval'])),
      c('co_tenancy_listings', (q) => q.eq('status', 'suspended')),
      c('co_tenancy_applications', (q) => q.gte('created_at', since)),
      c('co_tenancy_applications', (q) => q.eq('status', 'accepted').gte('decided_at', since)),
      c('co_tenancy_groups', (q) => q.eq('status', 'active')),
      c('co_tenancy_groups', (q) => q.in('status', ['pending_agreement', 'pending_payment'])),
      c('co_tenancy_obligations', (q) => q.eq('status', 'overdue')),
      c('co_tenancy_disputes', (q) => q.in('status', ['open', 'investigating'])),
      c('co_tenancy_replacements', (q) => q.not('status', 'in', '(completed,cancelled)')),
    ]);
    const paid = await soft(db.from('co_tenancy_payments').select('amount_kobo').eq('status', 'confirmed').gte('confirmed_at', since), [] as any[]);
    res.json({ window: '30 days', listings: { live, pending, suspended }, applications: { last30: apps30, accepted30, placementRate: apps30 ? Math.round(((accepted30 ?? 0) / apps30) * 100) : null },
      households: { active, settingUp: pendingAg }, money: { overdue, collected30Kobo: (paid as any[]).reduce((s, p) => s + Number(p.amount_kobo), 0) }, issues: { disputes, replacements } });
  });

  r.get('/cotenancy/listings', async (req, res) => {
    const q = z.object({ status: z.string().max(30).default('queue'), flagged: z.enum(['true', 'false']).optional() }).parse(req.query);
    let s = db.from('co_tenancy_listings').select(`id, title, model, structure, status, status_note, permission_basis, permission_status, permission_doc_path, is_replacement, state, lga, neighbourhood, created_at, published_at, views, occupancy_limit,
      creator:profiles!co_tenancy_listings_creator_id_fkey(${P}), landlord:profiles!co_tenancy_listings_landlord_id_fkey(${P})`).order('created_at', { ascending: false }).limit(300);
    if (q.status === 'queue') s = s.in('status', ['pending_verification', 'pending_landlord_approval']);
    else if (q.status === 'live') s = s.in('status', ['published', 'application_in_progress', 'reserved', 'occupied', 'fully_occupied']);
    else if (q.status !== 'all') s = s.eq('status', q.status);
    const rows = (await soft(s, [] as any[])) as any[];
    const ids = rows.map((x) => x.id);
    const reports = ids.length ? ((await soft(db.from('co_tenancy_disputes').select('listing_id, kind').in('listing_id', ids).in('kind', ['report_listing', 'unauthorized_subletting']).in('status', ['open', 'investigating']), [] as any[])) as any[]) : [];
    let list = rows.map((x) => ({ ...x, permission_doc_path: undefined, hasConsentDoc: !!x.permission_doc_path, openReports: reports.filter((rp) => rp.listing_id === x.id).length, sublettingReports: reports.filter((rp) => rp.listing_id === x.id && rp.kind === 'unauthorized_subletting').length }));
    if (q.flagged === 'true') list = list.filter((x) => x.openReports > 0);
    res.json({ listings: list });
  });
  r.get('/cotenancy/listings/:id', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { data: l } = await db.from('co_tenancy_listings').select(`*, co_tenancy_rooms(*), creator:profiles!co_tenancy_listings_creator_id_fkey(${P}), landlord:profiles!co_tenancy_listings_landlord_id_fkey(${P})`).eq('id', id).maybeSingle();
    if (!l) throw notFound('Listing not found');
    const [apps, approvals, log, disputes] = await Promise.all([
      soft(db.from('co_tenancy_applications').select(`id, status, created_at, decided_at, is_replacement, applicant:profiles!co_tenancy_applications_applicant_id_fkey(${P})`).eq('listing_id', id).order('created_at', { ascending: false }).limit(200), [] as any[]),
      soft(db.from('co_tenancy_approvals').select('id, kind, status, note, created_at, decided_at, approver_id').eq('listing_id', id).order('created_at', { ascending: false }), [] as any[]),
      soft(db.from('co_tenancy_activity_logs').select('id, action, detail, created_at, actor:profiles!co_tenancy_activity_logs_actor_id_fkey(first_name, last_name, role)').eq('listing_id', id).order('created_at', { ascending: false }).limit(200), [] as any[]),
      soft(db.from('co_tenancy_disputes').select('id, ref, kind, status, description, created_at').eq('listing_id', id).order('created_at', { ascending: false }), [] as any[]),
    ]);
    res.json({ listing: { ...l, permission_doc_path: undefined, hasConsentDoc: !!l.permission_doc_path }, applications: apps, approvals, activity: log, disputes });
  });
  r.get('/cotenancy/listings/:id/consent', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { data: l } = await db.from('co_tenancy_listings').select('permission_doc_path').eq('id', id).maybeSingle();
    if (!l?.permission_doc_path) throw notFound('No consent document');
    await audit(req, 'cotenancy.consent_opened', 'co_tenancy_listing', id);
    res.json({ url: signPrivateUrl(l.permission_doc_path, 300) });
  });
  /** Decide an uploaded landlord consent (the queue the app can't route to a landlord). */
  r.post('/cotenancy/listings/:id/permission', async (req, res) => {
    const b = z.object({ approve: z.boolean(), note: z.string().trim().max(1000).optional(), occupancyLimit: z.number().int().min(1).max(50).optional() }).parse(req.body);
    const id = uuid.parse(req.params.id);
    if (!b.approve && (!b.note || b.note.length < 3)) throw badRequest('Give a reason (sent to the lister)');
    const { data: ap } = await db.from('co_tenancy_approvals').select('*').eq('listing_id', id).eq('kind', 'listing_permission').eq('status', 'pending').is('approver_id', null).order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (!ap) throw badRequest('Nothing waiting for RentCreeb on this listing', 'NOTHING_PENDING');
    await db.from('co_tenancy_approvals').update({ status: b.approve ? 'approved' : 'rejected', note: b.note ?? null, decided_by: req.user.id, decided_at: new Date().toISOString() }).eq('id', ap.id);
    await applyApproval(ap, b.approve, b.note ?? null, req.user.id, b.occupancyLimit);
    await audit(req, b.approve ? 'cotenancy.permission_approved' : 'cotenancy.permission_rejected', 'co_tenancy_listing', id, { note: b.note });
    res.json({ ok: true });
  });
  r.post('/cotenancy/listings/:id/status', async (req, res) => {
    const b = z.object({ action: z.enum(['suspend', 'reinstate', 'remove']), reason: z.string().trim().min(3).max(1000) }).parse(req.body);
    const id = uuid.parse(req.params.id);
    const { data: l } = await db.from('co_tenancy_listings').select('id, title, creator_id, status').eq('id', id).maybeSingle();
    if (!l) throw notFound('Listing not found');
    const now = new Date().toISOString();
    if (b.action === 'reinstate') {
      if (l.status !== 'suspended') throw badRequest('Not suspended');
      await db.from('co_tenancy_listings').update({ status: 'published', status_note: null, updated_at: now }).eq('id', id);
      await refreshListing(id);
    } else {
      await db.from('co_tenancy_listings').update({ status: b.action === 'suspend' ? 'suspended' : 'cancelled', status_note: b.reason, updated_at: now }).eq('id', id);
      // Open applications close; households already living there are not touched.
      const { data: open } = await db.from('co_tenancy_applications').update({ status: 'withdrawn', decision_note: 'The listing was taken down by RentCreeb', updated_at: now }).eq('listing_id', id).in('status', OPEN_APPLICATION as unknown as string[]).select('applicant_id, room_id');
      for (const a of open ?? []) { void tell(a.applicant_id, 'Listing unavailable', `${l.title} was taken down. Your application was closed.`, { coListingId: id }); if (a.room_id) await db.from('co_tenancy_rooms').update({ status: 'available' }).eq('id', a.room_id).eq('status', 'reserved'); }
    }
    void tell(l.creator_id, b.action === 'reinstate' ? 'Listing reinstated' : b.action === 'suspend' ? 'Listing suspended' : 'Listing removed', `${l.title}: ${b.reason}`, { coListingId: id });
    await logActivity({ listingId: id, actorId: req.user.id, action: `admin.${b.action}`, detail: { reason: b.reason } });
    await audit(req, `cotenancy.listing_${b.action}`, 'co_tenancy_listing', id, { reason: b.reason });
    res.json({ ok: true });
  });

  /** Applications: statuses and patterns only. Documents, incomes and answers stay with the people reviewing them. */
  r.get('/cotenancy/applications', async (req, res) => {
    const q = z.object({ status: z.string().max(30).optional() }).parse(req.query);
    let s = db.from('co_tenancy_applications').select(`id, status, created_at, updated_at, is_replacement, listing:co_tenancy_listings(id, title), applicant:profiles!co_tenancy_applications_applicant_id_fkey(${P})`).order('created_at', { ascending: false }).limit(400);
    if (q.status) s = s.eq('status', q.status);
    const rows = (await soft(s, [] as any[])) as any[];
    const day = new Date(Date.now() - 864e5).toISOString();
    const per: Record<string, { open: number; lastDay: number }> = {};
    const { data: all } = await db.from('co_tenancy_applications').select('applicant_id, status, created_at').gte('created_at', new Date(Date.now() - 30 * 864e5).toISOString()).limit(5000).then((x) => x, () => ({ data: [] as any[] }));
    for (const a of all ?? []) { per[a.applicant_id] ??= { open: 0, lastDay: 0 }; if ((OPEN_APPLICATION as readonly string[]).includes(a.status)) per[a.applicant_id].open++; if (a.created_at >= day) per[a.applicant_id].lastDay++; }
    const suspicious = Object.entries(per).filter(([, v]) => v.open >= 6 || v.lastDay >= 5).map(([userId, v]) => ({ userId, ...v }));
    res.json({ applications: rows, suspicious, note: 'Applicants’ documents, incomes and answers are not shown to staff.' });
  });

  r.get('/cotenancy/agreements', async (_req, res) => {
    const rows = await soft(db.from('co_tenancy_agreements').select('id, version, title, structure, status, content_hash, created_at, signed_at, group:co_tenancy_groups(id, name), co_tenancy_signatures(party_role, signed_at)').order('created_at', { ascending: false }).limit(300), [] as any[]);
    res.json({ agreements: (rows as any[]).map((a) => ({ ...a, signed: (a.co_tenancy_signatures ?? []).filter((s: any) => s.signed_at).length, parties: (a.co_tenancy_signatures ?? []).length, co_tenancy_signatures: undefined })) });
  });
  r.get('/cotenancy/payments', async (req, res) => {
    const q = z.object({ view: z.enum(['overdue', 'offline', 'recent']).default('overdue') }).parse(req.query);
    if (q.view === 'overdue') return res.json({ rows: await soft(db.from('co_tenancy_obligations').select(`id, kind, label, amount_kobo, paid_kobo, due_date, status, group:co_tenancy_groups(id, name), payer:profiles!co_tenancy_obligations_user_id_fkey(${P}), payee:profiles!co_tenancy_obligations_payee_id_fkey(${P})`).eq('status', 'overdue').order('due_date').limit(300), [] as any[]) });
    const s = db.from('co_tenancy_payments').select(`id, amount_kobo, source, status, method, reference, created_at, confirmed_at, reject_reason, payer:profiles!co_tenancy_payments_payer_id_fkey(${P}), co_tenancy_obligations(label, group_id, payee_id)`).order('created_at', { ascending: false }).limit(300);
    res.json({ rows: await soft(q.view === 'offline' ? s.eq('source', 'offline') : s, [] as any[]) });
  });

  r.get('/cotenancy/disputes', async (req, res) => {
    const q = z.object({ status: z.string().max(20).default('active') }).parse(req.query);
    let s = db.from('co_tenancy_disputes').select(`*, raiser:profiles!co_tenancy_disputes_raised_by_fkey(${P}), against:profiles!co_tenancy_disputes_against_user_id_fkey(${P}), listing:co_tenancy_listings(id, title), group:co_tenancy_groups(id, name)`).order('created_at', { ascending: true }).limit(300);
    s = q.status === 'active' ? s.in('status', ['open', 'investigating']) : q.status === 'all' ? s : s.eq('status', q.status);
    res.json({ disputes: ((await soft(s, [] as any[])) as any[]).map((d) => ({ ...d, evidence: undefined, evidenceCount: (d.evidence ?? []).length })) });
  });
  r.get('/cotenancy/disputes/:id/evidence', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { data: d } = await db.from('co_tenancy_disputes').select('evidence').eq('id', id).maybeSingle();
    if (!d) throw notFound('Dispute not found');
    await audit(req, 'cotenancy.evidence_opened', 'co_tenancy_dispute', id, { files: (d.evidence ?? []).length });
    res.json({ urls: (d.evidence ?? []).map((p: string) => signPrivateUrl(p, 300)) });
  });
  r.post('/cotenancy/disputes/:id', async (req, res) => {
    const b = z.object({ status: z.enum(['investigating', 'resolved', 'dismissed']), resolution: z.string().trim().max(2000).optional() }).parse(req.body);
    const id = uuid.parse(req.params.id);
    if (b.status !== 'investigating' && (!b.resolution || b.resolution.length < 5)) throw badRequest('Write the outcome (sent to the people involved)');
    const { data: d } = await db.from('co_tenancy_disputes').update({ status: b.status, resolution: b.resolution ?? null, handled_by: req.user.id, resolved_at: b.status === 'investigating' ? null : new Date().toISOString(), updated_at: new Date().toISOString() }).eq('id', id).select('*').maybeSingle();
    if (!d) throw notFound('Dispute not found');
    if (b.status !== 'investigating') for (const u of [d.raised_by, d.against_user_id].filter(Boolean)) void tell(u, `Report ${d.ref} ${b.status}`, b.resolution!, { coGroupId: d.group_id, coListingId: d.listing_id });
    await logActivity({ listingId: d.listing_id, groupId: d.group_id, actorId: req.user.id, action: `admin.dispute_${b.status}`, detail: { ref: d.ref } });
    await audit(req, `cotenancy.dispute_${b.status}`, 'co_tenancy_dispute', id, { resolution: b.resolution });
    res.json({ ok: true });
  });

  r.get('/cotenancy/replacements', async (_req, res) => {
    res.json({ replacements: await soft(db.from('co_tenancy_replacements').select(`id, status, starts_on, created_at, updated_at, listing:co_tenancy_listings(id, title, status), incoming:profiles!co_tenancy_replacements_incoming_user_id_fkey(${P}), exit:co_tenancy_exit_requests(departure_date, status, user:profiles!co_tenancy_exit_requests_user_id_fkey(${P}), group:co_tenancy_groups(id, name))`).order('created_at', { ascending: false }).limit(300), [] as any[]) });
  });
  r.get('/cotenancy/groups/:id', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { data: g } = await db.from('co_tenancy_groups').select(`*, co_tenancy_members(id, role, status, share_kobo, starts_on, left_on, user:profiles!co_tenancy_members_user_id_fkey(${P}))`).eq('id', id).maybeSingle();
    if (!g) throw notFound('Household not found');
    const activity = await soft(db.from('co_tenancy_activity_logs').select('id, action, detail, created_at, actor:profiles!co_tenancy_activity_logs_actor_id_fkey(first_name, last_name, role)').eq('group_id', id).order('created_at', { ascending: false }).limit(300), [] as any[]);
    res.json({ group: g, activity });
  });
}
