import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { db, unwrap } from '../lib/supabase';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { kobo, paginate, uuid } from '../lib/common';
import { authenticate, requireRole } from '../middleware/auth';
import { notify } from '../services/notify';
import { liveFor, sponsoredIds } from '../services/promotions';
import { LEVEL_LABEL, artisanPlan, categories, computeLevel, earningsSummary, mainOf, perfStats, resolveCategory } from '../services/artisanMarket';

/**
 * Artisan business tools (migration 051), mounted at /artisan before the original artisan routes.
 * Auth is per route (not router-wide) so public profile URLs in the original router stay public.
 *  Public: categories, artisan search (sponsored slots labelled), services, slug lookup.
 *  Artisan: services, credentials, plan, level, calendar & schedule settings, route plan, customers (CRM), analytics,
 *           earnings & statements, invoices, quote templates & suggestions, tools, contracts, academy, share link.
 */
const r = Router();
const U: RequestHandler[] = [authenticate];
const A: RequestHandler[] = [authenticate, requireRole('artisan')];
const naira = (k: number) => `₦${(Number(k) / 100).toLocaleString('en-NG')}`;
const name = (p: any) => [p?.first_name, p?.last_name].filter(Boolean).join(' ') || 'Customer';
const needPlan = async (userId: string, what: 'pro' | 'business', feature: string) => {
  const p = await artisanPlan(userId);
  if (!p[what]) throw forbidden(`${feature} is part of Artisan ${what === 'pro' ? 'Pro' : 'Business'}. Upgrade in Business → Plan.`, 'PLAN_REQUIRED');
  return p;
};

// ───────── Public ─────────
r.get('/categories', async (_req, res) => {
  const rows = (await categories()).filter((c) => c.active);
  res.json({ categories: rows.filter((c) => !c.parent_code).map((c) => ({ ...c, services: rows.filter((s) => s.parent_code === c.code) })) });
});

r.get('/by-slug/:slug', async (req, res) => {
  const { data } = await db.from('artisan_profiles').select('user_id').ilike('public_slug', String(req.params.slug)).eq('review_status', 'approved').maybeSingle();
  if (!data) throw notFound('Artisan not found');
  res.json({ id: data.user_id });
});

/** Find artisans. Up to 3 sponsored (paid) profiles first, always labelled; the rest ranked on merit only. */
r.get('/search', async (req, res) => {
  const q = z.object({ category: z.string().optional(), serviceCode: z.string().optional(), area: z.string().optional(), q: z.string().max(80).optional(),
    verified: z.coerce.boolean().optional(), professional: z.coerce.boolean().optional(), level: z.enum(['bronze', 'silver', 'gold', 'elite']).optional(),
    available: z.coerce.boolean().optional(), emergency: z.coerce.boolean().optional() }).parse(req.query);
  const { from, to } = paginate(req.query);
  const rows = await categories();
  const cat = q.serviceCode ? rows.find((c) => c.code === q.serviceCode) : resolveCategory(rows, q.category);
  let query = db.from('artisan_profiles').select('*, p:profiles!artisan_profiles_user_id_fkey(id, first_name, last_name, avatar_url, rating_avg, rating_count, nin_verified, is_suspended)')
    .eq('review_status', 'approved').limit(1000);
  const { data, error } = await query;
  if (error) return res.json({ artisans: [], total: 0 });
  const norm = (v: unknown) => String(v ?? '').toLowerCase();
  const LEVELS = ['none', 'bronze', 'silver', 'gold', 'elite'];
  const area = norm(q.area).trim(); const text = norm(q.q).trim();
  const list = (data ?? []).filter((a: any) => a.p && !a.p.is_suspended && (a.account_status ?? 'active') !== 'suspended')
    .filter((a: any) => !cat || (a.categories ?? []).some((c: string) => c === cat.code || c === mainOf(cat.code) || mainOf(c) === cat.code) || [a.skill_category, ...(a.additional_skills ?? [])].some((s: string) => norm(s).startsWith(norm(cat.name).split(' ')[0])))
    .filter((a: any) => !area || [...(a.service_areas ?? []), ...(a.coverage_lgas ?? []), a.lga, a.state].some((x: string) => norm(x).includes(area) || area.includes(norm(x)) && norm(x).length > 2))
    .filter((a: any) => !text || `${a.business_name ?? ''} ${a.p.first_name} ${a.p.last_name} ${a.skill_category} ${(a.additional_skills ?? []).join(' ')} ${a.bio ?? ''}`.toLowerCase().includes(text))
    .filter((a: any) => !q.verified || a.p.nin_verified)
    .filter((a: any) => !q.professional || a.professional_status === 'verified')
    .filter((a: any) => !q.level || LEVELS.indexOf(a.level ?? 'none') >= LEVELS.indexOf(q.level))
    .filter((a: any) => !q.available || (a.available !== false && (a.availability_status ?? 'available') !== 'unavailable' && !a.bookings_paused))
    .filter((a: any) => !q.emergency || a.emergency_service);
  // Merit: earned level, then rating weighted by how many reviews back it (Bayesian), then availability.
  const merit = (a: any) => LEVELS.indexOf(a.level ?? 'none') * 10 + ((Number(a.p.rating_avg ?? 0) * Number(a.p.rating_count ?? 0) + 3.5 * 5) / (Number(a.p.rating_count ?? 0) + 5)) * 4 + (a.available !== false ? 2 : 0);
  list.sort((x: any, y: any) => merit(y) - merit(x));
  const sponsored = new Set((await sponsoredIds('artisan', { area: q.area ?? null }).catch(() => [] as string[])).slice(0, 3));
  const top = list.filter((a: any) => sponsored.has(a.user_id)).slice(0, 3);
  const ordered = [...top, ...list.filter((a: any) => !top.includes(a))];
  const card = (a: any) => ({
    id: a.user_id, name: a.business_name || `${a.p.first_name ?? ''} ${a.p.last_name ?? ''}`.trim(), personName: `${a.p.first_name ?? ''} ${a.p.last_name ?? ''}`.trim(),
    avatarUrl: a.logo_url || a.p.avatar_url, accountType: a.account_type ?? 'individual', skill: a.skill_category, categories: a.categories ?? [],
    areas: (a.service_areas ?? []).slice(0, 4), rating: Number(a.p.rating_avg ?? 0), reviews: Number(a.p.rating_count ?? 0), yearsExperience: a.years_experience ?? 0,
    level: a.level ?? 'none', levelLabel: LEVEL_LABEL[(a.level ?? 'none') as keyof typeof LEVEL_LABEL], identityVerified: !!a.p.nin_verified,
    professionalVerified: a.professional_status === 'verified', available: a.available !== false && (a.availability_status ?? 'available') !== 'unavailable' && !a.bookings_paused,
    emergency: !!a.emergency_service, responseMinutes: a.avg_response_minutes ?? null, sponsored: sponsored.has(a.user_id),
  });
  res.json({ artisans: ordered.slice(from, to + 1).map(card), total: ordered.length });
});

r.get('/:id/services', async (req, res) => {
  const { data, error } = await db.from('artisan_services').select('*').eq('artisan_id', uuid.parse(req.params.id)).eq('active', true).order('created_at');
  res.json({ services: error ? [] : data ?? [] });
});

// ───────── Plan, level, share link ─────────
r.get('/plan', ...A, async (req, res) => res.json({ plan: await artisanPlan(req.user.id) }));

r.get('/level', ...A, async (req, res) => {
  const s = await perfStats(req.user.id);
  const level = computeLevel(s);
  const next: Record<string, string[]> = {
    none: ['Complete your first job'],
    bronze: ['10 completed jobs', '5 reviews averaging 4.0+'],
    silver: ['40 completed jobs', '20 reviews averaging 4.5+', 'Dispute rate 5% or less', 'Reply to new jobs within a day'],
    gold: ['100 completed jobs', '50 reviews averaging 4.7+', 'Dispute rate 2% or less', 'Professional verification'],
    elite: [],
  };
  res.json({ level, label: LEVEL_LABEL[level], stats: s, nextLevel: next[level], note: 'Levels are earned from your work on RentCreeb. They can’t be bought.' });
});

r.get('/share', ...A, async (req, res) => {
  const { data: ap } = await db.from('artisan_profiles').select('public_slug, business_name').eq('user_id', req.user.id).maybeSingle();
  let slug = ap?.public_slug as string | null;
  if (!slug) {
    const base = String(ap?.business_name || `${req.user.first_name ?? ''}-${req.user.last_name ?? ''}`).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'artisan';
    slug = `${base}-${randomBytes(2).toString('hex')}`;
    await db.from('artisan_profiles').update({ public_slug: slug }).eq('user_id', req.user.id).then(() => null, () => null);
  }
  const url = `https://rentcreeb.com/artisans/${slug}`;
  res.json({ slug, url, text: `Book me on RentCreeb: ${url}. Verified profile, protected payments and reviews from real customers.` });
});

// ───────── Services ─────────
const SERVICE = z.object({
  categoryCode: z.string().min(2).max(60), name: z.string().trim().min(3).max(100), description: z.string().max(2000).optional(),
  pricingModel: z.enum(['fixed', 'hourly', 'per_unit', 'inspection', 'quote']).default('quote'), startingPriceKobo: kobo.optional(), unitLabel: z.string().max(30).optional(),
  estDuration: z.string().max(60).optional(), locations: z.array(z.string().trim().max(60)).max(20).optional(), emergency: z.boolean().optional(), emergencyFeeKobo: z.number().int().min(0).optional(),
  inspectionFeeKobo: z.number().int().min(0).optional(), weekendPct: z.number().int().min(0).max(100).optional(), materialsIncluded: z.boolean().optional(),
  warrantyDays: z.number().int().min(0).max(1825).optional(), warrantyTerms: z.string().max(1000).optional(), requirements: z.string().max(1000).optional(),
  exclusions: z.string().max(1000).optional(), photos: z.array(z.string().url()).max(8).optional(), minJobKobo: z.number().int().min(0).optional(), maxDailyJobs: z.number().int().min(1).max(50).nullable().optional(),
  active: z.boolean().optional(),
});
const serviceRow = (b: Partial<z.infer<typeof SERVICE>>) => Object.fromEntries(Object.entries({
  category_code: b.categoryCode, name: b.name, description: b.description, pricing_model: b.pricingModel, starting_price_kobo: b.startingPriceKobo, unit_label: b.unitLabel,
  est_duration: b.estDuration, locations: b.locations, emergency: b.emergency, emergency_fee_kobo: b.emergencyFeeKobo, inspection_fee_kobo: b.inspectionFeeKobo, weekend_pct: b.weekendPct,
  materials_included: b.materialsIncluded, warranty_days: b.warrantyDays, warranty_terms: b.warrantyTerms, requirements: b.requirements, exclusions: b.exclusions, photos: b.photos,
  min_job_kobo: b.minJobKobo, max_daily_jobs: b.maxDailyJobs, active: b.active,
}).filter(([, v]) => v !== undefined));
r.get('/services', ...A, async (req, res) => {
  const { data, error } = await db.from('artisan_services').select('*').eq('artisan_id', req.user.id).order('created_at');
  res.json({ services: error ? [] : data ?? [] });
});
r.post('/services', ...A, async (req, res) => {
  const b = SERVICE.parse(req.body);
  const rows = await categories();
  if (!rows.some((c) => c.code === b.categoryCode)) throw badRequest('Choose a service from the list');
  const { count } = await db.from('artisan_services').select('id', { count: 'exact', head: true }).eq('artisan_id', req.user.id);
  if ((count ?? 0) >= 40) throw badRequest('You can list up to 40 services');
  const s = unwrap(await db.from('artisan_services').insert({ artisan_id: req.user.id, ...serviceRow(b) }).select().single());
  // Keep the profile's category list in step, so matching and search find them.
  const { data: ap } = await db.from('artisan_profiles').select('categories').eq('user_id', req.user.id).maybeSingle();
  if (ap && !(ap.categories ?? []).includes(b.categoryCode)) await db.from('artisan_profiles').update({ categories: [...(ap.categories ?? []), b.categoryCode] }).eq('user_id', req.user.id);
  res.status(201).json({ service: s });
});
r.patch('/services/:id', ...A, async (req, res) => {
  const b = SERVICE.partial().parse(req.body);
  const { data } = await db.from('artisan_services').update({ ...serviceRow(b), updated_at: new Date().toISOString() }).eq('id', uuid.parse(req.params.id)).eq('artisan_id', req.user.id).select().maybeSingle();
  if (!data) throw notFound('Service not found');
  res.json({ service: data });
});
r.delete('/services/:id', ...A, async (req, res) => {
  await db.from('artisan_services').delete().eq('id', uuid.parse(req.params.id)).eq('artisan_id', req.user.id);
  res.status(204).end();
});

// ───────── Credentials (professional verification) ─────────
r.get('/credentials', ...A, async (req, res) => {
  const [{ data, error }, { data: ap }] = await Promise.all([
    db.from('artisan_credentials').select('id, kind, title, issuer, number, category_codes, issued_on, expires_on, status, review_note, created_at').eq('artisan_id', req.user.id).order('created_at', { ascending: false }),
    db.from('artisan_profiles').select('professional_status, professional_categories, professional_note').eq('user_id', req.user.id).maybeSingle(),
  ]);
  const rows = await categories();
  res.json({ credentials: error ? [] : data ?? [], professional: ap ?? null, highRiskServices: rows.filter((c) => c.high_risk).map((c) => ({ code: c.code, name: c.name })) });
});
r.post('/credentials', ...A, async (req, res) => {
  const b = z.object({ kind: z.enum(['certificate', 'licence', 'insurance', 'association', 'training', 'reference']), title: z.string().trim().min(3).max(120), issuer: z.string().max(120).optional(),
    number: z.string().max(80).optional(), path: z.string().startsWith(`artisan-docs/${req.user.id}/`).optional(), categoryCodes: z.array(z.string().max(60)).max(10).default([]),
    issuedOn: z.coerce.date().optional(), expiresOn: z.coerce.date().optional() }).parse(req.body);
  if (b.expiresOn && b.expiresOn.getTime() < Date.now()) throw badRequest('This document has already expired');
  const c = unwrap(await db.from('artisan_credentials').insert({ artisan_id: req.user.id, kind: b.kind, title: b.title, issuer: b.issuer ?? null, number: b.number ?? null, storage_path: b.path ?? null,
    category_codes: b.categoryCodes, issued_on: b.issuedOn?.toISOString().slice(0, 10) ?? null, expires_on: b.expiresOn?.toISOString().slice(0, 10) ?? null }).select('id, kind, title, status').single());
  // Anything that could clear high-risk work puts the profile in the professional review queue.
  if (['certificate', 'licence', 'association', 'training'].includes(b.kind)) await db.from('artisan_profiles').update({ professional_status: 'submitted' }).eq('user_id', req.user.id).neq('professional_status', 'verified');
  res.status(201).json({ credential: c, message: 'Uploaded. RentCreeb reviews credentials within 2 working days.' });
});
r.delete('/credentials/:id', ...A, async (req, res) => {
  await db.from('artisan_credentials').delete().eq('id', uuid.parse(req.params.id)).eq('artisan_id', req.user.id).neq('status', 'verified');
  res.status(204).end();
});

// ───────── Profile v2 (account type, business, coverage, availability) ─────────
r.patch('/business-profile', ...A, async (req, res) => {
  const b = z.object({
    accountType: z.enum(['individual', 'business', 'contractor', 'specialist']).optional(), businessName: z.string().trim().max(120).nullable().optional(),
    businessRegNo: z.string().trim().max(40).nullable().optional(), businessAddress: z.string().max(300).nullable().optional(), logoUrl: z.string().url().nullable().optional(),
    businessPhone: z.string().max(20).nullable().optional(), businessEmail: z.string().email().nullable().optional(), yearsOperating: z.number().int().min(0).max(100).nullable().optional(),
    employeesCount: z.number().int().min(0).max(100000).nullable().optional(), website: z.string().url().nullable().optional(), socials: z.record(z.string().max(200)).optional(),
    languages: z.array(z.string().max(30)).max(10).optional(), tools: z.array(z.string().max(60)).max(40).optional(), dateOfBirth: z.coerce.date().nullable().optional(),
    emergencyContactName: z.string().max(80).nullable().optional(), emergencyContactPhone: z.string().max(20).nullable().optional(),
    categories: z.array(z.string().max(60)).max(30).optional(), coverageLgas: z.array(z.string().max(60)).max(40).optional(), maxTravelKm: z.number().int().min(1).max(500).nullable().optional(),
    travelOutside: z.boolean().optional(), travelFeeKobo: z.number().int().min(0).optional(), emergencyService: z.boolean().optional(),
    baseLat: z.number().min(-90).max(90).nullable().optional(), baseLng: z.number().min(-180).max(180).nullable().optional(),
    warrantyPolicy: z.string().max(1000).nullable().optional(), portfolioPublic: z.boolean().optional(),
  }).parse(req.body);
  if (b.categories) { const rows = await categories(); const bad = b.categories.filter((c) => !rows.some((x) => x.code === c)); if (bad.length) throw badRequest('Unknown service: ' + bad.join(', ')); }
  const map: Record<string, unknown> = { account_type: b.accountType, business_name: b.businessName, business_reg_no: b.businessRegNo, business_address: b.businessAddress, logo_url: b.logoUrl,
    business_phone: b.businessPhone, business_email: b.businessEmail, years_operating: b.yearsOperating, employees_count: b.employeesCount, website: b.website, socials: b.socials,
    languages: b.languages, tools: b.tools, date_of_birth: b.dateOfBirth ? b.dateOfBirth.toISOString().slice(0, 10) : b.dateOfBirth, emergency_contact_name: b.emergencyContactName,
    emergency_contact_phone: b.emergencyContactPhone, categories: b.categories, coverage_lgas: b.coverageLgas, max_travel_km: b.maxTravelKm, travel_outside: b.travelOutside,
    travel_fee_kobo: b.travelFeeKobo, emergency_service: b.emergencyService, base_lat: b.baseLat, base_lng: b.baseLng, warranty_policy: b.warrantyPolicy, portfolio_public: b.portfolioPublic };
  const patch = Object.fromEntries(Object.entries(map).filter(([, v]) => v !== undefined));
  const { data, error } = await db.from('artisan_profiles').update(patch).eq('user_id', req.user.id).select().maybeSingle();
  if (error) throw badRequest('Could not save. Please try again shortly.', 'NOT_READY');
  if (!data) throw notFound('Create your artisan profile first');
  // Business details changed: business verification starts again (spec §4).
  if (b.businessName !== undefined || b.businessRegNo !== undefined) await db.from('profiles').update({ business_status: b.businessRegNo || b.businessName ? 'submitted' : 'none' }).eq('id', req.user.id).neq('business_status', 'verified').then(() => null, () => null);
  res.json({ artisan: data });
});

r.patch('/schedule-settings', ...A, async (req, res) => {
  const day = z.tuple([z.string().regex(/^\d{2}:\d{2}$/), z.string().regex(/^\d{2}:\d{2}$/)]).nullable();
  const b = z.object({
    availabilityStatus: z.enum(['available', 'busy', 'unavailable']).optional(), bookingsPaused: z.boolean().optional(), maxDailyJobs: z.number().int().min(1).max(50).nullable().optional(),
    minJobKobo: z.number().int().min(0).optional(), emergencyService: z.boolean().optional(),
    workingHours: z.object({ mon: day, tue: day, wed: day, thu: day, fri: day, sat: day, sun: day, breaks: z.string().max(60).optional(), holidays: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(60).optional() }).partial().optional(),
  }).parse(req.body);
  const patch = Object.fromEntries(Object.entries({ availability_status: b.availabilityStatus, bookings_paused: b.bookingsPaused, max_daily_jobs: b.maxDailyJobs, min_job_kobo: b.minJobKobo,
    emergency_service: b.emergencyService, working_hours: b.workingHours, ...(b.availabilityStatus ? { available: b.availabilityStatus !== 'unavailable' } : {}) }).filter(([, v]) => v !== undefined));
  const { error } = await db.from('artisan_profiles').update(patch).eq('user_id', req.user.id);
  if (error) throw badRequest('Could not save. Please try again shortly.', 'NOT_READY');
  res.json({ ok: true });
});

// ───────── Calendar and route ─────────
r.get('/calendar', ...A, async (req, res) => {
  const q = z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() }).parse(req.query);
  const from = q.from ?? new Date(Date.now() - 7 * 864e5); const to = q.to ?? new Date(Date.now() + 45 * 864e5);
  const [{ data: jobs }, { data: ap }, { data: tech }] = await Promise.all([
    db.from('jobs').select('id, title, status, scheduled_at, requested_date, preferred_time, area, urgency, assigned_technician_id, properties(area, address)')
      .eq('artisan_id', req.user.id).not('status', 'in', '(cancelled)').or(`scheduled_at.gte.${from.toISOString()},requested_date.gte.${from.toISOString().slice(0, 10)}`).order('scheduled_at', { ascending: true }).limit(300),
    db.from('artisan_profiles').select('working_hours, max_daily_jobs, availability_status, bookings_paused, emergency_service').eq('user_id', req.user.id).maybeSingle(),
    db.from('jobs').select('id, title, status, scheduled_at, area, properties(area)').eq('assigned_technician_id', req.user.id).neq('artisan_id', req.user.id).gte('scheduled_at', from.toISOString()).limit(100),
  ]);
  const items = [...(jobs ?? []), ...(tech ?? []).map((j: any) => ({ ...j, assignedToMe: true }))]
    .map((j: any) => ({ id: j.id, title: j.title, status: j.status, at: j.scheduled_at ?? (j.requested_date ? `${j.requested_date}T09:00:00.000Z` : null), confirmed: !!j.scheduled_at,
      area: j.area ?? j.properties?.area ?? null, urgent: j.urgency === 'urgent', assignedToMe: !!j.assignedToMe, preferredTime: j.preferred_time ?? null }))
    .filter((x) => x.at && Date.parse(x.at) >= from.getTime() && Date.parse(x.at) <= to.getTime()).sort((a, b) => Date.parse(a.at!) - Date.parse(b.at!));
  // Overlap warnings: confirmed visits less than 2 hours apart.
  const conflicts: string[][] = [];
  const confirmed = items.filter((x) => x.confirmed);
  for (let i = 1; i < confirmed.length; i++) if (Date.parse(confirmed[i].at!) - Date.parse(confirmed[i - 1].at!) < 2 * 3600_000) conflicts.push([confirmed[i - 1].id, confirmed[i].id]);
  res.json({ items, settings: ap ?? null, conflicts });
});

/** Today's visits in a sensible order (nearest next, from where you are) with map links. No tracking. */
r.get('/route', ...A, async (req, res) => {
  const q = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), lat: z.coerce.number().optional(), lng: z.coerce.number().optional() }).parse(req.query);
  const day = q.date ?? new Date(Date.now() + 3600_000).toISOString().slice(0, 10);
  const { data } = await db.from('jobs').select('id, title, scheduled_at, lat, lng, area, address, properties(lat, lng, area, address)').or(`artisan_id.eq.${req.user.id},assigned_technician_id.eq.${req.user.id}`)
    .gte('scheduled_at', `${day}T00:00:00Z`).lte('scheduled_at', `${day}T23:59:59Z`).in('status', ['assigned', 'diagnosing', 'awaiting_approval', 'approved', 'in_progress']);
  const stops = (data ?? []).map((j: any) => ({ id: j.id, title: j.title, at: j.scheduled_at, lat: j.properties?.lat ?? j.lat, lng: j.properties?.lng ?? j.lng, area: j.properties?.area ?? j.area, address: j.properties?.address ?? j.address }));
  const km = (a: any, b: any) => (a.lat == null || b.lat == null ? 9999 : Math.hypot((a.lat - b.lat) * 111, (a.lng - b.lng) * 111 * Math.cos((a.lat * Math.PI) / 180)));
  const ordered: any[] = []; let here: any = q.lat != null ? { lat: q.lat, lng: q.lng } : null; const left = [...stops].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  while (left.length) {
    const i = here ? left.reduce((best, s, k) => (km(here, s) < km(here, left[best]) ? k : best), 0) : 0;
    const s = left.splice(i, 1)[0];
    ordered.push({ ...s, kmFromPrevious: here && s.lat != null ? Math.round(km(here, s) * 10) / 10 : null, mapsUrl: s.lat != null ? `https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lng}` : s.address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(s.address)}` : null });
    if (s.lat != null) here = s;
  }
  const totalKm = ordered.reduce((t, s) => t + (s.kmFromPrevious ?? 0), 0);
  res.json({ date: day, stops: ordered, totalKm: Math.round(totalKm * 10) / 10, estMinutes: Math.round(totalKm * 3.5) });
});

// ───────── Customers (CRM) ─────────
r.get('/customers', ...A, async (req, res) => {
  const plan = await artisanPlan(req.user.id);
  const { data } = await db.from('jobs').select('id, landlord_id, status, title, created_at, completed_at, accepted_quote_id, area, properties(area), customer:profiles!jobs_landlord_id_fkey(id, first_name, last_name, avatar_url)')
    .eq('artisan_id', req.user.id).order('created_at', { ascending: false }).limit(1000);
  const quoteIds = (data ?? []).map((j: any) => j.accepted_quote_id).filter(Boolean);
  const { data: qs } = quoteIds.length ? await db.from('job_quotes').select('id, amount_kobo').in('id', quoteIds) : { data: [] as any[] };
  const amount = new Map((qs ?? []).map((q: any) => [q.id, Number(q.amount_kobo)]));
  const by = new Map<string, any>();
  for (const j of data ?? []) {
    const c = by.get(j.landlord_id) ?? { id: j.landlord_id, name: name((j as any).customer), avatarUrl: (j as any).customer?.avatar_url ?? null, jobs: 0, completed: 0, spentKobo: 0, lastJobAt: j.created_at, lastJobTitle: j.title, areas: new Set<string>() };
    c.jobs++; if (j.status === 'completed') { c.completed++; c.spentKobo += amount.get(j.accepted_quote_id) ?? 0; }
    const area = (j as any).area ?? (j as any).properties?.area; if (area) c.areas.add(area);
    by.set(j.landlord_id, c);
  }
  const { data: notes } = plan.pro ? await db.from('artisan_customer_notes').select('*').eq('artisan_id', req.user.id).then((x) => x, () => ({ data: [] as any[] })) : { data: [] as any[] };
  const noteOf = new Map((notes ?? []).map((n: any) => [n.customer_id, n]));
  const customers = [...by.values()].map((c) => ({ ...c, areas: [...c.areas], repeat: c.completed > 1, ...(plan.pro ? { note: noteOf.get(c.id)?.note ?? null, tags: noteOf.get(c.id)?.tags ?? [] } : { spentKobo: undefined }) }));
  res.json({ customers, advanced: plan.pro, repeatRate: customers.length ? Math.round((customers.filter((c) => c.repeat).length / customers.length) * 100) : 0 });
});
r.get('/customers/:id', ...A, async (req, res) => {
  const cid = uuid.parse(req.params.id);
  const { data: jobs } = await db.from('jobs').select('id, title, status, created_at, completed_at, accepted_quote_id, area, properties(area, title)').eq('artisan_id', req.user.id).eq('landlord_id', cid).order('created_at', { ascending: false });
  if (!jobs?.length) throw notFound('Customer not found');
  const [{ data: p }, plan] = await Promise.all([db.from('profiles').select('id, first_name, last_name, avatar_url').eq('id', cid).maybeSingle(), artisanPlan(req.user.id)]);
  const { data: n } = plan.pro ? await db.from('artisan_customer_notes').select('*').eq('artisan_id', req.user.id).eq('customer_id', cid).maybeSingle().then((x) => x, () => ({ data: null })) : { data: null };
  const { data: qs } = await db.from('job_quotes').select('id, job_id, amount_kobo, status, created_at').eq('artisan_id', req.user.id).in('job_id', jobs.map((j: any) => j.id));
  // Contact details stay in the in-app chat; no phone or email is shown here.
  res.json({ customer: { id: cid, name: name(p), avatarUrl: p?.avatar_url ?? null }, jobs, quotes: qs ?? [], note: n?.note ?? null, tags: n?.tags ?? [], advanced: plan.pro });
});
r.put('/customers/:id/notes', ...A, async (req, res) => {
  await needPlan(req.user.id, 'pro', 'Customer notes');
  const b = z.object({ note: z.string().max(2000).nullable(), tags: z.array(z.string().trim().max(30)).max(10).default([]) }).parse(req.body);
  const cid = uuid.parse(req.params.id);
  const { count } = await db.from('jobs').select('id', { count: 'exact', head: true }).eq('artisan_id', req.user.id).eq('landlord_id', cid);
  if (!count) throw notFound('Customer not found');
  await db.from('artisan_customer_notes').upsert({ artisan_id: req.user.id, customer_id: cid, note: b.note, tags: b.tags, updated_at: new Date().toISOString() });
  res.json({ ok: true });
});

// ───────── Analytics ─────────
r.get('/analytics', ...A, async (req, res) => {
  const plan = await artisanPlan(req.user.id);
  const months = Math.min(Number(req.query.months ?? 6) || 6, plan.pro ? 24 : 3);
  const since = new Date(); since.setMonth(since.getMonth() - months + 1, 1); since.setHours(0, 0, 0, 0);
  const [quotes, jobs, escrows, declines, disputes, reviews] = await Promise.all([
    db.from('job_quotes').select('id, status, amount_kobo, created_at, job_id, jobs(created_at, category, area, properties(area))').eq('artisan_id', req.user.id).neq('status', 'draft').gte('created_at', since.toISOString()),
    db.from('jobs').select('id, status, category, area, landlord_id, started_at, completed_at, created_at, assigned_technician_id, cancelled_at, properties(area)').eq('artisan_id', req.user.id).gte('created_at', since.toISOString()),
    db.from('escrows').select('amount_kobo, fee_kobo, status, released_at, created_at, job_id').eq('payee_id', req.user.id).eq('kind', 'job').gte('created_at', since.toISOString()),
    db.from('job_declines').select('job_id', { count: 'exact', head: true }).eq('artisan_id', req.user.id),
    db.from('job_disputes').select('id, jobs!inner(artisan_id)', { count: 'exact', head: true }).eq('jobs.artisan_id', req.user.id).then((x) => x, () => ({ count: 0 })),
    db.from('job_reviews').select('rating, created_at').eq('reviewee_id', req.user.id).gte('created_at', since.toISOString()),
  ]);
  const q = quotes.data ?? []; const j = jobs.data ?? []; const e = escrows.data ?? [];
  const accepted = q.filter((x: any) => x.status === 'accepted'); const done = j.filter((x: any) => x.status === 'completed');
  const released = e.filter((x: any) => x.status === 'released');
  const revenue = released.reduce((s: number, x: any) => s + Number(x.amount_kobo), 0); const fees = released.reduce((s: number, x: any) => s + Number(x.fee_kobo ?? 0), 0);
  const responses = q.map((x: any) => (Date.parse(x.created_at) - Date.parse(x.jobs?.created_at ?? x.created_at)) / 60000).filter((m: number) => m >= 0).sort((a: number, b: number) => a - b);
  const basic = {
    months, quotesSent: q.length, quotesAccepted: accepted.length, acceptanceRate: q.length ? Math.round((accepted.length / q.length) * 100) : 0,
    jobsCompleted: done.length, completionRate: j.length ? Math.round((done.length / Math.max(1, j.filter((x: any) => x.status !== 'open').length)) * 100) : 0,
    revenueKobo: revenue, netKobo: revenue - fees, commissionKobo: fees, rating: reviews.data?.length ? Math.round(((reviews.data ?? []).reduce((s: number, x: any) => s + x.rating, 0) / reviews.data.length) * 10) / 10 : null,
  };
  if (!plan.pro) return res.json({ ...basic, advanced: false, note: 'Upgrade to Pro for trends, response time, top services and areas, and exports.' });
  const month = (iso: string) => iso.slice(0, 7);
  const trend = new Map<string, { month: string; revenueKobo: number; netKobo: number; jobs: number }>();
  for (let i = 0; i < months; i++) { const d = new Date(since); d.setMonth(since.getMonth() + i); const k = d.toISOString().slice(0, 7); trend.set(k, { month: k, revenueKobo: 0, netKobo: 0, jobs: 0 }); }
  for (const x of released as any[]) { const t = trend.get(month(x.released_at ?? x.created_at)); if (t) { t.revenueKobo += Number(x.amount_kobo); t.netKobo += Number(x.amount_kobo) - Number(x.fee_kobo ?? 0); } }
  for (const x of done as any[]) { const t = trend.get(month(x.completed_at ?? x.created_at)); if (t) t.jobs++; }
  const tally = (xs: any[], key: (x: any) => string | null | undefined) => { const m = new Map<string, number>(); for (const x of xs) { const k = key(x); if (k) m.set(k, (m.get(k) ?? 0) + 1); } return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, n]) => ({ key: k, count: n })); };
  const customers = new Map<string, number>(); for (const x of done as any[]) customers.set(x.landlord_id, (customers.get(x.landlord_id) ?? 0) + 1);
  const durations = done.filter((x: any) => x.started_at && x.completed_at).map((x: any) => (Date.parse(x.completed_at) - Date.parse(x.started_at)) / 3600_000);
  const advanced = {
    ...basic, advanced: true, avgQuoteKobo: q.length ? Math.round(q.reduce((s: number, x: any) => s + Number(x.amount_kobo), 0) / q.length) : 0,
    medianResponseMinutes: responses.length ? Math.round(responses[Math.floor(responses.length / 2)]) : null, jobsDeclined: declines.count ?? 0,
    cancellationRate: j.length ? Math.round((j.filter((x: any) => x.status === 'cancelled').length / j.length) * 100) : 0,
    disputeRate: done.length ? Math.round(((disputes as any).count ?? 0) / done.length * 100) : 0,
    repeatCustomerRate: customers.size ? Math.round(([...customers.values()].filter((n) => n > 1).length / customers.size) * 100) : 0,
    avgJobHours: durations.length ? Math.round((durations.reduce((s: number, x: number) => s + x, 0) / durations.length) * 10) / 10 : null,
    trend: [...trend.values()], topServices: tally(done, (x) => x.category), topAreas: tally(q, (x) => x.jobs?.area ?? x.jobs?.properties?.area),
  };
  if (!plan.business) return res.json(advanced);
  // Business: per technician.
  const { data: team } = await db.from('team_members').select('user_id, artisan_role, member:profiles!team_members_user_id_fkey(first_name, last_name), teams!inner(owner_id)').eq('teams.owner_id', req.user.id).eq('status', 'active');
  const perTech = (team ?? []).filter((m: any) => m.user_id).map((m: any) => {
    const mine = j.filter((x: any) => x.assigned_technician_id === m.user_id);
    const ids = new Set(mine.filter((x: any) => x.status === 'completed').map((x: any) => x.id));
    return { id: m.user_id, name: name(m.member), role: m.artisan_role, assigned: mine.length, completed: ids.size, revenueKobo: released.filter((x: any) => ids.has(x.job_id)).reduce((s: number, x: any) => s + Number(x.amount_kobo), 0) };
  });
  const { data: mats } = await db.from('job_materials').select('qty, unit_cost_kobo, supplied_by, jobs!inner(artisan_id)').eq('jobs.artisan_id', req.user.id).eq('supplied_by', 'artisan').then((x) => x, () => ({ data: [] as any[] }));
  const materialsKobo = (mats ?? []).reduce((s: number, m: any) => s + Math.round(Number(m.qty) * Number(m.unit_cost_kobo)), 0);
  const { data: open } = await db.from('job_invoices').select('total_kobo, paid_kobo').eq('artisan_id', req.user.id).in('status', ['issued', 'partially_paid']).then((x) => x, () => ({ data: [] as any[] }));
  res.json({ ...advanced, business: true, perTechnician: perTech, materialsKobo, estProfitKobo: revenue - fees - materialsKobo,
    outstandingInvoicesKobo: (open ?? []).reduce((s: number, i: any) => s + Number(i.total_kobo) - Number(i.paid_kobo), 0),
    utilisation: perTech.length ? Math.round((perTech.filter((t) => t.assigned > 0).length / perTech.length) * 100) : 0 });
});

// ───────── Earnings, statements, invoices ─────────
r.get('/earnings', ...U, async (req, res) => {
  const summary = await earningsSummary(req.user.id);
  const { data } = await db.from('escrows').select('id, amount_kobo, fee_kobo, status, created_at, released_at, job_id, jobs(title)').eq('payee_id', req.user.id).eq('kind', 'job').order('created_at', { ascending: false }).limit(100);
  res.json({ ...summary, jobs: (data ?? []).map((e: any) => ({ id: e.id, jobId: e.job_id, title: e.jobs?.title ?? 'Job', grossKobo: Number(e.amount_kobo), commissionKobo: Number(e.fee_kobo ?? 0), netKobo: Number(e.amount_kobo) - Number(e.fee_kobo ?? 0), status: e.status, at: e.released_at ?? e.created_at })),
    commissionNote: 'RentCreeb keeps 8% of the labour on completed jobs. Materials and equipment are not charged. Nothing is charged on cancelled jobs.' });
});
/** Statement CSV (Pro: exports). Basic earnings stay free on the Earnings screen. */
r.get('/earnings/statement.csv', ...A, async (req, res) => {
  await needPlan(req.user.id, 'pro', 'Exporting statements');
  const q = z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() }).parse(req.query);
  const from = q.from ?? new Date(new Date().getFullYear(), 0, 1); const to = q.to ?? new Date();
  const { data } = await db.from('escrows').select('created_at, released_at, status, amount_kobo, fee_kobo, jobs(title)').eq('payee_id', req.user.id).eq('kind', 'job').gte('created_at', from.toISOString()).lte('created_at', to.toISOString()).order('created_at');
  const cell = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['Date', 'Job', 'Status', 'Gross (NGN)', 'Commission (NGN)', 'Net (NGN)'], ...(data ?? []).map((e: any) => [(e.released_at ?? e.created_at).slice(0, 10), e.jobs?.title ?? '', e.status, Number(e.amount_kobo) / 100, Number(e.fee_kobo ?? 0) / 100, (Number(e.amount_kobo) - Number(e.fee_kobo ?? 0)) / 100])];
  res.type('text/csv').attachment(`rentcreeb-statement-${from.toISOString().slice(0, 10)}-${to.toISOString().slice(0, 10)}.csv`).send(rows.map((r) => r.map(cell).join(',')).join('\n'));
});
r.get('/invoices', ...U, async (req, res) => {
  const { data, error } = await db.from('job_invoices').select('*, jobs(title)').or(`artisan_id.eq.${req.user.id},customer_id.eq.${req.user.id}`).order('issued_at', { ascending: false }).limit(200);
  if (error) return res.json({ invoices: [] });
  res.json({ invoices: (data ?? []).map((i: any) => ({ ...i, role: i.artisan_id === req.user.id ? 'artisan' : 'customer', commission_kobo: i.artisan_id === req.user.id ? i.commission_kobo : undefined })) });
});

// ───────── Quote templates and suggestions ─────────
r.get('/quote-templates', ...A, async (req, res) => {
  const [{ data, error }, plan] = await Promise.all([db.from('quote_templates').select('*').eq('artisan_id', req.user.id).order('created_at', { ascending: false }), artisanPlan(req.user.id)]);
  res.json({ templates: error ? [] : data ?? [], limit: plan.templates });
});
r.post('/quote-templates', ...A, async (req, res) => {
  const b = z.object({ name: z.string().trim().min(2).max(80), lines: z.array(z.object({ item: z.string().max(120), amountKobo: z.number().int().min(0), kind: z.string().max(20) })).max(40),
    scope: z.string().max(2000).optional(), exclusions: z.string().max(1000).optional(), notes: z.string().max(1000).optional(), warrantyDays: z.number().int().min(0).max(1825).optional(), warrantyTerms: z.string().max(1000).optional() }).parse(req.body);
  const plan = await artisanPlan(req.user.id);
  const { count } = await db.from('quote_templates').select('id', { count: 'exact', head: true }).eq('artisan_id', req.user.id);
  if (plan.templates != null && (count ?? 0) >= plan.templates) throw forbidden(`Your plan saves up to ${plan.templates} templates. Upgrade to Pro for more.`, 'PLAN_LIMIT');
  res.status(201).json({ template: unwrap(await db.from('quote_templates').insert({ artisan_id: req.user.id, name: b.name, lines: b.lines, scope: b.scope ?? null, exclusions: b.exclusions ?? null, notes: b.notes ?? null, warranty_days: b.warrantyDays ?? 0, warranty_terms: b.warrantyTerms ?? null }).select().single()) });
});
r.delete('/quote-templates/:id', ...A, async (req, res) => { await db.from('quote_templates').delete().eq('id', uuid.parse(req.params.id)).eq('artisan_id', req.user.id); res.status(204).end(); });
/** Smart quotation help: typical lines and amounts from past accepted quotes in this category. Suggestions only. */
r.get('/quote-suggest', ...A, async (req, res) => {
  const { category } = z.object({ category: z.string().min(2).max(80) }).parse(req.query);
  const { data } = await db.from('job_quotes').select('amount_kobo, breakdown, artisan_id, jobs!inner(category)').eq('status', 'accepted').ilike('jobs.category', category).order('created_at', { ascending: false }).limit(200);
  const all = data ?? [];
  const med = (xs: number[]) => (xs.length ? xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)] : null);
  const byKind = new Map<string, number[]>();
  for (const q of all) for (const l of (q.breakdown ?? []) as any[]) { const k = l.kind ?? 'labour'; byKind.set(k, [...(byKind.get(k) ?? []), Number(l.amountKobo)]); }
  const mine = all.filter((q: any) => q.artisan_id === req.user.id);
  res.json({ sample: all.length, medianTotalKobo: med(all.map((q: any) => Number(q.amount_kobo))), myMedianKobo: med(mine.map((q: any) => Number(q.amount_kobo))),
    lines: [...byKind.entries()].map(([kind, xs]) => ({ kind, medianKobo: med(xs), count: xs.length })).sort((a, b) => b.count - a.count),
    note: all.length < 5 ? 'Not enough past jobs in this category yet for a reliable guide.' : 'Based on accepted quotes on RentCreeb. Price the job you see; you decide the final quote.' });
});

// ───────── Tools and equipment (Business) ─────────
const TOOL = z.object({ name: z.string().trim().min(2).max(80), condition: z.enum(['new', 'good', 'fair', 'needs_repair', 'retired']).optional(), assignedTo: uuid.nullable().optional(),
  nextServiceOn: z.coerce.date().nullable().optional(), costKobo: z.number().int().min(0).nullable().optional(), rented: z.boolean().optional(), notes: z.string().max(500).nullable().optional() });
const toolRow = (b: Partial<z.infer<typeof TOOL>>) => Object.fromEntries(Object.entries({ name: b.name, condition: b.condition, assigned_to: b.assignedTo, next_service_on: b.nextServiceOn === null ? null : b.nextServiceOn?.toISOString().slice(0, 10), cost_kobo: b.costKobo, rented: b.rented, notes: b.notes }).filter(([, v]) => v !== undefined));
r.get('/tools', ...A, async (req, res) => {
  const { data, error } = await db.from('artisan_tools').select('*').eq('owner_id', req.user.id).order('name');
  res.json({ tools: error ? [] : data ?? [] });
});
r.post('/tools', ...A, async (req, res) => {
  await needPlan(req.user.id, 'business', 'Tool inventory');
  res.status(201).json({ tool: unwrap(await db.from('artisan_tools').insert({ owner_id: req.user.id, ...toolRow(TOOL.parse(req.body)) }).select().single()) });
});
r.patch('/tools/:id', ...A, async (req, res) => {
  const { data } = await db.from('artisan_tools').update(toolRow(TOOL.partial().parse(req.body))).eq('id', uuid.parse(req.params.id)).eq('owner_id', req.user.id).select().maybeSingle();
  if (!data) throw notFound('Tool not found');
  res.json({ tool: data });
});
r.delete('/tools/:id', ...A, async (req, res) => { await db.from('artisan_tools').delete().eq('id', uuid.parse(req.params.id)).eq('owner_id', req.user.id); res.status(204).end(); });

// ───────── Recurring maintenance contracts ─────────
r.get('/contracts', ...U, async (req, res) => {
  const { data, error } = await db.from('maintenance_contracts').select('*, artisan:profiles!maintenance_contracts_artisan_id_fkey(first_name, last_name, avatar_url), customer:profiles!maintenance_contracts_customer_id_fkey(first_name, last_name, avatar_url)')
    .or(`artisan_id.eq.${req.user.id},customer_id.eq.${req.user.id}`).order('created_at', { ascending: false });
  res.json({ contracts: error ? [] : (data ?? []).map((c: any) => ({ ...c, role: c.artisan_id === req.user.id ? 'artisan' : 'customer' })) });
});
r.post('/contracts', ...A, async (req, res) => {
  const b = z.object({ customerId: uuid, title: z.string().trim().min(3).max(120), scope: z.string().trim().min(10).max(3000), categoryCode: z.string().max(60).optional(),
    frequency: z.enum(['monthly', 'quarterly', 'biannual', 'yearly']), priceKobo: kobo, startsOn: z.coerce.date(), endsOn: z.coerce.date().optional(), propertyId: uuid.optional(),
    address: z.string().max(300).optional(), area: z.string().max(80).optional() }).parse(req.body);
  // Only for customers you have already worked with (no cold contracts).
  const { count } = await db.from('jobs').select('id', { count: 'exact', head: true }).eq('artisan_id', req.user.id).eq('landlord_id', b.customerId).eq('status', 'completed');
  if (!count) throw forbidden('Propose contracts to customers you have completed a job for', 'NO_HISTORY');
  const c = unwrap(await db.from('maintenance_contracts').insert({ artisan_id: req.user.id, customer_id: b.customerId, title: b.title, scope: b.scope, category_code: b.categoryCode ?? null, frequency: b.frequency,
    price_kobo: b.priceKobo, starts_on: b.startsOn.toISOString().slice(0, 10), ends_on: b.endsOn?.toISOString().slice(0, 10) ?? null, next_visit_on: b.startsOn.toISOString().slice(0, 10),
    property_id: b.propertyId ?? null, address: b.address ?? null, area: b.area ?? null }).select().single());
  await notify(b.customerId, 'maintenance_update', 'Maintenance contract proposed', `${name(req.user)} proposed “${b.title}”: ${naira(b.priceKobo)} per visit, ${b.frequency}. Review it in My jobs → Contracts.`, { contractId: c.id });
  res.status(201).json({ contract: c });
});
r.post('/contracts/:id/:action', ...U, async (req, res) => {
  const action = z.enum(['accept', 'decline', 'pause', 'resume', 'end']).parse(req.params.action);
  const { data: c } = await db.from('maintenance_contracts').select('*').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!c || ![c.artisan_id, c.customer_id].includes(req.user.id)) throw notFound('Contract not found');
  const allowed: Record<string, [string[], string, boolean]> = { accept: [['proposed'], 'active', true], decline: [['proposed'], 'declined', true], pause: [['active'], 'paused', false], resume: [['paused'], 'active', false], end: [['active', 'paused'], 'ended', false] };
  const [from, to, customerOnly] = allowed[action];
  if (customerOnly && req.user.id !== c.customer_id) throw forbidden('The customer answers a proposal');
  if (!from.includes(c.status)) throw badRequest('Not possible now', 'BAD_STATE');
  await db.from('maintenance_contracts').update({ status: to }).eq('id', c.id);
  const other = req.user.id === c.artisan_id ? c.customer_id : c.artisan_id;
  await notify(other, 'maintenance_update', `Contract ${to}`, `“${c.title}” is now ${to}.`, { contractId: c.id });
  res.json({ status: to });
});

// ───────── Artisan Academy ─────────
r.get('/academy', ...U, async (req, res) => {
  const [{ data: courses, error }, { data: prog }] = await Promise.all([
    db.from('academy_courses').select('id, slug, module, title, summary, minutes, video_url, sort_order').eq('published', true).order('sort_order'),
    db.from('academy_progress').select('course_id, completed_at, score, certificate_no').eq('user_id', req.user.id).then((x) => x, () => ({ data: [] as any[] })),
  ]);
  const done = new Map((prog ?? []).map((p: any) => [p.course_id, p]));
  res.json({ courses: error ? [] : (courses ?? []).map((c: any) => ({ ...c, progress: done.get(c.id) ?? null })), note: 'Course certificates show you completed RentCreeb training. They are not trade or statutory qualifications.' });
});
r.get('/academy/:slug', ...U, async (req, res) => {
  const { data: c } = await db.from('academy_courses').select('*').eq('slug', String(req.params.slug)).eq('published', true).maybeSingle();
  if (!c) throw notFound('Course not found');
  const { data: p } = await db.from('academy_progress').select('*').eq('user_id', req.user.id).eq('course_id', c.id).maybeSingle();
  res.json({ course: { ...c, quiz: (c.quiz ?? []).map((q: any) => ({ q: q.q, options: q.options })) }, progress: p ?? null });
});
r.post('/academy/:slug/complete', ...U, async (req, res) => {
  const { answers } = z.object({ answers: z.array(z.number().int().min(0).max(9)).max(20).default([]) }).parse(req.body ?? {});
  const { data: c } = await db.from('academy_courses').select('id, title, quiz').eq('slug', String(req.params.slug)).eq('published', true).maybeSingle();
  if (!c) throw notFound('Course not found');
  const quiz = (c.quiz ?? []) as any[];
  const right = quiz.filter((q, i) => answers[i] === q.answer).length;
  const score = quiz.length ? Math.round((right / quiz.length) * 100) : 100;
  if (score < 70) return res.json({ passed: false, score, message: `You scored ${score}%. Read the lesson again and retry; 70% passes.` });
  const certificate = `RC-ACAD-${randomBytes(4).toString('hex').toUpperCase()}`;
  const { data: prev } = await db.from('academy_progress').select('certificate_no').eq('user_id', req.user.id).eq('course_id', c.id).maybeSingle();
  await db.from('academy_progress').upsert({ user_id: req.user.id, course_id: c.id, completed_at: new Date().toISOString(), score, certificate_no: prev?.certificate_no ?? certificate });
  res.json({ passed: true, score, certificateNo: prev?.certificate_no ?? certificate, message: `Course complete: ${c.title}.` });
});

export default r;
