import type { Router } from 'express';
import { z } from 'zod';
import { db } from '../../lib/supabase';
import { badRequest, notFound } from '../../lib/errors';
import { uuid } from '../../lib/common';
import { notify } from '../../services/notify';
import { signPrivateUrl } from '../../lib/bunny';
import { refundEscrow } from '../../services/escrow';
import { audit, PERSON } from './shared';

/**
 * Admin: Property OS + Developer OS (migration 054). Authorisation requests where the owner isn't on RentCreeb,
 * manager professional profiles, developer project verification (document review is NOT a title certification),
 * reservation freezes and disputes, and ecosystem KPIs. Opening evidence is audited. Freezing a project stops new
 * marketing/reservations only; existing buyers keep being served.
 */
export function mountPropertyOS(r: Router) {
  const soft = <T>(p: PromiseLike<{ data: T | null; error: any }>, fb: T) => Promise.resolve(p).then((x) => (x.error ? fb : (x.data ?? fb)), () => fb);

  r.get('/property-authorizations', async (req, res) => {
    const { status } = z.object({ status: z.enum(['pending', 'active', 'all']).default('pending') }).parse(req.query);
    let s = db.from('property_authorizations').select(`*, properties(id, title, address), grantee:profiles!property_authorizations_grantee_id_fkey(${PERSON}, nin_verified), owner:profiles!property_authorizations_owner_id_fkey(${PERSON})`).order('created_at').limit(300);
    if (status !== 'all') s = s.eq('status', status);
    res.json({ authorizations: await soft(s, [] as any[]) });
  });
  r.get('/property-authorizations/:id/evidence', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { data } = await db.from('property_authorizations').select('evidence_path').eq('id', id).maybeSingle();
    if (!data?.evidence_path) throw notFound('No evidence uploaded');
    await audit(req, 'authorization.evidence_opened', 'property_authorization', id, {});
    res.json({ url: signPrivateUrl(data.evidence_path, 300) });
  });
  r.post('/property-authorizations/:id/decide', async (req, res) => {
    const b = z.object({ approve: z.boolean(), note: z.string().trim().max(500).optional() }).parse(req.body);
    if (!b.approve && !b.note) throw badRequest('Say why it was declined');
    const id = uuid.parse(req.params.id);
    const { data: a } = await db.from('property_authorizations').update({ status: b.approve ? 'active' : 'declined', decided_at: new Date().toISOString(), note: b.note ?? null }).eq('id', id).eq('status', 'pending').select('grantee_id, owner_id, property_id').maybeSingle();
    if (!a) throw notFound('Pending request not found');
    await audit(req, b.approve ? 'authorization.admin_approved' : 'authorization.admin_declined', 'property_authorization', id, { note: b.note ?? null });
    for (const u of [a.grantee_id, a.owner_id]) void notify(u, 'authorization', b.approve ? 'Authorisation approved by RentCreeb' : 'Authorisation request declined', b.note ?? 'The signed authorisation was reviewed.', { authorizationId: id });
    res.json({ ok: true });
  });

  r.get('/manager-profiles', async (req, res) => {
    const { status } = z.object({ status: z.enum(['submitted', 'verified', 'rejected', 'all']).default('submitted') }).parse(req.query);
    let s = db.from('manager_profiles').select(`*, p:profiles!manager_profiles_user_id_fkey(${PERSON}, nin_verified, business_status)`).order('updated_at', { ascending: false }).limit(300);
    if (status !== 'all') s = s.eq('professional_status', status);
    res.json({ managers: await soft(s, [] as any[]) });
  });
  r.post('/manager-profiles/:id/decide', async (req, res) => {
    const b = z.object({ approve: z.boolean(), note: z.string().max(500).optional() }).parse(req.body);
    if (!b.approve && !b.note) throw badRequest('Say what needs fixing');
    const id = uuid.parse(req.params.id);
    const { data } = await db.from('manager_profiles').update({ professional_status: b.approve ? 'verified' : 'rejected', professional_note: b.note ?? null }).eq('user_id', id).select('user_id').maybeSingle();
    if (!data) throw notFound('Manager not found');
    await audit(req, b.approve ? 'manager.verified' : 'manager.rejected', 'manager', id, { note: b.note ?? null });
    void notify(id, 'verification', b.approve ? 'Professional manager profile verified' : 'Manager profile needs changes', b.note ?? 'Your experience and references were reviewed.');
    res.json({ ok: true });
  });

  r.get('/dev-projects', async (req, res) => {
    const { status } = z.object({ status: z.enum(['submitted', 'verified', 'authorized', 'rejected', 'all']).default('submitted') }).parse(req.query);
    let s = db.from('dev_projects').select(`id, name, city, area, lifecycle, published, verification_status, verification_note, frozen_reservations, created_at, developer:profiles!dev_projects_developer_id_fkey(${PERSON}, business_status), dev_project_documents(id, kind, title, status, created_at)`).order('updated_at', { ascending: false }).limit(200);
    if (status !== 'all') s = s.eq('verification_status', status);
    res.json({ projects: await soft(s, [] as any[]) });
  });
  r.get('/dev-documents/:id/url', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { data } = await db.from('dev_project_documents').select('storage_path, project_id').eq('id', id).maybeSingle();
    if (!data) throw notFound('Document not found');
    await audit(req, 'dev_document.opened', 'dev_project_document', id, { projectId: data.project_id });
    res.json({ url: signPrivateUrl(data.storage_path, 300) });
  });
  r.post('/dev-documents/:id/status', async (req, res) => {
    const b = z.object({ status: z.enum(['reviewed', 'needs_correction', 'authority_approved']), note: z.string().max(500).optional() }).parse(req.body);
    const id = uuid.parse(req.params.id);
    await db.from('dev_project_documents').update({ status: b.status, review_note: b.note ?? null }).eq('id', id);
    await audit(req, 'dev_document.reviewed', 'dev_project_document', id, b);
    res.json({ ok: true });
  });
  r.post('/dev-projects/:id/verification', async (req, res) => {
    const b = z.object({ status: z.enum(['authorized', 'verified', 'rejected']), note: z.string().trim().max(1000).optional() }).parse(req.body);
    if (b.status === 'rejected' && !b.note) throw badRequest('Say what needs fixing');
    const id = uuid.parse(req.params.id);
    const { data: p } = await db.from('dev_projects').update({ verification_status: b.status, verification_note: b.note ?? null }).eq('id', id).select('developer_id, name').maybeSingle();
    if (!p) throw notFound('Project not found');
    await audit(req, `dev_project.${b.status}`, 'dev_project', id, { note: b.note ?? null });
    void notify(p.developer_id, 'verification', b.status === 'rejected' ? `${p.name}: verification needs changes` : `${p.name}: ${b.status === 'verified' ? 'project documents reviewed' : 'marketing rights reviewed'}`, b.note ?? 'Documents were reviewed for completeness. This is not a legal certification of title.');
    res.json({ ok: true });
  });
  r.post('/dev-projects/:id/freeze', async (req, res) => {
    const b = z.object({ frozen: z.boolean(), reason: z.string().trim().min(3).max(500) }).parse(req.body);
    const id = uuid.parse(req.params.id);
    const { data: p } = await db.from('dev_projects').update({ frozen_reservations: b.frozen, ...(b.frozen ? { published: false } : {}) }).eq('id', id).select('developer_id, name').maybeSingle();
    if (!p) throw notFound('Project not found');
    await audit(req, b.frozen ? 'dev_project.frozen' : 'dev_project.unfrozen', 'dev_project', id, { reason: b.reason });
    void notify(p.developer_id, 'verification', b.frozen ? `${p.name}: new reservations paused` : `${p.name}: reservations reopened`, `${b.reason}${b.frozen ? ' Existing buyers are not affected.' : ''}`);
    res.json({ ok: true });
  });
  r.get('/dev-reservations', async (req, res) => {
    const { status } = z.object({ status: z.enum(['disputed', 'all']).default('disputed') }).parse(req.query);
    let s = db.from('dev_reservations').select(`*, dev_units(unit_no), dev_projects(name, refund_policy), buyer:profiles!dev_reservations_buyer_id_fkey(${PERSON})`).order('updated_at', { ascending: false }).limit(300);
    if (status !== 'all') s = s.eq('status', status);
    res.json({ reservations: await soft(s, [] as any[]) });
  });
  r.post('/dev-reservations/:id/resolve', async (req, res) => {
    const b = z.object({ refundKobo: z.number().int().min(0), note: z.string().trim().min(5).max(1000) }).parse(req.body);
    const id = uuid.parse(req.params.id);
    const { data: x } = await db.from('dev_reservations').select('*, dev_projects(developer_id)').eq('id', id).eq('status', 'disputed').maybeSingle();
    if (!x) throw notFound('Disputed reservation not found');
    const { data: held } = x.payment_id ? await db.from('escrows').select('id, amount_kobo').eq('payment_id', x.payment_id).eq('status', 'held').maybeSingle() : { data: null };
    if (b.refundKobo > Number(held?.amount_kobo ?? 0)) throw badRequest('Refund can’t exceed the fee held');
    if (held && b.refundKobo > 0) await refundEscrow(held.id, b.refundKobo);
    await db.from('dev_reservations').update({ status: 'cancelled', cancel_reason: `Resolved by RentCreeb: ${b.note}`, updated_at: new Date().toISOString() }).eq('id', id);
    await db.from('dev_units').update({ status: 'available' }).eq('id', x.unit_id).eq('status', 'reserved');
    await audit(req, 'dev_reservation.resolved', 'dev_reservation', id, b);
    for (const u of [x.buyer_id, (x as any).dev_projects.developer_id].filter(Boolean)) void notify(u, 'booking_cancelled', 'Reservation dispute decided', `${b.refundKobo ? `₦${(b.refundKobo / 100).toLocaleString('en-NG')} refunded. ` : ''}${b.note}`.slice(0, 200), { reservationId: id });
    res.json({ ok: true });
  });

  r.get('/property-kpis', async (_req, res) => {
    const count = async (t: string, f: (q: any) => any = (q) => q) => { try { const { count: n, error } = await f(db.from(t).select('*', { count: 'exact', head: true })); return error ? null : n ?? 0; } catch { return null; } };
    const [landlords, managers, developers, verifiedLandlords, properties, authorised, units, occupied, vacant, agreements, expiredAuth, projects, verifiedProjects, devUnits, sold, reservations, disputes, statements] = await Promise.all([
      count('profiles', (q) => q.eq('role', 'landlord')), count('profiles', (q) => q.eq('role', 'estate_manager')), count('profiles', (q) => q.eq('role', 'developer')), count('profiles', (q) => q.eq('role', 'landlord').eq('nin_verified', true)),
      count('properties', (q) => q.neq('status', 'archived')), count('properties', (q) => q.eq('authority_status', 'approved')), count('units'), count('units', (q) => q.eq('status', 'occupied')), count('units', (q) => q.eq('status', 'vacant')),
      count('management_agreements', (q) => q.eq('status', 'active')), count('property_authorizations', (q) => q.eq('status', 'expired')),
      count('dev_projects'), count('dev_projects', (q) => q.in('verification_status', ['authorized', 'verified'])), count('dev_units'), count('dev_units', (q) => q.in('status', ['sold', 'handed_over'])),
      count('dev_reservations', (q) => q.in('status', ['reserved', 'awaiting_payment'])), count('dev_reservations', (q) => q.eq('status', 'disputed')), count('owner_statements', (q) => q.eq('status', 'disputed')),
    ]);
    res.json({ landlords: { total: landlords, verified: verifiedLandlords, properties, authorityReviewed: authorised, units, occupied, vacant },
      managers: { total: managers, activeAgreements: agreements, expiredAuthorisations: expiredAuth, disputedStatements: statements },
      developers: { total: developers, projects, verifiedProjects, units: devUnits, sold, liveReservations: reservations, disputedReservations: disputes } });
  });
}
