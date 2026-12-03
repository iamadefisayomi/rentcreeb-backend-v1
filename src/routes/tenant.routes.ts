import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { db, unwrap } from '../lib/supabase';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { kobo, uuid, fullName } from '../lib/common';
import { authenticate } from '../middleware/auth';
import { notify } from '../services/notify';
import { heldRoles, teamAccess } from '../services/teams';
import { signPrivateUrl } from '../lib/bunny';
import { applyFilters, filtersSchema } from '../lib/propertyFilters';
import { aiEnabled, aiJson } from '../lib/ai';
import { takeAiQuota, giveBackAiQuota } from '../services/aiQuota';
import { tenancyView, TENANCY_SELECT } from '../services/tenancy';
import { affordability, moveInCost, profileCompleteness, recommendScore, tenantRecord, tenancyAccess } from '../services/tenantOS';

/**
 * Tenant OS (migration 053), part 1: reusable tenant profile + references, trust record (identity and rental history
 * kept separate), adaptive dashboard, move-in costs, comparison, recommendations, affordability, rental applications
 * (consented; owners see only what the tenant shared, every document view is logged), inspection reschedule +
 * feedback, lease upload/confirm, AI search and lease summaries. Part 2 (tenantLife.routes.ts): move-out, deposits,
 * households, estate, utilities accounts, complaints, checklists, record challenges.
 */
const r = Router();
const U: RequestHandler[] = [authenticate];
const OWNERS = ['landlord', 'agent', 'estate_manager'];
const nm = (p: any) => fullName(p ?? {}) || 'RentCreeb user';
const isMissing = (e: any) => ['42P01', '42703', 'PGRST204', 'PGRST205'].includes(e?.code);
const PUB_PROP = 'id, title, slug, area, city, state, address, price_kobo, price_period, property_type, bedrooms, bathrooms, parking, amenities, inspection_fee_kobo, is_verified, '
  + 'agency_fee_kobo, legal_fee_kobo, caution_fee_kobo, service_charge_kobo, furnishing, condition, available_from, security_features, authority_status, inspected_at, owner_id, status, created_at, property_media(url, media_type, position)';
const cover = (p: any) => [...(p.property_media ?? [])].sort((a: any, b: any) => (a.position ?? 0) - (b.position ?? 0)).find((m: any) => m.media_type !== 'video')?.url ?? null;
/** Precise verification labels (spec §29): never one generic "verified property". */
const labels = (p: any, owner?: any) => [
  owner?.nin_verified ? 'Lister identity verified' : null,
  owner?.business_status === 'verified' ? 'Business verified' : null,
  p.authority_status === 'approved' ? 'Authority to let reviewed' : null,
  p.inspected_at ? 'Property physically inspected' : null,
].filter(Boolean) as string[];

// ───────── Tenant profile ─────────
const PROFILE = z.object({
  segment: z.enum(['individual', 'family', 'corporate', 'student', 'diaspora']).optional(),
  dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(), occupation: z.string().trim().max(120).nullable().optional(),
  employer: z.string().trim().max(160).nullable().optional(), employmentType: z.enum(['employed', 'self_employed', 'student', 'unemployed', 'retired', 'corporate']).nullable().optional(),
  monthlyIncomeKobo: z.number().int().min(0).nullable().optional(), householdSize: z.number().int().min(1).max(30).nullable().optional(),
  moveInDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(), preferredDurationMonths: z.number().int().min(1).max(120).nullable().optional(),
  preferredLanguage: z.string().max(20).nullable().optional(), currentAddress: z.string().trim().max(300).nullable().optional(),
  emergencyName: z.string().trim().max(120).nullable().optional(), emergencyPhone: z.string().trim().max(30).nullable().optional(), emergencyRelation: z.string().trim().max(60).nullable().optional(),
  companyName: z.string().trim().max(160).nullable().optional(),
  preferences: z.object({ budgetMaxKobo: z.number().int().min(0).optional(), areas: z.array(z.string().max(60)).max(10).optional(), bedrooms: z.number().int().min(0).max(20).optional(),
    amenities: z.array(z.string().max(40)).max(20).optional(), commute: z.string().max(120).optional(), propertyType: z.string().max(40).optional() }).optional(),
});
const toRow = (b: z.infer<typeof PROFILE>) => Object.fromEntries(Object.entries({
  segment: b.segment, date_of_birth: b.dateOfBirth, occupation: b.occupation, employer: b.employer, employment_type: b.employmentType, monthly_income_kobo: b.monthlyIncomeKobo,
  household_size: b.householdSize, move_in_date: b.moveInDate, preferred_duration_months: b.preferredDurationMonths, preferred_language: b.preferredLanguage,
  current_address: b.currentAddress, emergency_name: b.emergencyName, emergency_phone: b.emergencyPhone, emergency_relation: b.emergencyRelation, company_name: b.companyName,
}).filter(([, v]) => v !== undefined));
async function myTenantProfile(userId: string) {
  const { data, error } = await db.from('tenant_profiles').select('*').eq('user_id', userId).maybeSingle();
  if (error && !isMissing(error)) throw error;
  return data as any;
}

r.get('/me', ...U, async (req, res) => {
  const tp = await myTenantProfile(req.user.id);
  res.json({ profile: tp, completeness: profileCompleteness(tp, req.user), record: await tenantRecord(req.user.id) });
});
r.put('/me', ...U, async (req, res) => {
  const b = PROFILE.parse(req.body);
  const prev = await myTenantProfile(req.user.id);
  const row: any = { user_id: req.user.id, ...toRow(b), updated_at: new Date().toISOString() };
  if (b.preferences) row.preferences = { ...(prev?.preferences ?? {}), ...b.preferences };
  const saved = unwrap(await db.from('tenant_profiles').upsert(row, { onConflict: 'user_id' }).select().single());
  const c = profileCompleteness(saved, req.user);
  if (c.complete && !saved.completed_at) await db.from('tenant_profiles').update({ completed_at: new Date().toISOString() }).eq('user_id', req.user.id);
  res.json({ profile: saved, completeness: c });
});
r.get('/record', ...U, async (req, res) => res.json(await tenantRecord(req.user.id)));

// References: the tenant lists them; a RentCreeb landlord can be asked to confirm.
r.get('/references', ...U, async (req, res) => {
  const { data } = await db.from('tenant_references').select('*').eq('tenant_id', req.user.id).order('created_at', { ascending: false });
  res.json({ references: data ?? [] });
});
r.post('/references', ...U, async (req, res) => {
  const b = z.object({ kind: z.enum(['landlord', 'employer', 'personal', 'guarantor']), name: z.string().trim().min(2).max(120), phone: z.string().max(30).optional(), email: z.string().email().optional(),
    relationship: z.string().max(80).optional(), propertyAddress: z.string().max(300).optional(), tenancyId: uuid.optional() }).parse(req.body);
  let refereeId: string | null = null;
  if (b.tenancyId) {
    const { data: t } = await db.from('tenancies').select('id, landlord_id, tenant_id').eq('id', b.tenancyId).maybeSingle();
    if (!t || t.tenant_id !== req.user.id) throw notFound('Tenancy not found');
    refereeId = t.landlord_id;
  }
  const ref = unwrap(await db.from('tenant_references').insert({ tenant_id: req.user.id, kind: b.kind, name: b.name, phone: b.phone ?? null, email: b.email ?? null, relationship: b.relationship ?? null,
    property_address: b.propertyAddress ?? null, tenancy_id: b.tenancyId ?? null, referee_id: refereeId, status: refereeId ? 'requested' : 'listed' }).select().single());
  if (refereeId) void notify(refereeId, 'reference_request', 'Reference requested', `${nm(req.user)} asked you to confirm their tenancy.`, { referenceId: ref.id });
  res.status(201).json({ reference: ref });
});
r.delete('/references/:id', ...U, async (req, res) => { await db.from('tenant_references').delete().eq('id', uuid.parse(req.params.id)).eq('tenant_id', req.user.id); res.status(204).end(); });
// Landlord side: confirm (with an optional comment) or decline. Kept factual; tenants can challenge it.
r.get('/reference-requests', ...U, async (req, res) => {
  const { data } = await db.from('tenant_references').select('*, tenant:profiles!tenant_references_tenant_id_fkey(first_name, last_name), tenancies(lease_start, lease_end, properties(title))')
    .eq('referee_id', req.user.id).order('created_at', { ascending: false }).then((x) => x, () => ({ data: [] as any[] }));
  res.json({ requests: data ?? [] });
});
r.post('/reference-requests/:id', ...U, async (req, res) => {
  const b = z.object({ provide: z.boolean(), comment: z.string().trim().max(1000).optional() }).parse(req.body);
  const { data: ref } = await db.from('tenant_references').select('*').eq('id', uuid.parse(req.params.id)).eq('referee_id', req.user.id).maybeSingle();
  if (!ref) throw notFound('Request not found');
  await db.from('tenant_references').update({ status: b.provide ? 'provided' : 'declined', comment: b.comment ?? null, provided_at: new Date().toISOString() }).eq('id', ref.id);
  void notify(ref.tenant_id, 'reference_request', b.provide ? 'Your reference was confirmed' : 'Reference declined', b.provide ? `${nm(req.user)} confirmed your tenancy.` : `${nm(req.user)} declined to give a reference.`, {});
  res.json({ ok: true });
});

// ───────── Dashboard: adapts to prospective vs active ─────────
r.get('/dashboard', ...U, async (req, res) => {
  const safe = async <T>(p: PromiseLike<{ data: T | null }>, fb: T): Promise<T> => { try { return ((await p).data ?? fb) as T; } catch { return fb; } };
  const today = new Date().toISOString().slice(0, 10);
  const [tenancies, memberships, apps, insp, saved, plans, maint] = await Promise.all([
    safe(db.from('tenancies').select(TENANCY_SELECT).eq('tenant_id', req.user.id).eq('status', 'active'), [] as any[]),
    safe(db.from('tenancy_members').select('tenancy_id, kind, permissions').eq('user_id', req.user.id).eq('status', 'active'), [] as any[]),
    safe(db.from('rental_applications').select('id, status, property_id, updated_at, properties(title)').eq('tenant_id', req.user.id).in('status', ['draft', 'submitted', 'under_review', 'info_requested', 'approved']).order('updated_at', { ascending: false }), [] as any[]),
    safe(db.from('bookings').select('id, scheduled_at, status, reschedule_proposed_at, properties(id, title, area)').eq('tenant_id', req.user.id).gte('scheduled_at', new Date(Date.now() - 864e5).toISOString()).in('status', ['paid', 'confirmed']).order('scheduled_at').limit(5), [] as any[]),
    safe(db.from('saved_properties').select('property_id', { count: 'exact' }).eq('user_id', req.user.id), [] as any[]),
    safe(db.from('rentsave_plans').select('id, name, saved_kobo, target_kobo, status').eq('tenant_id', req.user.id).in('status', ['active', 'paused']), [] as any[]),
    safe(db.from('maintenance_requests').select('id, status').eq('tenant_id', req.user.id).not('status', 'in', '(completed,rejected,cancelled)'), [] as any[]),
  ]);
  const active = tenancies.map(tenancyView);
  const memberOf = memberships.length ? await safe(db.from('tenancies').select('id, properties(id, title, area)').in('id', memberships.map((m: any) => m.tenancy_id)), [] as any[]) : [];
  const propIds = [...active.map((t) => t.property?.id), ...memberOf.map((t: any) => t.properties?.id)].filter(Boolean) as string[];
  const notices = propIds.length ? await safe(db.from('estate_announcements').select('id, kind, title, body, pinned, created_at, property_id').in('property_id', propIds).order('created_at', { ascending: false }).limit(5), [] as any[]) : [];
  // Next actions: what the tenant needs to do now, most urgent first.
  const next: { key: string; label: string; to: string; params?: any; tone: 'danger' | 'warn' | 'primary' }[] = [];
  for (const t of active) {
    if (t.overdueKobo) next.push({ key: 'overdue:' + t.id, label: `Rent overdue on ${t.property?.title ?? 'your home'}`, to: 'RentDashboard', params: { tenancyId: t.id }, tone: 'danger' });
    else if (t.nextDue && t.nextDue.dueDate <= new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10)) next.push({ key: 'due:' + t.id, label: `Rent due ${t.nextDue.dueDate}`, to: 'RentDashboard', params: { tenancyId: t.id }, tone: 'warn' });
    if (t.pendingRenewal) next.push({ key: 'renew:' + t.id, label: 'Review the renewal offer', to: 'RentDashboard', params: { tenancyId: t.id }, tone: 'primary' });
    else if (t.daysRemaining != null && t.daysRemaining <= 90) next.push({ key: 'lease:' + t.id, label: `Lease ends in ${t.daysRemaining} days`, to: 'TenancyHub', params: { id: t.id }, tone: 'warn' });
  }
  for (const a of apps) if (a.status === 'info_requested' || a.status === 'approved') next.push({ key: 'app:' + a.id, label: a.status === 'approved' ? `Offer on ${a.properties?.title ?? 'a property'}: respond` : `More information requested: ${a.properties?.title ?? ''}`, to: 'ApplicationDetail', params: { id: a.id }, tone: 'primary' });
  const tidsAll = tenancies.map((t: any) => t.id);
  const unconfirmed = tidsAll.length ? await safe(db.from('rent_payments').select('id').in('tenancy_id', tidsAll).eq('status', 'paid').eq('confirmation', 'unconfirmed'), [] as any[]) : [];
  if (unconfirmed.length) next.push({ key: 'confirm-rent', label: `Confirm ${unconfirmed.length} payment${unconfirmed.length === 1 ? '' : 's'} your landlord recorded`, to: 'ConfirmPayments', tone: 'primary' });
  for (const b of insp) if (b.reschedule_proposed_at) next.push({ key: 'insp:' + b.id, label: 'New inspection time proposed', to: 'BookingDetail', params: { id: b.id }, tone: 'primary' });
  const state = active.length || memberOf.length ? 'active' : 'prospective';
  let recommended: any[] = [];
  if (state === 'prospective') {
    const tp = await myTenantProfile(req.user.id).catch(() => null);
    const { data } = await db.from('properties').select(PUB_PROP).eq('status', 'approved').eq('listing_visibility', 'public').eq('listed_in', 'for-rent').order('created_at', { ascending: false }).limit(60).then((x) => x, () => ({ data: [] as any[] }));
    recommended = (data ?? []).map((p: any) => ({ p, s: recommendScore(p, tp?.preferences) })).filter((x: any) => x.s >= 0).sort((a: any, b: any) => b.s - a.s).slice(0, 6)
      .map(({ p, s }: any) => ({ id: p.id, title: p.title, area: p.area, priceKobo: Number(p.price_kobo), period: p.price_period, bedrooms: p.bedrooms, cover: cover(p), score: s, moveInKobo: moveInCost(p).totalKobo }));
  }
  res.json({
    state, today, tenancies: active, memberships: memberOf.map((t: any) => ({ tenancyId: t.id, property: t.properties, ...memberships.find((m: any) => m.tenancy_id === t.id) })),
    applications: apps, inspections: insp, savedCount: Array.isArray(saved) ? saved.length : 0,
    rentkeepa: { goals: plans.length, savedKobo: plans.reduce((s: number, p: any) => s + Number(p.saved_kobo), 0) },
    openMaintenance: maint.length, announcements: notices, nextActions: next.slice(0, 6), recommended,
  });
});

// ───────── Discovery: move-in cost, compare, recommendations, affordability ─────────
r.get('/move-in-cost/:propertyId', async (req, res) => {
  const { data: p } = (await db.from('properties').select(PUB_PROP).eq('id', uuid.parse(req.params.propertyId)).eq('status', 'approved').maybeSingle()) as { data: any };
  if (!p) throw notFound('Property not found');
  res.json({ propertyId: p.id, ...moveInCost(p), inspectionFeeKobo: p.inspection_fee_kobo ? Number(p.inspection_fee_kobo) : null });
});
r.get('/compare', async (req, res) => {
  const ids = z.string().max(200).parse(req.query.ids ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!ids.length || ids.length > 4) throw badRequest('Compare between 1 and 4 properties');
  ids.forEach((i) => uuid.parse(i));
  const { data } = await db.from('properties').select(PUB_PROP).in('id', ids).eq('status', 'approved');
  const owners = [...new Set((data ?? []).map((p: any) => p.owner_id))];
  const { data: os } = owners.length ? await db.from('profiles').select('id, nin_verified, business_status').in('id', owners) : { data: [] as any[] };
  res.json({
    properties: ids.map((id) => (data ?? []).find((p: any) => p.id === id)).filter(Boolean).map((p: any) => ({
      id: p.id, title: p.title, area: p.area, city: p.city, cover: cover(p), type: p.property_type, bedrooms: p.bedrooms, bathrooms: p.bathrooms, parking: p.parking,
      furnishing: p.furnishing, condition: p.condition, availableFrom: p.available_from, amenities: p.amenities ?? [], security: p.security_features ?? [],
      rentKobo: Number(p.price_kobo), period: p.price_period, moveIn: moveInCost(p), inspectionFeeKobo: p.inspection_fee_kobo ? Number(p.inspection_fee_kobo) : null,
      verification: labels(p, (os ?? []).find((o: any) => o.id === p.owner_id)),
    })),
  });
});
r.get('/recommendations', ...U, async (req, res) => {
  const tp = await myTenantProfile(req.user.id).catch(() => null);
  const f = filtersSchema.parse({});
  let q = db.from('properties').select(PUB_PROP).eq('status', 'approved').eq('listing_visibility', 'public').neq('listed_in', 'for-sale');
  q = applyFilters(q, f);
  const { data } = await q.order('created_at', { ascending: false }).limit(150);
  const list = (data ?? []).map((p: any) => ({ p, s: recommendScore(p, tp?.preferences) })).filter((x: any) => x.s >= 0).sort((a: any, b: any) => b.s - a.s).slice(0, 20);
  res.json({ hasPreferences: !!tp?.preferences && Object.keys(tp.preferences).some((k) => k !== 'rejected'),
    properties: list.map(({ p, s }: any) => ({ id: p.id, title: p.title, area: p.area, priceKobo: Number(p.price_kobo), period: p.price_period, bedrooms: p.bedrooms, cover: cover(p), score: s, moveInKobo: moveInCost(p).totalKobo })) });
});
r.post('/recommendations/:propertyId/dismiss', ...U, async (req, res) => {
  const id = uuid.parse(req.params.propertyId);
  const tp = await myTenantProfile(req.user.id);
  const prefs = { ...(tp?.preferences ?? {}) }; prefs.rejected = [...new Set([...(prefs.rejected ?? []), id])].slice(-200);
  await db.from('tenant_profiles').upsert({ user_id: req.user.id, preferences: prefs, updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
  res.json({ ok: true });
});
r.post('/affordability', async (req, res) => {
  const b = z.object({ monthlyIncomeKobo: z.number().int().min(0), annualRentKobo: z.number().int().min(0), moveInTotalKobo: z.number().int().min(0).optional(),
    savedKobo: z.number().int().min(0).optional(), monthsUntilDue: z.number().int().min(1).max(60).optional() }).parse(req.body);
  res.json(affordability(b));
});

// ───────── Rental applications ─────────
const APP_SELECT = '*, properties(id, title, area, price_kobo, price_period, owner_id), tenant:profiles!rental_applications_tenant_id_fkey(id, first_name, last_name, avatar_url, nin_verified, phone_verified)';
async function appFor(id: string, userId: string) {
  const { data: a } = await db.from('rental_applications').select(APP_SELECT).eq('id', uuid.parse(id)).maybeSingle();
  if (!a) throw notFound('Application not found');
  if (a.tenant_id === userId) return { a, role: 'tenant' as const };
  if (a.owner_id === userId) return { a, role: 'owner' as const };
  if (await teamAccess(userId, a.owner_id, 'tenancies')) return { a, role: 'owner' as const };
  throw notFound('Application not found');
}
const appEvent = (applicationId: string, actorId: string | null, kind: string, body?: string) => db.from('application_events').insert({ application_id: applicationId, actor_id: actorId, kind, body: body ?? null }).then(() => null, () => null);
async function ownDocs(userId: string, ids: string[]) {
  if (!ids.length) return [];
  const { data } = await db.from('user_documents').select('id').eq('user_id', userId).in('id', ids);
  if ((data ?? []).length !== ids.length) throw badRequest('One of those documents isn’t yours', 'BAD_DOCUMENT');
  return ids;
}
const CONSENT = 'I agree that the property owner (and their authorised team) may see the details and documents I chose for this application, only to decide on it. RentCreeb logs every time a document is opened. I can withdraw at any time.';

r.get('/applications', ...U, async (req, res) => {
  const { data, error } = await db.from('rental_applications').select('id, status, created_at, updated_at, submitted_at, move_in_date, offer_terms, info_request, properties(id, title, area, price_kobo, price_period)')
    .eq('tenant_id', req.user.id).order('updated_at', { ascending: false });
  if (error && !isMissing(error)) throw error;
  res.json({ applications: data ?? [], consentText: CONSENT });
});
r.post('/applications', ...U, async (req, res) => {
  const b = z.object({ propertyId: uuid, moveInDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), durationMonths: z.number().int().min(1).max(120).optional(), householdSize: z.number().int().min(1).max(30).optional(),
    message: z.string().trim().max(1500).optional(), documentIds: z.array(uuid).max(10).default([]), consent: z.boolean().default(false), submit: z.boolean().default(false) }).parse(req.body);
  const { data: p } = await db.from('properties').select('id, title, owner_id, status, listed_in').eq('id', b.propertyId).maybeSingle();
  if (!p || p.status !== 'approved') throw notFound('This property isn’t open for applications');
  if (p.owner_id === req.user.id) throw badRequest('You can’t apply to your own property');
  await ownDocs(req.user.id, b.documentIds);
  const { data: a, error } = await db.from('rental_applications').insert({ property_id: p.id, owner_id: p.owner_id, tenant_id: req.user.id, move_in_date: b.moveInDate ?? null, duration_months: b.durationMonths ?? null,
    household_size: b.householdSize ?? null, message: b.message ?? null, document_ids: b.documentIds }).select().single();
  if (error) { if (error.code === '23505') throw conflict('You already have an open application for this property', 'ALREADY_APPLIED'); throw error; }
  if (b.submit) await submitApp(a.id, req.user, b.consent);
  res.status(201).json({ application: (await appFor(a.id, req.user.id)).a });
});
async function submitApp(id: string, user: any, consent: boolean) {
  if (!consent) throw badRequest('Tick the consent box to share your details with the owner', 'CONSENT_REQUIRED');
  if (!user.nin_verified) throw forbidden('Verify your identity (NIN) before applying', 'VERIFICATION_REQUIRED');
  const tp = await myTenantProfile(user.id);
  const c = profileCompleteness(tp, user);
  if (!c.complete) throw badRequest(`Complete your tenant profile first: ${c.missing.join(', ')}`, 'PROFILE_INCOMPLETE');
  const { a } = await appFor(id, user.id);
  if (!['draft', 'info_requested'].includes(a.status)) throw badRequest('This application has already been sent', 'BAD_STATE');
  // Snapshot what the owner may see. Income is never included: tenants share proof documents instead, if asked.
  const snapshot = { name: nm(user), identityVerified: !!user.nin_verified, phoneVerified: !!user.phone_verified, segment: tp.segment, occupation: tp.occupation, employer: tp.employer,
    employmentType: tp.employment_type, householdSize: a.household_size ?? tp.household_size, moveInDate: a.move_in_date ?? tp.move_in_date, durationMonths: a.duration_months ?? tp.preferred_duration_months,
    companyName: tp.company_name, record: await tenantRecord(user.id).then((r) => ({ level: r.levelLabel, rental: r.rental }), () => null) };
  const now = new Date();
  await db.from('rental_applications').update({ status: 'submitted', snapshot, consent_at: now.toISOString(), consent_text: CONSENT, submitted_at: a.submitted_at ?? now.toISOString(),
    expires_at: new Date(now.getTime() + 30 * 864e5).toISOString(), info_request: null, updated_at: now.toISOString() }).eq('id', id);
  await appEvent(id, user.id, a.status === 'info_requested' ? 'resubmitted' : 'submitted');
  void notify(a.owner_id, 'application', a.status === 'info_requested' ? 'Application updated' : 'New rental application', `${nm(user)} applied for ${a.properties?.title ?? 'your property'}.`, { applicationId: id });
}
r.get('/applications/:id', ...U, async (req, res) => {
  const { a, role } = await appFor(String(req.params.id), req.user.id);
  const { data: events } = await db.from('application_events').select('id, kind, body, created_at, actor_id').eq('application_id', a.id).order('created_at');
  const { data: docs } = a.document_ids?.length ? await db.from('user_documents').select('id, category, title, created_at').in('id', a.document_ids).eq('user_id', a.tenant_id) : { data: [] as any[] };
  if (role === 'owner' && a.status === 'submitted') { await db.from('rental_applications').update({ status: 'under_review', updated_at: new Date().toISOString() }).eq('id', a.id); await appEvent(a.id, req.user.id, 'viewed'); a.status = 'under_review'; }
  // Owners never see a draft, and never the tenant's raw profile: only the submitted snapshot and shared documents.
  if (role === 'owner' && a.status === 'draft') throw notFound('Application not found');
  res.json({ application: role === 'owner' ? { ...a, tenant: { ...a.tenant, phone_verified: undefined } } : a, role, documents: docs ?? [], events: events ?? [], consentText: CONSENT });
});
r.get('/applications/:id/documents/:docId/url', ...U, async (req, res) => {
  const { a, role } = await appFor(String(req.params.id), req.user.id);
  const docId = uuid.parse(req.params.docId);
  if (!(a.document_ids ?? []).includes(docId)) throw notFound('Document not found');
  if (role === 'owner' && !['submitted', 'under_review', 'info_requested', 'approved'].includes(a.status)) throw forbidden('This application is closed; its documents are no longer shared', 'CLOSED');
  const { data: d } = await db.from('user_documents').select('id, storage_path, user_id').eq('id', docId).eq('user_id', a.tenant_id).maybeSingle();
  if (!d) throw notFound('Document not found');
  if (role === 'owner') await db.from('document_access_log').insert({ document_id: d.id, owner_id: a.tenant_id, accessed_by: req.user.id, purpose: 'application', application_id: a.id }).then(() => null, () => null);
  res.json({ url: signPrivateUrl(d.storage_path, 300) });
});
r.patch('/applications/:id', ...U, async (req, res) => {
  const b = z.object({ moveInDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(), durationMonths: z.number().int().min(1).max(120).nullable().optional(),
    householdSize: z.number().int().min(1).max(30).nullable().optional(), message: z.string().trim().max(1500).nullable().optional(), documentIds: z.array(uuid).max(10).optional() }).parse(req.body);
  const { a, role } = await appFor(String(req.params.id), req.user.id);
  if (role !== 'tenant' || !['draft', 'info_requested'].includes(a.status)) throw badRequest('You can only edit a draft, or when more information is requested', 'BAD_STATE');
  if (b.documentIds) await ownDocs(req.user.id, b.documentIds);
  await db.from('rental_applications').update({ move_in_date: b.moveInDate, duration_months: b.durationMonths, household_size: b.householdSize, message: b.message, document_ids: b.documentIds, updated_at: new Date().toISOString() }).eq('id', a.id);
  if (b.documentIds) await appEvent(a.id, req.user.id, 'docs_added');
  res.json({ ok: true });
});
r.post('/applications/:id/submit', ...U, async (req, res) => {
  const { consent } = z.object({ consent: z.boolean().default(false) }).parse(req.body ?? {});
  const { a, role } = await appFor(String(req.params.id), req.user.id);
  if (role !== 'tenant') throw forbidden();
  await submitApp(a.id, req.user, consent);
  res.json({ status: 'submitted' });
});
r.post('/applications/:id/withdraw', ...U, async (req, res) => {
  const { a, role } = await appFor(String(req.params.id), req.user.id);
  if (role !== 'tenant') throw forbidden();
  if (['withdrawn', 'rejected', 'expired', 'offer_accepted', 'offer_declined'].includes(a.status)) throw badRequest('This application is already closed', 'BAD_STATE');
  await db.from('rental_applications').update({ status: 'withdrawn', updated_at: new Date().toISOString() }).eq('id', a.id);
  await appEvent(a.id, req.user.id, 'withdrawn');
  if (a.status !== 'draft') void notify(a.owner_id, 'application', 'Application withdrawn', `${nm(req.user)} withdrew their application for ${a.properties?.title ?? 'your property'}.`, { applicationId: a.id });
  res.json({ status: 'withdrawn' });
});
// Owner side. Decisions are made by a person and recorded with a reason; nothing here is automated.
r.get('/received-applications', ...U, async (req, res) => {
  if (!heldRoles(req.user as any).some((x) => OWNERS.includes(x))) throw forbidden('This is for landlords, agents and property managers');
  const q = z.object({ status: z.string().max(20).optional(), propertyId: uuid.optional() }).parse(req.query);
  let s = db.from('rental_applications').select('id, status, submitted_at, updated_at, move_in_date, household_size, snapshot, property_id, properties(title, area), tenant:profiles!rental_applications_tenant_id_fkey(first_name, last_name, avatar_url, nin_verified)')
    .eq('owner_id', req.user.id).neq('status', 'draft').order('updated_at', { ascending: false }).limit(300);
  if (q.status) s = s.eq('status', q.status);
  if (q.propertyId) s = s.eq('property_id', q.propertyId);
  const { data, error } = await s;
  if (error && !isMissing(error)) throw error;
  res.json({ applications: data ?? [] });
});
r.post('/applications/:id/request-info', ...U, async (req, res) => {
  const b = z.object({ message: z.string().trim().min(5).max(1000), documents: z.array(z.enum(['id', 'employment_letter', 'proof_of_income', 'bank_statement', 'reference', 'guarantor', 'other'])).max(7).default([]) }).parse(req.body);
  const { a, role } = await appFor(String(req.params.id), req.user.id);
  if (role !== 'owner' || !['submitted', 'under_review'].includes(a.status)) throw badRequest('Not open for questions', 'BAD_STATE');
  await db.from('rental_applications').update({ status: 'info_requested', info_request: b.message, requested_docs: b.documents, updated_at: new Date().toISOString() }).eq('id', a.id);
  await appEvent(a.id, req.user.id, 'info_requested', b.message);
  void notify(a.tenant_id, 'application', 'More information requested', b.message.slice(0, 140), { applicationId: a.id });
  res.json({ status: 'info_requested' });
});
r.post('/applications/:id/decide', ...U, async (req, res) => {
  const b = z.object({ decision: z.enum(['approve', 'reject']), note: z.string().trim().max(1000).optional(),
    offer: z.object({ rentKobo: kobo, frequency: z.enum(['monthly', 'quarterly', 'yearly']).default('yearly'), startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), durationMonths: z.number().int().min(1).max(120).default(12),
      depositKobo: z.number().int().min(0).default(0), serviceChargeKobo: z.number().int().min(0).default(0), agencyFeeKobo: z.number().int().min(0).default(0), legalFeeKobo: z.number().int().min(0).default(0),
      conditions: z.string().max(1000).optional() }).optional() }).parse(req.body);
  const { a, role } = await appFor(String(req.params.id), req.user.id);
  if (role !== 'owner' || !['submitted', 'under_review', 'info_requested'].includes(a.status)) throw badRequest('This application can’t be decided now', 'BAD_STATE');
  if (b.decision === 'reject' && !b.note) throw badRequest('Give the applicant a reason', 'REASON_REQUIRED');
  if (b.decision === 'approve' && !b.offer) throw badRequest('Set the terms you’re offering', 'TERMS_REQUIRED');
  const status = b.decision === 'approve' ? 'approved' : 'rejected';
  await db.from('rental_applications').update({ status, decision_note: b.note ?? null, decided_by: req.user.id, decided_at: new Date().toISOString(), offer_terms: b.offer ?? null,
    expires_at: b.decision === 'approve' ? new Date(Date.now() + 14 * 864e5).toISOString() : a.expires_at, updated_at: new Date().toISOString() }).eq('id', a.id);
  await appEvent(a.id, req.user.id, status, b.note);
  void notify(a.tenant_id, 'application', b.decision === 'approve' ? 'Your application was approved 🎉' : 'Application not successful',
    b.decision === 'approve' ? `Review the offer for ${a.properties?.title ?? 'the property'} within 14 days.` : (b.note ?? '').slice(0, 140), { applicationId: a.id });
  res.json({ status });
});
// Tenant accepts the offered terms: the tenancy is created (no money moves here; rent is paid through the rent flow).
r.post('/applications/:id/offer/:answer', ...U, async (req, res) => {
  const answer = z.enum(['accept', 'decline']).parse(req.params.answer);
  const { a, role } = await appFor(String(req.params.id), req.user.id);
  if (role !== 'tenant' || a.status !== 'approved' || !a.offer_terms) throw badRequest('There’s no offer to respond to', 'BAD_STATE');
  if (a.expires_at && Date.parse(a.expires_at) < Date.now()) throw badRequest('This offer has expired', 'EXPIRED');
  if (answer === 'decline') {
    await db.from('rental_applications').update({ status: 'offer_declined', updated_at: new Date().toISOString() }).eq('id', a.id);
    await appEvent(a.id, req.user.id, 'offer_declined');
    void notify(a.owner_id, 'application', 'Offer declined', `${nm(req.user)} declined your offer for ${a.properties?.title ?? 'the property'}.`, { applicationId: a.id });
    return res.json({ status: 'offer_declined' });
  }
  const o = a.offer_terms;
  const end = new Date(o.startDate); end.setMonth(end.getMonth() + Number(o.durationMonths || 12)); end.setDate(end.getDate() - 1);
  const base: any = { property_id: a.property_id, landlord_id: a.owner_id, tenant_id: req.user.id, lease_start: o.startDate, lease_end: end.toISOString().slice(0, 10), rent_kobo: o.rentKobo,
    frequency: o.frequency, next_due_date: o.startDate, status: 'active' };
  let { data: t, error } = await db.from('tenancies').insert({ ...base, deposit_kobo: o.depositKobo ?? 0, service_charge_kobo: o.serviceChargeKobo ?? 0, application_id: a.id }).select('id').single();
  if (error && isMissing(error)) ({ data: t, error } = await db.from('tenancies').insert(base).select('id').single());
  if (error) throw error;
  await db.from('rental_applications').update({ status: 'offer_accepted', tenancy_id: t!.id, updated_at: new Date().toISOString() }).eq('id', a.id);
  // Other open applications on the property are told it's no longer available.
  const { data: others } = await db.from('rental_applications').select('id, tenant_id').eq('property_id', a.property_id).neq('id', a.id).in('status', ['submitted', 'under_review', 'info_requested', 'approved']);
  for (const x of others ?? []) {
    await db.from('rental_applications').update({ status: 'rejected', decision_note: 'The property has been let to another applicant.', updated_at: new Date().toISOString() }).eq('id', x.id);
    void notify(x.tenant_id, 'application', 'Property no longer available', `${a.properties?.title ?? 'A property you applied for'} has been let.`, { applicationId: x.id });
  }
  await appEvent(a.id, req.user.id, 'offer_accepted');
  void notify(a.owner_id, 'application', 'Offer accepted ✅', `${nm(req.user)} accepted. Send the tenancy agreement and first rent invoice from the tenancy.`, { applicationId: a.id, tenancyId: t!.id });
  res.json({ status: 'offer_accepted', tenancyId: t!.id });
});
// The tenant can see who opened their documents.
r.get('/document-access', ...U, async (req, res) => {
  const { data } = await db.from('document_access_log').select('id, purpose, created_at, application_id, user_documents(title, category), viewer:profiles!document_access_log_accessed_by_fkey(first_name, last_name)')
    .eq('owner_id', req.user.id).order('created_at', { ascending: false }).limit(200).then((x) => x, () => ({ data: [] as any[] }));
  res.json({ log: data ?? [] });
});

// ───────── Inspections: reschedule proposals, feedback, share with a trusted contact ─────────
async function bookingFor(id: string, userId: string) {
  const { data: b } = await db.from('bookings').select('*, properties(id, title, address, area, lat, lng)').eq('id', uuid.parse(id)).maybeSingle();
  if (!b) throw notFound('Inspection not found');
  if (b.tenant_id === userId) return { b, role: 'tenant' as const };
  if (b.host_id === userId || b.assigned_agent_id === userId || (await teamAccess(userId, b.host_id, 'bookings'))) return { b, role: 'host' as const };
  throw notFound('Inspection not found');
}
r.post('/inspections/:id/reschedule', ...U, async (req, res) => {
  const x = z.object({ at: z.string().datetime({ offset: true }), note: z.string().trim().max(300).optional() }).parse(req.body);
  const { b, role } = await bookingFor(String(req.params.id), req.user.id);
  if (!['paid', 'confirmed'].includes(b.status)) throw badRequest('Only upcoming inspections can be moved', 'BAD_STATE');
  if (Date.parse(x.at) < Date.now() + 3600e3) throw badRequest('Pick a time at least an hour from now');
  await db.from('bookings').update({ reschedule_proposed_at: x.at, reschedule_by: req.user.id, reschedule_note: x.note ?? null }).eq('id', b.id);
  const other = role === 'tenant' ? b.host_id : b.tenant_id;
  void notify(other, 'booking', 'New inspection time proposed', `${new Date(x.at).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lagos' })} for ${b.properties?.title ?? 'the property'}.`, { bookingId: b.id });
  res.json({ ok: true });
});
r.post('/inspections/:id/reschedule/:answer', ...U, async (req, res) => {
  const answer = z.enum(['accept', 'decline']).parse(req.params.answer);
  const { b } = await bookingFor(String(req.params.id), req.user.id);
  if (!b.reschedule_proposed_at) throw badRequest('No new time was proposed', 'BAD_STATE');
  if (b.reschedule_by === req.user.id) throw badRequest('The other person needs to answer your proposal', 'OWN_PROPOSAL');
  const patch: any = { reschedule_proposed_at: null, reschedule_by: null, reschedule_note: null };
  if (answer === 'accept') patch.scheduled_at = b.reschedule_proposed_at;
  await db.from('bookings').update(patch).eq('id', b.id);
  void notify(b.reschedule_by, 'booking', answer === 'accept' ? 'New inspection time confirmed' : 'New time declined', `${b.properties?.title ?? 'Inspection'}${answer === 'accept' ? ` is now ${new Date(b.reschedule_proposed_at).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lagos' })}` : ' keeps its original time'}.`, { bookingId: b.id });
  res.json({ ok: true, scheduledAt: answer === 'accept' ? b.reschedule_proposed_at : b.scheduled_at });
});
r.post('/inspections/:id/feedback', ...U, async (req, res) => {
  const x = z.object({ rating: z.number().int().min(1).max(5), text: z.string().trim().max(1000).optional() }).parse(req.body);
  const { b, role } = await bookingFor(String(req.params.id), req.user.id);
  if (role !== 'tenant') throw forbidden();
  if (Date.parse(b.scheduled_at) > Date.now()) throw badRequest('You can give feedback after the inspection', 'TOO_EARLY');
  if (b.feedback_at) throw conflict('Feedback already given', 'DONE');
  await db.from('bookings').update({ feedback_rating: x.rating, feedback_text: x.text ?? null, feedback_at: new Date().toISOString() }).eq('id', b.id);
  res.json({ ok: true });
});
/** A message the tenant can send to someone they trust before an inspection. Nothing about the contact is stored. */
r.get('/inspections/:id/share', ...U, async (req, res) => {
  const { b, role } = await bookingFor(String(req.params.id), req.user.id);
  if (role !== 'tenant') throw forbidden();
  const { data: host } = await db.from('profiles').select('first_name, last_name, phone, nin_verified').eq('id', b.assigned_agent_id ?? b.host_id).maybeSingle();
  const when = new Date(b.reschedule_proposed_at ?? b.scheduled_at).toLocaleString('en-NG', { dateStyle: 'full', timeStyle: 'short', timeZone: 'Africa/Lagos' });
  const map = b.properties?.lat ? `https://maps.google.com/?q=${b.properties.lat},${b.properties.lng}` : null;
  res.json({ text: `I’m inspecting a property via RentCreeb.\nWhere: ${b.properties?.title}, ${b.properties?.address ?? b.properties?.area ?? ''}\nWhen: ${when}\nMeeting: ${nm(host)}${host?.nin_verified ? ' (identity verified)' : ''}${host?.phone ? `, ${host.phone}` : ''}${map ? `\nMap: ${map}` : ''}\nRef: ${b.id.slice(0, 8).toUpperCase()}` });
});

// ───────── Leases: all my agreements; upload a signed copy; the other party confirms ─────────
r.get('/leases', ...U, async (req, res) => {
  const { data: ts } = await db.from('tenancies').select('id').or(`tenant_id.eq.${req.user.id},landlord_id.eq.${req.user.id}`);
  const ids = (ts ?? []).map((t: any) => t.id);
  const { data } = ids.length ? await db.from('lease_agreements').select('id, tenancy_id, title, status, sent_at, tenant_signed_at, landlord_signed_at, created_at, tenancies(lease_start, lease_end, status, properties(title))')
    .in('tenancy_id', ids).order('created_at', { ascending: false }) : { data: [] as any[] };
  res.json({ leases: data ?? [] });
});
async function leaseFor(id: string, userId: string) {
  const { data: l } = await db.from('lease_agreements').select('*, tenancies(id, tenant_id, landlord_id, properties(title))').eq('id', uuid.parse(id)).maybeSingle();
  if (!l) throw notFound('Agreement not found');
  const acc = await tenancyAccess(userId, l.tenancy_id);
  if (!acc || !acc.canSign) throw notFound('Agreement not found');
  return { l, acc };
}
r.post('/leases/:id/upload-signed', ...U, async (req, res) => {
  const { path } = z.object({ path: z.string().startsWith(`user-docs/${req.user.id}/`).max(500) }).parse(req.body);
  const { l } = await leaseFor(String(req.params.id), req.user.id);
  if (!['draft', 'sent', 'declined'].includes(l.status)) throw badRequest('This agreement is already signed or void', 'BAD_STATE');
  if (l.status === 'draft' && req.user.id !== l.tenancies.landlord_id) throw notFound('Agreement not found');
  await db.from('lease_agreements').update({ sign_method: 'upload', signed_copy_path: path, signed_copy_by: req.user.id, signed_copy_at: new Date().toISOString(), signed_copy_confirmed_at: null,
    status: 'sent', updated_at: new Date().toISOString() }).eq('id', l.id);
  const other = req.user.id === l.tenancies.landlord_id ? l.tenancies.tenant_id : l.tenancies.landlord_id;
  if (other) void notify(other, 'lease_agreement', 'Signed agreement uploaded', `Check the signed copy of ${l.title} and confirm it.`, { tenancyId: l.tenancy_id, leaseId: l.id });
  res.json({ status: 'awaiting_confirmation' });
});
r.post('/leases/:id/confirm-upload', ...U, async (req, res) => {
  const { l } = await leaseFor(String(req.params.id), req.user.id);
  if (l.sign_method !== 'upload' || !l.signed_copy_path) throw badRequest('There’s no uploaded copy to confirm', 'BAD_STATE');
  if (l.signed_copy_by === req.user.id) throw badRequest('The other party confirms the copy you uploaded', 'OWN_UPLOAD');
  const now = new Date().toISOString(); const meta = { ip: req.ip, userAgent: String(req.headers['user-agent'] ?? '').slice(0, 200), method: 'upload_confirmed' };
  const tenantSide = req.user.id !== l.tenancies.landlord_id;
  await db.from('lease_agreements').update({ status: 'signed', signed_copy_confirmed_at: now, updated_at: now,
    ...(tenantSide ? { tenant_signed_at: now, tenant_signature: 'Signed copy confirmed', tenant_sign_meta: meta } : { landlord_signed_at: now, landlord_signature: 'Signed copy confirmed', landlord_sign_meta: meta }) }).eq('id', l.id);
  void notify(l.signed_copy_by, 'lease_agreement', 'Agreement confirmed ✅', `${l.title} is signed.`, { tenancyId: l.tenancy_id, leaseId: l.id });
  res.json({ status: 'signed' });
});
r.get('/leases/:id/signed-copy', ...U, async (req, res) => {
  const { l } = await leaseFor(String(req.params.id), req.user.id);
  if (!l.signed_copy_path) throw notFound('No signed copy');
  res.json({ url: signPrivateUrl(l.signed_copy_path, 300) });
});
/** Plain-language summary of an agreement. Not legal advice; the agreement itself governs. */
r.post('/leases/:id/summary', ...U, async (req, res) => {
  const { l } = await leaseFor(String(req.params.id), req.user.id);
  const disclaimer = 'This summary is to help you read the agreement. It isn’t legal advice, and the signed agreement is what counts.';
  const clauses = (l.clauses ?? []) as { heading: string; body: string }[];
  const fallback = { summary: clauses.slice(0, 12).map((c) => ({ heading: c.heading, point: String(c.body).split(/(?<=\.)\s/)[0].slice(0, 220) })), flags: [] as string[], disclaimer, ai: false };
  if (!aiEnabled() || !clauses.length || !(await takeAiQuota(req.user.id, 'lease_summary', 5))) return res.json(fallback);
  const text = clauses.map((c) => `## ${c.heading}\n${c.body}`).join('\n\n').slice(0, 14000);
  const out = await aiJson<{ summary: { heading: string; point: string }[]; obligations: string[]; notice: string; renewal: string; flags: string[] }>([
    { role: 'system', content: 'You summarise Nigerian residential tenancy agreements for tenants in plain English. Return JSON {summary:[{heading,point}], obligations:[string], notice:string, renewal:string, flags:[string]}. flags = unusual or unclear terms worth asking about. Never give legal advice or tell the tenant what to sign. Use only the text given.' },
    { role: 'user', content: text },
  ], { maxTokens: 1200 }).catch(() => null);
  if (!out) { await giveBackAiQuota(req.user.id, 'lease_summary'); return res.json(fallback); }
  res.json({ ...out, disclaimer, ai: true });
});

// ───────── AI property search (spec §23A): understands the request, then uses the normal search ─────────
r.post('/ai/search', ...U, async (req, res) => {
  const { text } = z.object({ text: z.string().trim().min(5).max(500) }).parse(req.body);
  const naira = (s: string) => { const m = s.replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*(m|million|k|thousand)?/i); if (!m) return undefined; const n = Number(m[1]) * (/^m/i.test(m[2] ?? '') ? 1e6 : /^(k|t)/i.test(m[2] ?? '') ? 1e3 : 1); return Math.round(n * 100); };
  // Rule-based reading first (works without AI); AI refines it when available.
  let f: any = { beds: Number(text.match(/(\d+)\s*-?\s*(bed|bedroom)/i)?.[1]) || undefined, maxPrice: /₦|naira|\d+\s*(m|million|k)\b/i.test(text) ? naira(text.match(/(?:₦|n)?\s*[\d,.]+\s*(m|million|k|thousand)?/i)?.[0] ?? '') : undefined,
    area: text.match(/\bin\s+([A-Z][\w\s]+?)(?:,|\.|\s+(?:preferably|around|with|for|under|below)|$)/)?.[1]?.trim() };
  if (aiEnabled() && (await takeAiQuota(req.user.id, 'ai_search', 20))) {
    const ai = await aiJson<any>([
      { role: 'system', content: 'Extract Nigerian property search filters from the request. Return JSON {area?:string, city?:string, beds?:number, maxPriceNaira?:number, period?:"year"|"month", type?:string, amenities?:string[], furnishing?:"furnished"|"semi_furnished"|"unfurnished", priorities?:string[]}. amenities only from: water, electricity, security, parking, generator, inverter, internet, pool, gym. Do not invent values.' },
      { role: 'user', content: text },
    ], { maxTokens: 300 }).catch(() => null);
    if (ai) f = { ...f, area: ai.area ?? f.area, city: ai.city, beds: ai.beds ?? f.beds, maxPrice: ai.maxPriceNaira ? Math.round(ai.maxPriceNaira * 100) : f.maxPrice, period: ai.period, furnishing: ai.furnishing, priorities: ai.priorities };
    else await giveBackAiQuota(req.user.id, 'ai_search');
  }
  const filters = filtersSchema.parse({ area: f.area, beds: f.beds, maxPrice: f.maxPrice ? Math.round(f.maxPrice * 1.1) : undefined, period: f.period, furnishing: f.furnishing });
  let q = db.from('properties').select(PUB_PROP).eq('status', 'approved').eq('listing_visibility', 'public').neq('listed_in', 'for-sale');
  q = applyFilters(q, filters);
  const { data } = await q.order('created_at', { ascending: false }).limit(12);
  res.json({
    understood: { area: f.area ?? null, beds: f.beds ?? null, maxPriceKobo: f.maxPrice ?? null, furnishing: f.furnishing ?? null, priorities: f.priorities ?? [] }, filters,
    properties: (data ?? []).map((p: any) => ({ id: p.id, title: p.title, area: p.area, priceKobo: Number(p.price_kobo), period: p.price_period, bedrooms: p.bedrooms, cover: cover(p), moveIn: moveInCost(p) })),
    note: 'Results come from live listings. Inspect before paying anything, and only pay through RentCreeb.',
  });
});

export default r;
export { createHash };
