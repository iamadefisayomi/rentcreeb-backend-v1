import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { db, unwrap } from '../lib/supabase';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { kobo, uuid, fullName } from '../lib/common';
import { authenticate, requireVerified } from '../middleware/auth';
import { moneyLimit } from '../middleware/moneyLimit';
import { notify } from '../services/notify';
import { createPayment } from '../services/payments';
import { refundEscrow } from '../services/escrow';
import { assertCapacity } from '../services/plans';
import { signPrivateUrl } from '../lib/bunny';
import { audit } from '../services/propertyOS';
import { applyToInstalments, mustProject, planFromPercents, projectFinance, releaseReservationFee, saleBalance, validatePlan } from '../services/devOS';

/**
 * Developer OS (migration 054): project settings and documents, phases, unit/plot inventory with one authoritative
 * status (bulk import, price history), atomic reservations (fees held by RentCreeb), offers and discounts with
 * approval, contracts, instalment plans and buyer payments (online, or offline confirmed by the other side),
 * allocation, construction milestones (internal vs published vs independently verified), buyer broadcasts, site
 * visits, handover, defects, costs, finance and the buyer portal.
 */
const r = Router();
const U: RequestHandler[] = [authenticate];
const nm = (p: any) => fullName(p ?? {}) || 'RentCreeb user';
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const today = () => new Date().toISOString().slice(0, 10);
const privatePath = (uid: string) => z.string().startsWith(`user-docs/${uid}/`).max(500);
const soft = async <T>(p: PromiseLike<{ data: T | null; error?: any }>, fb: T): Promise<T> => { try { const x = await p; return (x.error ? fb : x.data ?? fb) as T; } catch { return fb; } };

// ───────── Dashboard ─────────
r.get('/dashboard', ...U, async (req, res) => {
  const { data: projects } = await db.from('dev_projects').select('id, name, lifecycle, verification_status, published, status').eq('developer_id', req.user.id);
  const ids = (projects ?? []).map((p: any) => p.id);
  if (!ids.length) return res.json({ projects: [], totals: null });
  const t0 = today(); const in7 = new Date(Date.now() + 7 * 864e5).toISOString();
  const [{ data: units }, { data: leads }, { data: resv }, { data: sales }, { data: visits }, { data: ms }, { data: defects }] = await Promise.all([
    db.from('dev_units').select('project_id, status, price_kobo').in('project_id', ids),
    db.from('dev_leads').select('status, kind, project_id').in('project_id', ids),
    db.from('dev_reservations').select('status, expires_at').in('project_id', ids),
    db.from('dev_sales').select('id, status, contract_value_kobo, handover_status').in('project_id', ids).neq('status', 'cancelled'),
    db.from('dev_site_visits').select('status, visit_on').in('project_id', ids).gte('visit_on', t0),
    db.from('dev_milestones').select('status, planned_on, completed_on').in('project_id', ids),
    db.from('dev_defects').select('status, sale_id').not('status', 'in', '(confirmed,closed)'),
  ]);
  const saleIds = (sales ?? []).map((s: any) => s.id);
  const [{ data: inst }, { data: pays }] = await Promise.all([
    saleIds.length ? db.from('dev_installments').select('amount_kobo, paid_kobo, status, due_on').in('sale_id', saleIds) : Promise.resolve({ data: [] as any[] }),
    saleIds.length ? db.from('dev_buyer_payments').select('amount_kobo').in('sale_id', saleIds).eq('status', 'confirmed') : Promise.resolve({ data: [] as any[] }),
  ]);
  const c = (rows: any[] | null, f: (x: any) => boolean) => (rows ?? []).filter(f).length;
  const sum = (rows: any[] | null, k = 'amount_kobo') => (rows ?? []).reduce((s, x) => s + Number(x[k] ?? 0), 0);
  res.json({ projects: projects ?? [], totals: {
    projects: ids.length, active: c(projects, (p) => !['completed', 'sold_out', 'cancelled', 'archived'].includes(p.lifecycle)), awaitingVerification: c(projects, (p) => p.verification_status === 'submitted'),
    units: (units ?? []).length, available: c(units, (u) => u.status === 'available'), reserved: c(units, (u) => ['reserved', 'offer', 'contract_pending'].includes(u.status)), sold: c(units, (u) => ['sold', 'handed_over'].includes(u.status)),
    enquiries: c(leads, (l) => l.status === 'new'), qualifiedLeads: c(leads, (l) => ['contacted', 'negotiating'].includes(l.status)), visitsUpcoming: c(visits, (v) => ['requested', 'confirmed'].includes(v.status)),
    reservationsExpiringThisWeek: c(resv, (r) => ['awaiting_payment', 'pending_approval'].includes(r.status) && r.expires_at <= in7),
    salesCompleted: c(sales, (s) => s.status === 'completed'), contractValueKobo: sum((sales ?? []).filter((s: any) => ['active', 'completed'].includes(s.status)), 'contract_value_kobo'),
    cashCollectedKobo: sum(pays), outstandingKobo: (inst ?? []).filter((i: any) => i.status !== 'waived').reduce((s: number, i: any) => s + Number(i.amount_kobo) - Number(i.paid_kobo), 0),
    overdueInstalments: c(inst, (i) => !['paid', 'waived'].includes(i.status) && i.due_on < t0), milestonesDelayed: c(ms, (m) => m.status !== 'completed' && m.planned_on && m.planned_on < t0),
    pendingHandovers: c(sales, (s) => ['ready', 'inspection_scheduled', 'inspected'].includes(s.handover_status)), openDefects: (defects ?? []).filter((d: any) => saleIds.includes(d.sale_id)).length,
    note: 'Contract value, cash collected and outstanding balances are separate figures.',
  } });
});

// ───────── Project workspace, settings, documents, verification ─────────
r.get('/projects/:id', ...U, async (req, res) => {
  const a = await mustProject(req.user.id, String(req.params.id));
  const id = a.project.id;
  const [phases, units, ms, docs, fin] = await Promise.all([
    soft(db.from('dev_phases').select('*').eq('project_id', id).order('position'), [] as any[]),
    soft(db.from('dev_units').select('status, kind').eq('project_id', id), [] as any[]),
    soft(db.from('dev_milestones').select('*').eq('project_id', id).order('position'), [] as any[]),
    soft(db.from('dev_project_documents').select('id, kind, title, status, public, expires_on, review_note, created_at').eq('project_id', id).order('created_at', { ascending: false }), [] as any[]),
    ['owner', 'director', 'finance'].includes(a.role) ? projectFinance(id) : Promise.resolve(null),
  ]);
  const by = (s: string) => units.filter((u: any) => u.status === s).length;
  res.json({ project: a.project, role: a.role, phases, milestones: ms, documents: docs, finance: fin,
    inventory: { total: units.length, available: by('available'), reserved: by('reserved') + by('offer') + by('contract_pending'), sold: by('sold'), handedOver: by('handed_over'), plots: units.filter((u: any) => u.kind === 'plot').length } });
});
r.patch('/projects/:id/settings', ...U, async (req, res) => {
  const b = z.object({ reference: z.string().max(40).optional(), lifecycle: z.enum(['concept', 'land_acquisition', 'approvals', 'pre_launch', 'launched', 'under_construction', 'partially_completed', 'completed', 'sold_out', 'suspended', 'cancelled', 'archived']).optional(),
    reservationHours: z.number().int().min(1).max(720).optional(), reservationMode: z.enum(['instant', 'sales_approval', 'finance_approval']).optional(), reservationFeeKobo: z.number().int().min(0).optional(),
    refundPolicy: z.string().max(2000).optional(), siteVisitCapacity: z.number().int().min(1).max(500).optional(), totalLandSqm: z.number().positive().optional() }).parse(req.body);
  const a = await mustProject(req.user.id, String(req.params.id), 'inventory');
  if (b.reservationFeeKobo && !b.refundPolicy && !a.project.refund_policy) throw badRequest('State the refund policy before charging a reservation fee');
  await db.from('dev_projects').update(Object.fromEntries(Object.entries({ reference: b.reference, lifecycle: b.lifecycle, reservation_hours: b.reservationHours, reservation_mode: b.reservationMode,
    reservation_fee_kobo: b.reservationFeeKobo, refund_policy: b.refundPolicy, site_visit_capacity: b.siteVisitCapacity, total_land_sqm: b.totalLandSqm, updated_at: new Date().toISOString() }).filter(([, v]) => v !== undefined))).eq('id', a.project.id);
  await audit(null, req.user.id, 'project.settings', b, a.project.id);
  res.json({ ok: true });
});
r.post('/projects/:id/documents', ...U, async (req, res) => {
  const b = z.object({ kind: z.enum(['title', 'deed', 'c_of_o', 'survey', 'approval', 'permit', 'jv_agreement', 'landowner_authorization', 'sales_mandate', 'drawing', 'contract', 'insurance', 'brochure', 'other']),
    title: z.string().trim().min(2).max(160), path: privatePath(req.user.id), public: z.boolean().default(false), expiresOn: day.optional() }).parse(req.body);
  const a = await mustProject(req.user.id, String(req.params.id), 'documents');
  const d = unwrap(await db.from('dev_project_documents').insert({ project_id: a.project.id, kind: b.kind, title: b.title, storage_path: b.path, public: b.public && b.kind === 'brochure', expires_on: b.expiresOn ?? null, uploaded_by: req.user.id }).select().single());
  res.status(201).json({ document: d, note: b.public && b.kind !== 'brochure' ? 'Title and approval documents stay private; buyers see their review status, not the file.' : undefined });
});
r.get('/documents/:id/url', ...U, async (req, res) => {
  const { data: d } = await db.from('dev_project_documents').select('*').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!d) throw notFound('Document not found');
  if (!d.public) await mustProject(req.user.id, d.project_id);
  await audit(null, req.user.id, 'document.opened', { documentId: d.id }, d.project_id);
  res.json({ url: signPrivateUrl(d.storage_path, 300) });
});
r.post('/projects/:id/submit-verification', ...U, async (req, res) => {
  const a = await mustProject(req.user.id, String(req.params.id), 'documents');
  const { data: docs } = await db.from('dev_project_documents').select('kind').eq('project_id', a.project.id);
  const kinds = new Set((docs ?? []).map((d: any) => d.kind));
  if (![...kinds].some((k) => ['title', 'deed', 'c_of_o', 'survey', 'jv_agreement', 'landowner_authorization', 'sales_mandate'].includes(k))) throw badRequest('Upload title or marketing-rights evidence first (title, deed, C of O, survey, JV agreement, landowner authorisation or sales mandate)');
  await db.from('dev_projects').update({ verification_status: 'submitted', verification_note: null }).eq('id', a.project.id);
  res.json({ ok: true, note: 'Submitted. RentCreeb reviews documents for completeness; that isn’t a legal certification of title.' });
});

// ───────── Phases and inventory ─────────
r.post('/projects/:id/phases', ...U, async (req, res) => {
  const b = z.object({ name: z.string().trim().min(1).max(80), expectedCompletion: day.optional() }).parse(req.body);
  const a = await mustProject(req.user.id, String(req.params.id), 'inventory');
  const { count } = await db.from('dev_phases').select('id', { count: 'exact', head: true }).eq('project_id', a.project.id);
  const { data, error } = await db.from('dev_phases').insert({ project_id: a.project.id, name: b.name, expected_completion: b.expectedCompletion ?? null, position: count ?? 0 }).select().single();
  if (error) { if (error.code === '23505') throw conflict('There is already a phase with that name'); throw error; }
  res.status(201).json({ phase: data });
});
r.get('/projects/:id/units', ...U, async (req, res) => {
  const q = z.object({ phaseId: uuid.optional(), status: z.string().max(20).optional(), block: z.string().max(40).optional() }).parse(req.query);
  const a = await mustProject(req.user.id, String(req.params.id));
  let s = db.from('dev_units').select('*, dev_phases(name), dev_unit_types(name)').eq('project_id', a.project.id).order('position').order('unit_no').limit(2000);
  if (q.phaseId) s = s.eq('phase_id', q.phaseId); if (q.status) s = s.eq('status', q.status); if (q.block) s = s.eq('block', q.block);
  res.json({ units: await soft(s, [] as any[]) });
});
const UNIT = z.object({ unitNo: z.string().trim().min(1).max(40), kind: z.enum(['unit', 'plot']).default('unit'), phaseId: uuid.optional(), unitTypeId: uuid.optional(), block: z.string().max(40).optional(),
  floor: z.string().max(20).optional(), sector: z.string().max(40).optional(), bedrooms: z.number().int().min(0).max(20).optional(), bathrooms: z.number().int().min(0).max(20).optional(),
  sizeSqm: z.number().positive().optional(), plotWidthM: z.number().positive().optional(), plotLengthM: z.number().positive().optional(), landUse: z.string().max(60).optional(),
  priceKobo: kobo, features: z.array(z.string().max(60)).max(30).default([]), status: z.enum(['draft', 'available']).default('available') });
const unitRow = (projectId: string, u: z.infer<typeof UNIT>, i = 0) => ({ project_id: projectId, unit_no: u.unitNo, kind: u.kind, phase_id: u.phaseId ?? null, unit_type_id: u.unitTypeId ?? null, block: u.block ?? null,
  floor: u.floor ?? null, sector: u.sector ?? null, bedrooms: u.bedrooms ?? null, bathrooms: u.bathrooms ?? null, size_sqm: u.sizeSqm ?? (u.plotWidthM && u.plotLengthM ? u.plotWidthM * u.plotLengthM : null),
  plot_width_m: u.plotWidthM ?? null, plot_length_m: u.plotLengthM ?? null, land_use: u.landUse ?? null, price_kobo: u.priceKobo, features: u.features, status: u.status, position: i });
r.post('/projects/:id/units', ...U, async (req, res) => {
  const { units } = z.object({ units: z.array(UNIT).min(1).max(1000) }).parse(req.body);
  const a = await mustProject(req.user.id, String(req.params.id), 'inventory');
  if (a.project.developer_id === req.user.id) await assertCapacity(req.user, 'units', units.length);
  const { data, error } = await db.from('dev_units').insert(units.map((u, i) => unitRow(a.project.id, u, i))).select('id');
  if (error) { if (error.code === '23505') throw conflict('One of those unit numbers already exists in this project'); throw error; }
  await audit(null, req.user.id, 'units.imported', { count: units.length }, a.project.id);
  res.status(201).json({ created: data?.length ?? 0 });
});
r.patch('/units/:id', ...U, async (req, res) => {
  const b = z.object({ priceKobo: kobo.optional(), reason: z.string().max(300).optional(), status: z.enum(['draft', 'available', 'unavailable', 'withdrawn']).optional(),
    constructionStatus: z.enum(['not_started', 'under_construction', 'completed']).optional(), agentIds: z.array(uuid).max(50).optional(), features: z.array(z.string().max(60)).max(30).optional(), specification: z.string().max(2000).optional() }).parse(req.body);
  const { data: u } = await db.from('dev_units').select('*').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!u) throw notFound('Unit not found');
  const a = await mustProject(req.user.id, u.project_id, 'inventory');
  if (b.status && !['draft', 'available', 'unavailable', 'withdrawn'].includes(u.status)) throw badRequest('This unit is reserved or sold. Its status follows the reservation or sale.', 'LOCKED');
  if (b.priceKobo && b.priceKobo !== Number(u.price_kobo)) {
    if (['reserved', 'offer', 'contract_pending', 'sold', 'handed_over'].includes(u.status)) throw badRequest('Price changes don’t apply to a unit already reserved or sold', 'LOCKED');
    if (!['owner', 'director', 'sales_director'].includes(a.role)) throw forbidden('Price changes need a director or sales director', 'APPROVAL');
    await db.from('dev_price_history').insert({ unit_id: u.id, old_kobo: u.price_kobo, new_kobo: b.priceKobo, reason: b.reason ?? null, changed_by: req.user.id, approved_by: req.user.id });
  }
  await db.from('dev_units').update(Object.fromEntries(Object.entries({ price_kobo: b.priceKobo, status: b.status, construction_status: b.constructionStatus, agent_ids: b.agentIds, features: b.features, specification: b.specification, updated_at: new Date().toISOString() }).filter(([, v]) => v !== undefined))).eq('id', u.id);
  await audit(null, req.user.id, 'unit.updated', { unitId: u.id, ...b }, u.project_id);
  res.json({ ok: true });
});
r.post('/units/bulk', ...U, async (req, res) => {
  const b = z.object({ ids: z.array(uuid).min(1).max(1000), status: z.enum(['available', 'unavailable', 'withdrawn']).optional(), priceKobo: kobo.optional(), agentIds: z.array(uuid).max(50).optional(),
    constructionStatus: z.enum(['not_started', 'under_construction', 'completed']).optional() }).parse(req.body);
  const { data: us } = await db.from('dev_units').select('id, project_id, status, price_kobo').in('id', b.ids);
  for (const pid of new Set((us ?? []).map((u: any) => u.project_id))) { const a = await mustProject(req.user.id, pid, 'inventory'); if (b.priceKobo && !['owner', 'director', 'sales_director'].includes(a.role)) throw forbidden('Price changes need a director or sales director'); }
  let updated = 0, skipped = 0;
  for (const u of us ?? []) {
    if ((b.status || b.priceKobo) && !['draft', 'available', 'unavailable', 'withdrawn'].includes(u.status)) { skipped++; continue; }
    if (b.priceKobo && b.priceKobo !== Number(u.price_kobo)) await db.from('dev_price_history').insert({ unit_id: u.id, old_kobo: u.price_kobo, new_kobo: b.priceKobo, reason: 'Bulk update', changed_by: req.user.id, approved_by: req.user.id });
    await db.from('dev_units').update(Object.fromEntries(Object.entries({ status: b.status, price_kobo: b.priceKobo, agent_ids: b.agentIds, construction_status: b.constructionStatus }).filter(([, v]) => v !== undefined))).eq('id', u.id); updated++;
  }
  res.json({ updated, skipped, note: skipped ? `${skipped} reserved or sold unit(s) left unchanged.` : undefined });
});
/** Public project page: what buyers may see. Verification is shown as exactly what was reviewed, never as a title guarantee. */
r.get('/public/projects/:id', async (req, res) => {
  const { data: p } = await db.from('dev_projects').select('id, name, tagline, description, kind, city, area, address, lat, lng, images, amenities, progress_pct, lifecycle, verification_status, completion_date, launch_date, payment_plan, developer_id, published, refund_policy, reservation_fee_kobo, frozen_reservations')
    .eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!p || !p.published) throw notFound('Project not found');
  const [{ data: dev }, { data: ms }, { data: docs }, { data: updates }] = await Promise.all([
    db.from('profiles').select('first_name, last_name, agency_name, avatar_url, nin_verified, business_status').eq('id', p.developer_id).maybeSingle(),
    db.from('dev_milestones').select('stage, title, pct, status, planned_on, revised_on, completed_on, independently_verified').eq('project_id', p.id).eq('published', true).order('position'),
    db.from('dev_project_documents').select('id, kind, title, status, public').eq('project_id', p.id),
    db.from('dev_project_updates').select('title, body, progress_pct, images, created_at').eq('project_id', p.id).eq('internal', false).order('created_at', { ascending: false }).limit(10),
  ]);
  const VER: Record<string, string> = { none: 'Not reviewed yet', submitted: 'Documents submitted for review', authorized: 'Marketing rights reviewed by RentCreeb', verified: 'Project documents reviewed by RentCreeb', rejected: 'Review not passed' };
  res.json({ project: { ...p, developer_id: undefined, reservationsOpen: !p.frozen_reservations, verificationLabel: VER[p.verification_status] ?? p.verification_status },
    developer: dev ? { name: dev.agency_name || nm(dev), avatarUrl: dev.avatar_url, identityVerified: !!dev.nin_verified, businessVerified: dev.business_status === 'verified' } : null,
    milestones: ms ?? [], updates: updates ?? [],
    documents: (docs ?? []).map((d: any) => ({ id: d.id, kind: d.kind, title: d.title, status: d.status, downloadable: d.public })),
    note: 'Reviewing documents is not a legal certification of title. Do your own legal search before paying. Progress is reported by the developer unless marked independently verified.' });
});
/** Public inventory for buyers (and the plot map): availability only, never other buyers' details. */
r.get('/public/projects/:id/units', async (req, res) => {
  const { data: p } = await db.from('dev_projects').select('id, name, published, verification_status, reservation_fee_kobo, refund_policy, reservation_hours, frozen_reservations').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!p || !p.published) throw notFound('Project not found');
  const { data } = await db.from('dev_units').select('id, unit_no, kind, block, floor, sector, bedrooms, bathrooms, size_sqm, plot_width_m, plot_length_m, land_use, price_kobo, status, construction_status, features, dev_phases(name)')
    .eq('project_id', p.id).not('status', 'in', '(draft,withdrawn)').order('position').order('unit_no').limit(2000);
  res.json({ project: { id: p.id, name: p.name, verification: p.verification_status, reservationFeeKobo: Number(p.reservation_fee_kobo), refundPolicy: p.refund_policy, reservationHours: p.reservation_hours, reservationsOpen: !p.frozen_reservations },
    units: (data ?? []).map((u: any) => ({ ...u, status: ['available'].includes(u.status) ? 'available' : ['sold', 'handed_over'].includes(u.status) ? 'sold' : 'reserved' })),
    note: 'Plot dimensions are for choosing a plot, not a survey. Ask for the registered survey before paying.' });
});

// ───────── Reservations (atomic) ─────────
r.post('/units/:id/reserve', ...U, async (req, res) => {
  const b = z.object({ buyerName: z.string().trim().min(2).max(120).optional(), buyerPhone: z.string().max(30).optional(), buyerEmail: z.string().email().optional(), leadId: uuid.optional(), agentId: uuid.optional(), forBuyerId: uuid.optional() }).parse(req.body ?? {});
  const { data: u } = await db.from('dev_units').select('*, dev_projects(*)').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!u) throw notFound('Unit not found');
  const p = (u as any).dev_projects;
  if (p.frozen_reservations) throw forbidden('New reservations on this project are paused', 'FROZEN');
  const staff = await mustProject(req.user.id, p.id, 'sales').catch(() => null);
  if (!staff && (!p.published || !req.user.nin_verified)) throw forbidden(!p.published ? 'This project isn’t open' : 'Verify your identity to reserve a unit', !p.published ? 'NOT_OPEN' : 'VERIFICATION_REQUIRED');
  const buyerId = staff ? b.forBuyerId ?? null : req.user.id;
  const name = staff ? b.buyerName : nm(req.user);
  if (!name) throw badRequest('Who is the buyer?');
  const fee = Number(p.reservation_fee_kobo ?? 0);
  const status = p.reservation_mode !== 'instant' && !staff ? 'pending_approval' : fee > 0 ? 'awaiting_payment' : 'reserved';
  const expires = new Date(Date.now() + Number(p.reservation_hours ?? 72) * 3600e3).toISOString();
  // 1) Claim the unit only if it is still available (conditional update), 2) the unique index stops a second live reservation.
  const { data: claimed } = await db.from('dev_units').update({ status: 'reserved', updated_at: new Date().toISOString() }).eq('id', u.id).eq('status', 'available').select('id').maybeSingle();
  if (!claimed) throw conflict('This unit has just been reserved or sold. Pick another.', 'UNAVAILABLE');
  const { data: resv, error } = await db.from('dev_reservations').insert({ project_id: p.id, unit_id: u.id, buyer_id: buyerId, buyer_name: name, buyer_phone: b.buyerPhone ?? (staff ? null : req.user.phone), buyer_email: b.buyerEmail ?? (staff ? null : req.user.email),
    lead_id: b.leadId ?? null, agent_id: b.agentId ?? null, fee_kobo: fee, status, expires_at: expires, refund_terms: p.refund_policy ?? null, created_by: req.user.id }).select().single();
  if (error) { await db.from('dev_units').update({ status: 'available' }).eq('id', u.id).eq('status', 'reserved'); if (error.code === '23505') throw conflict('This unit has just been reserved. Pick another.', 'UNAVAILABLE'); throw error; }
  await audit(null, req.user.id, 'reservation.created', { reservationId: resv.id, unitId: u.id, status }, p.id);
  if (!staff) void notify(p.developer_id, 'booking_request', 'New unit reservation', `${name} reserved ${u.unit_no} in ${p.name}${status === 'pending_approval' ? ' (needs your approval)' : ''}.`, { reservationId: resv.id });
  res.status(201).json({ reservation: resv, note: fee > 0 ? `Pay ₦${(fee / 100).toLocaleString('en-NG')} within ${p.reservation_hours} hours or the unit is released. The fee is held by RentCreeb until your contract is confirmed. ${p.refund_policy ?? ''}`.trim() : 'Reserved. A reservation is not a completed sale.' });
});
async function reservationFor(id: string, userId: string) {
  const { data: r0 } = await db.from('dev_reservations').select('*, dev_projects(*), dev_units(unit_no, price_kobo)').eq('id', uuid.parse(id)).maybeSingle();
  if (!r0) throw notFound('Reservation not found');
  const staff = await mustProject(userId, r0.project_id).catch(() => null);
  if (!staff && r0.buyer_id !== userId) throw notFound('Reservation not found');
  return { r: r0 as any, staff };
}
r.get('/reservations', ...U, async (req, res) => {
  const q = z.object({ projectId: uuid.optional(), status: z.string().max(20).optional() }).parse(req.query);
  let s = db.from('dev_reservations').select('*, dev_units(unit_no), dev_projects(name)').order('created_at', { ascending: false }).limit(500);
  if (q.projectId) { await mustProject(req.user.id, q.projectId); s = s.eq('project_id', q.projectId); }
  else { const { data: ps } = await db.from('dev_projects').select('id').eq('developer_id', req.user.id); s = s.in('project_id', (ps ?? []).map((p: any) => p.id).concat(['00000000-0000-0000-0000-000000000000'])); }
  if (q.status) s = s.eq('status', q.status);
  res.json({ reservations: await soft(s, [] as any[]) });
});
r.post('/reservations/:id/pay', ...U, requireVerified, moneyLimit, async (req, res) => {
  const { callbackUrl } = z.object({ callbackUrl: z.string().url().max(500).optional() }).parse(req.body ?? {});
  const { r: x } = await reservationFor(String(req.params.id), req.user.id);
  if (x.buyer_id !== req.user.id) throw forbidden('Only the buyer pays the reservation fee');
  if (x.status !== 'awaiting_payment') throw badRequest(x.status === 'reserved' ? 'Already paid' : 'This reservation isn’t waiting for payment', 'BAD_STATE');
  if (Date.parse(x.expires_at) < Date.now()) throw badRequest('This reservation has expired', 'EXPIRED');
  const payment = await createPayment(req.user, 'dev_reservation', Number(x.fee_kobo), { dev_reservation_id: x.id }, { callbackUrl });
  res.json({ payment });
});
r.post('/reservations/:id/:action', ...U, async (req, res) => {
  const action = z.enum(['approve', 'cancel', 'dispute']).parse(req.params.action);
  const b = z.object({ reason: z.string().trim().max(500).optional(), refundKobo: z.number().int().min(0).optional() }).parse(req.body ?? {});
  const { r: x, staff } = await reservationFor(String(req.params.id), req.user.id);
  const now = new Date().toISOString();
  if (action === 'approve') {
    if (!staff || !['owner', 'director', 'sales_director', 'sales_manager', 'finance'].includes(staff.role)) throw forbidden();
    if (x.status !== 'pending_approval') throw badRequest('Not waiting for approval');
    await db.from('dev_reservations').update({ status: Number(x.fee_kobo) > 0 ? 'awaiting_payment' : 'reserved', approved_by: req.user.id, expires_at: new Date(Date.now() + Number(x.dev_projects.reservation_hours) * 3600e3).toISOString(), updated_at: now }).eq('id', x.id);
    if (x.buyer_id) void notify(x.buyer_id, 'booking_confirmed', 'Reservation approved', Number(x.fee_kobo) > 0 ? 'Pay the reservation fee to hold the unit.' : 'Your unit is reserved.', { reservationId: x.id });
    return res.json({ ok: true });
  }
  if (action === 'dispute') {
    if (x.buyer_id !== req.user.id || !b.reason) throw badRequest('Say what’s wrong');
    await db.from('dev_reservations').update({ status: 'disputed', cancel_reason: b.reason, updated_at: now }).eq('id', x.id);
    await db.from('support_cases').insert({ complainant_id: req.user.id, category: 'refund', subject_type: 'payment', subject_id: x.id, against_user_id: x.dev_projects.developer_id, title: 'Reservation dispute', description: b.reason }).then(() => null, () => null);
    return res.json({ status: 'disputed' });
  }
  if (!['pending_approval', 'awaiting_payment', 'reserved'].includes(x.status)) throw badRequest('Already closed');
  if (!staff && x.buyer_id !== req.user.id) throw forbidden();
  await db.from('dev_reservations').update({ status: 'cancelled', cancel_reason: b.reason ?? null, updated_at: now }).eq('id', x.id);
  await db.from('dev_units').update({ status: 'available' }).eq('id', x.unit_id).eq('status', 'reserved');
  // A paid fee goes back to the buyer: in full when the developer cancels; per the stated policy (developer sets the amount) when the buyer cancels.
  const { data: held } = await db.from('escrows').select('id, amount_kobo, status').eq('kind', 'dev_reservation').eq('payment_id', x.payment_id ?? '00000000-0000-0000-0000-000000000000').eq('status', 'held').maybeSingle().then((y) => y, () => ({ data: null }));
  let refunded = 0;
  if (held) {
    const amount = staff ? Math.min(Number(held.amount_kobo), b.refundKobo ?? Number(held.amount_kobo)) : Number(held.amount_kobo);
    if (!staff || amount > 0) { await refundEscrow(held.id, amount).catch(() => null); refunded = amount; }
  }
  await audit(null, req.user.id, 'reservation.cancelled', { reservationId: x.id, refundedKobo: refunded, by: staff ? 'developer' : 'buyer' }, x.project_id);
  const other = staff ? x.buyer_id : x.dev_projects.developer_id;
  if (other) void notify(other, 'booking_cancelled', 'Reservation cancelled', `${x.dev_units?.unit_no ?? 'Unit'} in ${x.dev_projects.name}${refunded ? `. ₦${(refunded / 100).toLocaleString('en-NG')} refunded.` : '.'}`, { reservationId: x.id });
  res.json({ status: 'cancelled', refundedKobo: refunded });
});

// ───────── Sales: offer → (discount approval) → contract → active → completed ─────────
const PLAN = z.array(z.object({ label: z.string().trim().min(1).max(80), dueOn: day, amountKobo: kobo })).max(120);
r.post('/reservations/:id/convert', ...U, async (req, res) => {
  const b = z.object({ discountKobo: z.number().int().min(0).default(0), plan: PLAN.optional(), planTemplate: z.object({ depositPct: z.number().min(0).max(100), finalPct: z.number().min(0).max(100), instalments: z.number().int().min(0).max(120), firstDue: day, everyMonths: z.number().int().min(1).max(12) }).optional(),
    agentId: uuid.optional(), commissionPct: z.number().min(0).max(20).optional(), offerDays: z.number().int().min(1).max(60).default(14) }).parse(req.body);
  const { r: x, staff } = await reservationFor(String(req.params.id), req.user.id);
  if (!staff || !['owner', 'director', 'sales_director', 'sales_manager', 'sales_rep'].includes(staff.role)) throw forbidden();
  if (!['reserved', 'awaiting_payment'].includes(x.status)) throw badRequest('Only a live reservation becomes a sale');
  const list = Number(x.dev_units.price_kobo);
  if (b.discountKobo >= list) throw badRequest('The discount can’t be the whole price');
  const contract = list - b.discountKobo;
  const discountNeedsApproval = b.discountKobo > 0 && b.discountKobo > staff.approvalLimitKobo;
  let plan;
  try { plan = validatePlan(contract, b.plan ?? (b.planTemplate ? planFromPercents(contract, b.planTemplate) : [{ label: 'Full payment', dueOn: today(), amountKobo: contract }])); } catch (e: any) { throw badRequest(e.message, 'BAD_PLAN'); }
  const { data: sale, error } = await db.from('dev_sales').insert({ project_id: x.project_id, unit_id: x.unit_id, reservation_id: x.id, buyer_id: x.buyer_id, buyer_name: x.buyer_name, buyer_phone: x.buyer_phone, buyer_email: x.buyer_email,
    list_price_kobo: list, discount_kobo: b.discountKobo, discount_status: b.discountKobo ? (discountNeedsApproval ? 'pending' : 'approved') : 'none', discount_approved_by: b.discountKobo && !discountNeedsApproval ? req.user.id : null,
    contract_value_kobo: contract, status: discountNeedsApproval ? 'offer' : 'approved', offer_expires_at: new Date(Date.now() + b.offerDays * 864e5).toISOString(),
    agent_id: b.agentId ?? x.agent_id ?? null, commission_pct: b.commissionPct ?? null, created_by: req.user.id }).select().single();
  if (error) { if (error.code === '23505') throw conflict('This unit already has a sale in progress'); throw error; }
  await db.from('dev_installments').insert(plan.map((p, i) => ({ sale_id: sale.id, position: i, label: p.label, due_on: p.dueOn, amount_kobo: p.amountKobo })));
  await db.from('dev_reservations').update({ status: 'converted', updated_at: new Date().toISOString() }).eq('id', x.id);
  await db.from('dev_units').update({ status: 'offer' }).eq('id', x.unit_id);
  const applied = await releaseReservationFee(x.id, sale.id);
  await audit(null, req.user.id, 'sale.offer_created', { saleId: sale.id, contract, discount: b.discountKobo, discountNeedsApproval, reservationFeeApplied: applied }, x.project_id);
  if (x.buyer_id) void notify(x.buyer_id, 'booking_confirmed', 'Your purchase offer', `${x.dev_units.unit_no}: ₦${(contract / 100).toLocaleString('en-NG')} with a payment plan. Review it in My purchases.`, { saleId: sale.id });
  res.status(201).json({ sale, reservationFeeAppliedKobo: applied, note: discountNeedsApproval ? 'The discount is above your approval limit: a director must approve it before the offer goes out.' : undefined });
});
async function saleFor(id: string, userId: string) {
  const { data: s } = await db.from('dev_sales').select('*, dev_units(unit_no, kind, block, floor, size_sqm, price_kobo), dev_projects(id, name, developer_id, refund_policy)').eq('id', uuid.parse(id)).maybeSingle();
  if (!s) throw notFound('Sale not found');
  const staff = await mustProject(userId, s.project_id).catch(() => null);
  if (!staff && s.buyer_id !== userId) throw notFound('Sale not found');
  return { s: s as any, staff };
}
r.get('/sales', ...U, async (req, res) => {
  const q = z.object({ projectId: uuid.optional(), status: z.string().max(20).optional() }).parse(req.query);
  let pids: string[];
  if (q.projectId) { await mustProject(req.user.id, q.projectId); pids = [q.projectId]; } else pids = ((await db.from('dev_projects').select('id').eq('developer_id', req.user.id)).data ?? []).map((p: any) => p.id);
  if (!pids.length) return res.json({ sales: [] });
  let s = db.from('dev_sales').select('*, dev_units(unit_no), dev_projects(name)').in('project_id', pids).order('created_at', { ascending: false }).limit(500);
  if (q.status) s = s.eq('status', q.status);
  const sales = await soft(s, [] as any[]);
  const balances = await Promise.all(sales.map((x: any) => saleBalance(x.id)));
  res.json({ sales: sales.map((x: any, i: number) => ({ ...x, balance: balances[i] })) });
});
r.get('/sales/:id', ...U, async (req, res) => {
  const { s, staff } = await saleFor(String(req.params.id), req.user.id);
  const [{ data: ins }, { data: pays }, { data: defects }, { data: ms }] = await Promise.all([
    db.from('dev_installments').select('*').eq('sale_id', s.id).order('due_on').order('position'),
    db.from('dev_buyer_payments').select('id, amount_kobo, source, status, reference, created_at, installment_id, confirmed_at, note').or(`sale_id.eq.${s.id}${s.reservation_id ? `,reservation_id.eq.${s.reservation_id}` : ''}`).order('created_at', { ascending: false }),
    db.from('dev_defects').select('*').eq('sale_id', s.id).order('created_at', { ascending: false }),
    db.from('dev_milestones').select('id, stage, title, pct, status, planned_on, revised_on, completed_on, images, independently_verified, notes').eq('project_id', s.project_id).eq('published', true).order('position'),
  ]);
  res.json({ sale: { ...s, commission_pct: staff ? s.commission_pct : undefined }, role: staff ? staff.role : 'buyer', installments: ins ?? [], payments: (pays ?? []).map((p: any) => ({ ...p, note: staff ? p.note : undefined })),
    defects: defects ?? [], construction: ms ?? [], balance: await saleBalance(s.id),
    notes: { allocation: 'An allocation is the developer’s record of your unit. It is not the same as legal transfer of title.', progress: 'Progress is reported by the developer unless marked independently verified.' } });
});
r.post('/sales/:id/discount/:decision', ...U, async (req, res) => {
  const decision = z.enum(['approve', 'reject']).parse(req.params.decision);
  const { s, staff } = await saleFor(String(req.params.id), req.user.id);
  if (!staff || s.discount_status !== 'pending') throw badRequest('No discount waiting for approval');
  if (s.created_by === req.user.id) throw forbidden('Someone other than the person who offered it must approve the discount');
  if (Number(s.discount_kobo) > staff.approvalLimitKobo) throw forbidden('This discount is above your approval limit');
  if (decision === 'approve') await db.from('dev_sales').update({ discount_status: 'approved', discount_approved_by: req.user.id, status: 'approved', updated_at: new Date().toISOString() }).eq('id', s.id);
  else {
    // Rejected discount: the offer goes back to list price; instalments are rescaled proportionally to keep the plan valid.
    const list = Number(s.list_price_kobo); const ratio = list / Number(s.contract_value_kobo);
    const { data: ins } = await db.from('dev_installments').select('id, amount_kobo').eq('sale_id', s.id).order('position');
    let acc = 0; for (const [i, x] of (ins ?? []).entries()) { const amt = i === (ins ?? []).length - 1 ? list - acc : Math.round(Number(x.amount_kobo) * ratio); acc += amt; await db.from('dev_installments').update({ amount_kobo: amt }).eq('id', x.id); }
    await db.from('dev_sales').update({ discount_status: 'rejected', discount_kobo: 0, contract_value_kobo: list, status: 'approved', updated_at: new Date().toISOString() }).eq('id', s.id);
  }
  await audit(null, req.user.id, `sale.discount_${decision}`, { saleId: s.id, discountKobo: Number(s.discount_kobo) }, s.project_id);
  res.json({ ok: true });
});
r.post('/sales/:id/contract', ...U, async (req, res) => {
  const { path } = z.object({ path: privatePath(req.user.id) }).parse(req.body);
  const { s, staff } = await saleFor(String(req.params.id), req.user.id);
  if (!staff || !['owner', 'director', 'legal', 'sales_director', 'sales_manager'].includes(staff.role)) throw forbidden();
  if (!['approved', 'contract_pending'].includes(s.status)) throw badRequest('The offer must be approved first');
  await db.from('dev_sales').update({ contract_path: path, contract_version: s.contract_path ? Number(s.contract_version) + 1 : 1, developer_signed_at: new Date().toISOString(), buyer_signed_at: null, status: 'contract_pending', updated_at: new Date().toISOString() }).eq('id', s.id);
  await db.from('dev_units').update({ status: 'contract_pending' }).eq('id', s.unit_id);
  if (s.buyer_id) void notify(s.buyer_id, 'booking_confirmed', 'Purchase agreement ready', 'Read it and sign in My purchases.', { saleId: s.id });
  res.json({ ok: true });
});
r.get('/sales/:id/contract', ...U, async (req, res) => {
  const { s } = await saleFor(String(req.params.id), req.user.id);
  if (!s.contract_path) throw notFound('No agreement yet');
  res.json({ url: signPrivateUrl(s.contract_path, 300) });
});
/** Buyer signs (accepts) the purchase agreement and payment plan. Audit: who, when, which version. */
r.post('/sales/:id/sign', ...U, async (req, res) => {
  const { agree } = z.object({ agree: z.literal(true) }).parse(req.body);
  const { s } = await saleFor(String(req.params.id), req.user.id);
  if (s.buyer_id !== req.user.id || s.status !== 'contract_pending') throw badRequest('Nothing for you to sign');
  void agree;
  await db.from('dev_sales').update({ buyer_signed_at: new Date().toISOString(), status: 'active', updated_at: new Date().toISOString() }).eq('id', s.id);
  await audit(null, req.user.id, 'sale.buyer_signed', { saleId: s.id, version: s.contract_version, ip: req.ip }, s.project_id);
  void notify(s.dev_projects.developer_id, 'booking_confirmed', 'Buyer signed', `${s.buyer_name} signed for ${s.dev_units.unit_no}.`, { saleId: s.id });
  res.json({ status: 'active' });
});
r.post('/sales/:id/cancel', ...U, async (req, res) => {
  const { reason } = z.object({ reason: z.string().trim().min(5).max(1000) }).parse(req.body);
  const { s, staff } = await saleFor(String(req.params.id), req.user.id);
  if (!staff || !['owner', 'director'].includes(staff.role)) throw forbidden('A director cancels sales');
  const bal = await saleBalance(s.id);
  if (s.status === 'active' && bal.paidKobo > 0) throw badRequest('Money has been paid on this contract. Resolve refunds through a case first; existing buyer records are never erased.', 'HAS_PAYMENTS');
  await db.from('dev_sales').update({ status: 'cancelled', updated_at: new Date().toISOString() }).eq('id', s.id);
  await db.from('dev_units').update({ status: 'available' }).eq('id', s.unit_id);
  await audit(null, req.user.id, 'sale.cancelled', { saleId: s.id, reason }, s.project_id);
  if (s.buyer_id) void notify(s.buyer_id, 'booking_cancelled', 'Purchase offer cancelled', reason.slice(0, 140), { saleId: s.id });
  res.json({ ok: true });
});

// ───────── Payments: online (remitted to the developer) or offline (the other side confirms) ─────────
r.post('/installments/:id/pay', ...U, requireVerified, moneyLimit, async (req, res) => {
  const b = z.object({ amountKobo: kobo.optional(), callbackUrl: z.string().url().max(500).optional() }).parse(req.body ?? {});
  const { data: i } = await db.from('dev_installments').select('*, dev_sales(id, buyer_id, status)').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!i || (i as any).dev_sales.buyer_id !== req.user.id) throw notFound('Payment not found');
  if (!['active', 'contract_pending', 'approved'].includes((i as any).dev_sales.status)) throw badRequest('This purchase isn’t open for payments');
  const owe = Number(i.amount_kobo) - Number(i.paid_kobo);
  if (owe <= 0) throw badRequest('Already paid');
  const amount = Math.min(owe, b.amountKobo ?? owe);
  res.json({ payment: await createPayment(req.user, 'dev_installment', amount, { dev_installment_id: i.id }, { callbackUrl: b.callbackUrl }) });
});
r.post('/sales/:id/payments', ...U, async (req, res) => {
  const b = z.object({ amountKobo: kobo, installmentId: uuid.optional(), reference: z.string().trim().min(3).max(120), proofPath: privatePath(req.user.id).optional(), note: z.string().max(500).optional() }).parse(req.body);
  const { s, staff } = await saleFor(String(req.params.id), req.user.id);
  if (staff && !['owner', 'director', 'finance'].includes(staff.role)) throw forbidden('Finance records offline payments');
  const p = unwrap(await db.from('dev_buyer_payments').insert({ sale_id: s.id, installment_id: b.installmentId ?? null, amount_kobo: b.amountKobo, source: 'offline', status: 'pending_confirmation', reference: b.reference, proof_path: b.proofPath ?? null, note: b.note ?? null, recorded_by: req.user.id }).select().single());
  const other = staff ? s.buyer_id : s.dev_projects.developer_id;
  if (other) void notify(other, 'payment_success', 'Payment to confirm', `₦${(b.amountKobo / 100).toLocaleString('en-NG')} recorded (${b.reference}). Confirm it or dispute it.`, { saleId: s.id, paymentId: p.id });
  await audit(null, req.user.id, 'payment.recorded_offline', { saleId: s.id, amountKobo: b.amountKobo, reference: b.reference }, s.project_id);
  res.status(201).json({ payment: p, note: 'It counts toward the balance only after the other side confirms it.' });
});
r.post('/payments/:id/:answer', ...U, async (req, res) => {
  const answer = z.enum(['confirm', 'dispute']).parse(req.params.answer);
  const { reason } = z.object({ reason: z.string().trim().max(1000).optional() }).parse(req.body ?? {});
  const { data: p } = await db.from('dev_buyer_payments').select('*').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!p || !p.sale_id) throw notFound('Payment not found');
  const { s, staff } = await saleFor(p.sale_id, req.user.id);
  if (p.status !== 'pending_confirmation') throw badRequest('Already answered');
  if (p.recorded_by === req.user.id) throw forbidden('The other side confirms a payment you recorded');
  if (staff && !['owner', 'director', 'finance'].includes(staff.role)) throw forbidden();
  if (answer === 'dispute' && !reason) throw badRequest('Say what’s wrong');
  await db.from('dev_buyer_payments').update({ status: answer === 'confirm' ? 'confirmed' : 'disputed', confirmed_at: answer === 'confirm' ? new Date().toISOString() : null, note: reason ?? p.note }).eq('id', p.id);
  if (answer === 'confirm') await applyToInstalments(s.id, Number(p.amount_kobo), p.installment_id);
  await audit(null, req.user.id, `payment.${answer}`, { paymentId: p.id, reason }, s.project_id);
  res.json({ ok: true });
});
r.get('/payments/:id/proof', ...U, async (req, res) => {
  const { data: p } = await db.from('dev_buyer_payments').select('sale_id, proof_path').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!p?.proof_path || !p.sale_id) throw notFound('No proof');
  await saleFor(p.sale_id, req.user.id);
  res.json({ url: signPrivateUrl(p.proof_path, 300) });
});

// ───────── Allocation, handover, defects ─────────
r.post('/sales/:id/allocate', ...U, async (req, res) => {
  const { letterPath } = z.object({ letterPath: privatePath(req.user.id).optional() }).parse(req.body ?? {});
  const { s, staff } = await saleFor(String(req.params.id), req.user.id);
  if (!staff || !['owner', 'director', 'inventory', 'legal'].includes(staff.role)) throw forbidden();
  if (s.status !== 'active' && s.status !== 'completed') throw badRequest('Allocate after the contract is signed');
  await db.from('dev_sales').update({ allocation_status: 'allocated', allocation_letter_path: letterPath ?? s.allocation_letter_path, allocated_at: new Date().toISOString() }).eq('id', s.id);
  if (s.buyer_id) void notify(s.buyer_id, 'booking_confirmed', 'Unit allocated', `${s.dev_units.unit_no} is allocated to you. Confirm it in My purchases.`, { saleId: s.id });
  res.json({ ok: true });
});
r.post('/sales/:id/allocation/:answer', ...U, async (req, res) => {
  const answer = z.enum(['confirm', 'amend']).parse(req.params.answer);
  const { s } = await saleFor(String(req.params.id), req.user.id);
  if (s.buyer_id !== req.user.id || s.allocation_status !== 'allocated') throw badRequest('Nothing to confirm');
  await db.from('dev_sales').update({ allocation_status: answer === 'confirm' ? 'confirmed' : 'amendment_requested' }).eq('id', s.id);
  res.json({ ok: true });
});
r.post('/sales/:id/handover', ...U, async (req, res) => {
  const b = z.object({ step: z.enum(['ready', 'schedule', 'inspected', 'complete']), at: z.string().datetime({ offset: true }).optional(), report: z.object({ items: z.array(z.object({ area: z.string().max(80), ok: z.boolean(), note: z.string().max(300).optional() })).max(80), meterReadings: z.string().max(300).optional(), keys: z.string().max(300).optional() }).optional(),
    warrantyMonths: z.number().int().min(0).max(120).default(12) }).parse(req.body);
  const { s, staff } = await saleFor(String(req.params.id), req.user.id);
  if (!staff || !['owner', 'director', 'handover', 'project_manager'].includes(staff.role)) throw forbidden();
  const bal = await saleBalance(s.id);
  if (b.step === 'complete' && bal.outstandingKobo > 0) throw badRequest('The buyer still owes a balance. Handover follows the contract’s conditions.', 'BALANCE_DUE');
  const patch: any = b.step === 'ready' ? { handover_status: 'ready' } : b.step === 'schedule' ? { handover_status: 'inspection_scheduled', handover_inspection_at: b.at ?? null } : b.step === 'inspected' ? { handover_status: 'inspected', handover_report: b.report ?? null } : { handed_over_at: new Date().toISOString() };
  await db.from('dev_sales').update(patch).eq('id', s.id);
  if (s.buyer_id) void notify(s.buyer_id, 'booking_confirmed', b.step === 'complete' ? 'Keys ready: confirm your handover' : 'Handover update', b.step === 'schedule' && b.at ? `Pre-handover inspection: ${new Date(b.at).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lagos' })}` : `Status: ${b.step}`, { saleId: s.id });
  if (b.step === 'complete') await db.from('dev_sales').update({ warranty_until: new Date(Date.now() + b.warrantyMonths * 30.44 * 864e5).toISOString().slice(0, 10) }).eq('id', s.id);
  res.json({ ok: true });
});
r.post('/sales/:id/handover/acknowledge', ...U, async (req, res) => {
  const { s } = await saleFor(String(req.params.id), req.user.id);
  if (s.buyer_id !== req.user.id || !s.handed_over_at) throw badRequest('Nothing to acknowledge yet');
  await db.from('dev_sales').update({ handover_status: 'handed_over', handover_ack_at: new Date().toISOString(), status: 'completed', allocation_status: 'completed' }).eq('id', s.id);
  await db.from('dev_units').update({ status: 'handed_over', construction_status: 'completed' }).eq('id', s.unit_id);
  await audit(null, req.user.id, 'handover.acknowledged', { saleId: s.id }, s.project_id);
  res.json({ status: 'handed_over', warrantyUntil: s.warranty_until });
});
r.post('/sales/:id/defects', ...U, async (req, res) => {
  const b = z.object({ category: z.enum(['structural', 'electrical', 'plumbing', 'waterproofing', 'finishing', 'doors_windows', 'appliances', 'fixtures', 'common_area', 'other']), description: z.string().trim().min(5).max(2000), photos: z.array(z.string().url()).max(10).default([]) }).parse(req.body);
  const { s } = await saleFor(String(req.params.id), req.user.id);
  const d = unwrap(await db.from('dev_defects').insert({ sale_id: s.id, reported_by: req.user.id, category: b.category, description: b.description, photos: b.photos, under_warranty: !s.warranty_until || s.warranty_until >= today() }).select().single());
  void notify(s.dev_projects.developer_id, 'maintenance_request', 'Defect reported', `${s.dev_units.unit_no}: ${b.category}`, { saleId: s.id, defectId: d.id });
  res.status(201).json({ defect: d });
});
r.patch('/defects/:id', ...U, async (req, res) => {
  const b = z.object({ status: z.enum(['reviewing', 'scheduled', 'fixed', 'confirmed', 'disputed', 'closed']), scheduledOn: day.optional(), resolution: z.string().max(2000).optional() }).parse(req.body);
  const { data: d } = await db.from('dev_defects').select('*').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!d) throw notFound('Defect not found');
  const { s, staff } = await saleFor(d.sale_id, req.user.id);
  if (!staff && !['confirmed', 'disputed'].includes(b.status)) throw forbidden('The buyer confirms or disputes the fix');
  if (staff && ['confirmed'].includes(b.status)) throw forbidden('The buyer confirms the fix');
  if (!staff && d.status !== 'fixed') throw badRequest('Nothing to confirm yet');
  await db.from('dev_defects').update({ status: b.status, scheduled_on: b.scheduledOn ?? d.scheduled_on, resolution: b.resolution ?? d.resolution, updated_at: new Date().toISOString() }).eq('id', d.id);
  const other = staff ? s.buyer_id : s.dev_projects.developer_id;
  if (other) void notify(other, 'maintenance_update', 'Defect update', `${s.dev_units.unit_no}: ${b.status}`, { saleId: s.id, defectId: d.id });
  res.json({ ok: true });
});

// ───────── Construction milestones and buyer communication ─────────
r.get('/projects/:id/milestones', ...U, async (req, res) => {
  const a = await mustProject(req.user.id, String(req.params.id));
  res.json({ milestones: await soft(db.from('dev_milestones').select('*').eq('project_id', a.project.id).order('position'), [] as any[]) });
});
r.post('/projects/:id/milestones', ...U, async (req, res) => {
  const b = z.object({ stage: z.string().trim().min(2).max(60), title: z.string().trim().min(2).max(160), phaseId: uuid.optional(), plannedOn: day.optional() }).parse(req.body);
  const a = await mustProject(req.user.id, String(req.params.id), 'construction');
  const { count } = await db.from('dev_milestones').select('id', { count: 'exact', head: true }).eq('project_id', a.project.id);
  res.status(201).json({ milestone: unwrap(await db.from('dev_milestones').insert({ project_id: a.project.id, phase_id: b.phaseId ?? null, stage: b.stage, title: b.title, planned_on: b.plannedOn ?? null, position: count ?? 0 }).select().single()) });
});
r.patch('/milestones/:id', ...U, async (req, res) => {
  const b = z.object({ pct: z.number().int().min(0).max(100).optional(), status: z.enum(['planned', 'in_progress', 'completed', 'delayed']).optional(), revisedOn: day.optional(), notes: z.string().max(4000).optional(),
    images: z.array(z.string().url()).max(30).optional(), publish: z.boolean().optional() }).parse(req.body);
  const { data: m } = await db.from('dev_milestones').select('*, dev_projects(name)').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!m) throw notFound('Milestone not found');
  const a = await mustProject(req.user.id, m.project_id, 'construction');
  if (b.revisedOn && !b.notes) throw badRequest('Explain the new date (buyers see this)');
  const now = new Date().toISOString();
  await db.from('dev_milestones').update(Object.fromEntries(Object.entries({ pct: b.pct, status: b.status, revised_on: b.revisedOn, notes: b.notes, images: b.images, published: b.publish, updated_at: now,
    completed_on: b.status === 'completed' ? today() : undefined }).filter(([, v]) => v !== undefined))).eq('id', m.id);
  if (b.publish) {
    await db.from('dev_project_updates').insert({ project_id: m.project_id, milestone_id: m.id, title: `${m.title}: ${b.pct ?? m.pct}%`, body: b.notes ?? m.notes ?? null, progress_pct: b.pct ?? m.pct, images: b.images ?? m.images ?? [], internal: false });
    const { data: avg } = await db.from('dev_milestones').select('pct').eq('project_id', m.project_id);
    const pct = (avg ?? []).length ? Math.round((avg ?? []).reduce((s: number, x: any) => s + Number(x.pct), 0) / (avg ?? []).length) : 0;
    await db.from('dev_projects').update({ progress_pct: pct }).eq('id', m.project_id);
    const { data: buyers } = await db.from('dev_sales').select('buyer_id').eq('project_id', m.project_id).not('status', 'in', '(cancelled)').not('buyer_id', 'is', null);
    for (const x of new Set((buyers ?? []).map((y: any) => y.buyer_id))) void notify(x as string, 'maintenance_update', `${(m as any).dev_projects.name}: construction update`, `${m.title}${b.revisedOn ? ` (new date ${b.revisedOn})` : ''}`, { projectId: m.project_id });
  }
  await audit(null, req.user.id, 'milestone.updated', { milestoneId: m.id, ...b }, m.project_id);
  void a;
  res.json({ ok: true });
});
r.post('/projects/:id/broadcast', ...U, async (req, res) => {
  const b = z.object({ segment: z.enum(['all', 'outstanding', 'fully_paid', 'awaiting_allocation', 'awaiting_handover', 'phase']), phaseId: uuid.optional(), title: z.string().trim().min(3).max(140), body: z.string().trim().min(3).max(2000) }).parse(req.body);
  const a = await mustProject(req.user.id, String(req.params.id), 'marketing').catch(() => mustProject(req.user.id, String(req.params.id), 'handover'));
  let s = db.from('dev_sales').select('id, buyer_id, allocation_status, handover_status, unit_id, dev_units(phase_id)').eq('project_id', a.project.id).not('status', 'in', '(cancelled)').not('buyer_id', 'is', null);
  if (b.segment === 'awaiting_allocation') s = s.eq('allocation_status', 'pending');
  if (b.segment === 'awaiting_handover') s = s.neq('handover_status', 'handed_over');
  const { data } = await s;
  let rows = data ?? [];
  if (b.segment === 'phase') rows = rows.filter((x: any) => x.dev_units?.phase_id === b.phaseId);
  if (b.segment === 'outstanding' || b.segment === 'fully_paid') { const bals = await Promise.all(rows.map((x: any) => saleBalance(x.id))); rows = rows.filter((_, i) => (b.segment === 'outstanding' ? bals[i].outstandingKobo > 0 : bals[i].outstandingKobo === 0)); }
  const to = [...new Set(rows.map((x: any) => x.buyer_id))] as string[];
  // One message each: buyers never see each other's details or balances.
  for (const u of to) void notify(u, 'announcement', b.title, b.body.slice(0, 200), { projectId: a.project.id });
  await audit(null, req.user.id, 'project.broadcast', { segment: b.segment, sentTo: to.length }, a.project.id);
  res.json({ sentTo: to.length });
});

// ───────── Site visits ─────────
r.post('/projects/:id/visits', ...U, async (req, res) => {
  const b = z.object({ visitOn: day, slot: z.string().max(20).optional(), kind: z.enum(['buyer', 'investor', 'agent', 'progress', 'pre_handover', 'defect', 'handover']).default('buyer'), name: z.string().max(120).optional(), phone: z.string().max(30).optional(), safetyAck: z.literal(true) }).parse(req.body);
  const { data: p } = await db.from('dev_projects').select('id, name, developer_id, site_visit_capacity, published').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!p || !p.published) throw notFound('Project not found');
  if (b.visitOn < today()) throw badRequest('Pick a future date');
  const { count } = await db.from('dev_site_visits').select('id', { count: 'exact', head: true }).eq('project_id', p.id).eq('visit_on', b.visitOn).not('status', 'in', '(cancelled,no_show)');
  if ((count ?? 0) >= Number(p.site_visit_capacity)) throw conflict('That day is full. Pick another day.', 'FULL');
  const v = unwrap(await db.from('dev_site_visits').insert({ project_id: p.id, visitor_id: req.user.id, visitor_name: b.name ?? nm(req.user), visitor_phone: b.phone ?? req.user.phone, kind: b.kind, visit_on: b.visitOn, slot: b.slot ?? null,
    ref: `SV-${randomBytes(3).toString('hex').toUpperCase()}`, safety_ack: true }).select().single());
  void notify(p.developer_id, 'booking_request', 'Site visit request', `${v.visitor_name} · ${b.visitOn}${b.slot ? ` ${b.slot}` : ''} · ${p.name}`, { visitId: v.id });
  res.status(201).json({ visit: v, note: 'Bring ID. Construction sites need closed shoes; follow the site officer.' });
});
r.get('/projects/:id/visits', ...U, async (req, res) => {
  const a = await mustProject(req.user.id, String(req.params.id));
  res.json({ visits: await soft(db.from('dev_site_visits').select('*').eq('project_id', a.project.id).order('visit_on', { ascending: false }).limit(300), [] as any[]) });
});
r.patch('/visits/:id', ...U, async (req, res) => {
  const b = z.object({ status: z.enum(['confirmed', 'checked_in', 'completed', 'no_show', 'cancelled']), feedback: z.string().max(1000).optional(), assignedTo: uuid.optional() }).parse(req.body);
  const { data: v } = await db.from('dev_site_visits').select('*').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!v) throw notFound('Visit not found');
  const staff = await mustProject(req.user.id, v.project_id).catch(() => null);
  if (!staff && !(v.visitor_id === req.user.id && b.status === 'cancelled')) throw forbidden();
  await db.from('dev_site_visits').update({ status: b.status, feedback: b.feedback ?? v.feedback, assigned_to: b.assignedTo ?? v.assigned_to, checked_in_at: b.status === 'checked_in' ? new Date().toISOString() : v.checked_in_at }).eq('id', v.id);
  if (staff && v.visitor_id && b.status === 'confirmed') void notify(v.visitor_id, 'booking_confirmed', 'Site visit confirmed', `Ref ${v.ref} · ${v.visit_on}`, { visitId: v.id });
  res.json({ ok: true });
});

// ───────── Costs, finance, buyer portal ─────────
r.get('/projects/:id/expenses', ...U, async (req, res) => {
  const a = await mustProject(req.user.id, String(req.params.id), 'finance');
  res.json({ expenses: await soft(db.from('dev_project_expenses').select('*').eq('project_id', a.project.id).order('incurred_on', { ascending: false }).limit(500), [] as any[]), finance: await projectFinance(a.project.id) });
});
r.post('/projects/:id/expenses', ...U, async (req, res) => {
  const b = z.object({ category: z.enum(['land', 'construction', 'materials', 'labour', 'professional', 'approvals', 'infrastructure', 'marketing', 'commission', 'legal', 'admin', 'financing', 'other']), amountKobo: kobo,
    committed: z.boolean().default(false), paid: z.boolean().default(true), vendor: z.string().max(160).optional(), incurredOn: day.optional(), note: z.string().max(1000).optional(), receiptPath: privatePath(req.user.id).optional() }).parse(req.body);
  const a = await mustProject(req.user.id, String(req.params.id), 'finance');
  const e = unwrap(await db.from('dev_project_expenses').insert({ project_id: a.project.id, category: b.category, amount_kobo: b.amountKobo, committed: b.committed, paid: b.paid, vendor: b.vendor ?? null, incurred_on: b.incurredOn ?? today(), note: b.note ?? null, receipt_path: b.receiptPath ?? null, recorded_by: req.user.id }).select().single());
  await audit(null, req.user.id, 'expense.recorded', { expenseId: e.id, amountKobo: b.amountKobo }, a.project.id);
  res.status(201).json({ expense: e });
});
r.get('/projects/:id/finance', ...U, async (req, res) => { const a = await mustProject(req.user.id, String(req.params.id), 'finance'); res.json(await projectFinance(a.project.id)); });
r.get('/my-purchases', ...U, async (req, res) => {
  const [{ data: sales }, { data: resv }] = await Promise.all([
    db.from('dev_sales').select('id, status, contract_value_kobo, allocation_status, handover_status, buyer_signed_at, created_at, dev_units(unit_no, kind, block), dev_projects(id, name, progress_pct, city, area)').eq('buyer_id', req.user.id).order('created_at', { ascending: false }),
    db.from('dev_reservations').select('id, status, fee_kobo, expires_at, dev_units(unit_no), dev_projects(name, refund_policy)').eq('buyer_id', req.user.id).in('status', ['pending_approval', 'awaiting_payment', 'reserved', 'disputed']).order('created_at', { ascending: false }),
  ]);
  const bals = await Promise.all((sales ?? []).map((s: any) => saleBalance(s.id)));
  res.json({ purchases: (sales ?? []).map((s: any, i: number) => ({ ...s, balance: bals[i] })), reservations: resv ?? [] });
});

export default r;
