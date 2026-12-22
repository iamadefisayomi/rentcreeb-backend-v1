import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { tourLinkField } from '../lib/tourLinks';
import { randomBytes } from 'node:crypto';
import { db, unwrap } from '../lib/supabase';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { kobo, paginate, uuid } from '../lib/common';
import { authenticate } from '../middleware/auth';
import { notify } from '../services/notify';
import { teamAccess } from '../services/teams';
import { assertCapacity } from '../services/plans';
import {
  AGENT_LEVEL_LABEL, agentGate, agentPlan, agentStats, authorityValid, availability, computeAgentLevel, findDuplicates, listingQuality, needAgentFeature, requirementScore,
} from '../services/agentOS';

/**
 * Agent OS (migration 052), part 1: profile and specialisations, public profiles and directory, inventory
 * (sourcing, availability, quality, duplicates, collaboration settings, import, bulk), leads / CRM, contacts,
 * inspections (paid bookings + viewings) with check-in and reports. Auth is per route so public pages stay public.
 * Part 2 (agentDeals.routes.ts): offers, deals, commissions, collaboration, agency, developer partners, analytics.
 */
const r = Router();
const U: RequestHandler[] = [authenticate];
const LISTER = ['agent', 'landlord', 'estate_manager'];
const A: RequestHandler[] = [authenticate, (req, _res, next) => { if (!LISTER.includes(req.user.role)) throw forbidden('This is for agents, landlords and property managers'); next(); }];
const name = (p: any) => [p?.first_name, p?.last_name].filter(Boolean).join(' ') || 'RentCreeb user';
export const SPECS = ['residential_rentals', 'residential_sales', 'commercial_leasing', 'commercial_sales', 'land_sales', 'shortlet_brokerage', 'property_investment', 'off_plan_sales', 'estate_sales', 'relocation', 'consultancy', 'management_referrals'] as const;
async function myAgent(userId: string) { const { data } = await db.from('agent_profiles').select('*').eq('user_id', userId).maybeSingle(); return data as any; }
async function gate(req: any, identity = false) {
  const g = agentGate(req.user, await myAgent(req.user.id), { identity });
  if (!g.ok) throw forbidden(g.message, g.code);
}

// ───────── Public: directory and profile ─────────
r.get('/directory', async (req, res) => {
  const q = z.object({ area: z.string().max(60).optional(), specialization: z.enum(SPECS).optional(), q: z.string().max(60).optional(), verified: z.coerce.boolean().optional(), level: z.enum(['bronze', 'silver', 'gold', 'elite']).optional() }).parse(req.query);
  const { from, to } = paginate(req.query);
  const { data, error } = await db.from('agent_profiles').select('*, p:profiles!agent_profiles_user_id_fkey(id, first_name, last_name, avatar_url, rating_avg, rating_count, nin_verified, is_suspended, role)').limit(1000);
  if (error) return res.json({ agents: [], total: 0 });
  const n = (v: unknown) => String(v ?? '').toLowerCase();
  const LV = ['none', 'bronze', 'silver', 'gold', 'elite'];
  const list = (data ?? []).filter((a: any) => a.p && !a.p.is_suspended && a.account_status !== 'suspended' && LISTER.includes(a.p.role))
    .filter((a: any) => !q.area || (a.service_areas ?? []).some((x: string) => n(x).includes(n(q.area)) || n(q.area).includes(n(x))))
    .filter((a: any) => !q.specialization || (a.specializations ?? []).includes(q.specialization))
    .filter((a: any) => !q.q || `${a.display_name ?? ''} ${a.p.first_name} ${a.p.last_name} ${a.title ?? ''}`.toLowerCase().includes(n(q.q)))
    .filter((a: any) => !q.verified || a.p.nin_verified).filter((a: any) => !q.level || LV.indexOf(a.level) >= LV.indexOf(q.level))
    .sort((x: any, y: any) => LV.indexOf(y.level) - LV.indexOf(x.level) || Number(y.p.rating_count) - Number(x.p.rating_count));
  res.json({ total: list.length, agents: list.slice(from, to + 1).map((a: any) => ({ id: a.user_id, name: a.display_name || name(a.p), avatarUrl: a.p.avatar_url, title: a.title, accountType: a.account_type,
    specializations: a.specializations, areas: (a.service_areas ?? []).slice(0, 4), rating: Number(a.p.rating_avg ?? 0), reviews: Number(a.p.rating_count ?? 0), level: a.level, levelLabel: AGENT_LEVEL_LABEL[a.level as keyof typeof AGENT_LEVEL_LABEL],
    identityVerified: !!a.p.nin_verified, professionalVerified: a.professional_status === 'verified' })) });
});
r.get('/by-slug/:slug', async (req, res) => {
  const { data } = await db.from('agent_profiles').select('user_id').eq('public_slug', String(req.params.slug).toLowerCase().slice(0, 80)).maybeSingle();
  if (!data) throw notFound('Agent not found');
  res.json({ id: data.user_id });
});
/** Public profile (§18.1): never private customer data or transaction documents, and no contact details (phone, email,
 * website, social links): people reach agents only through RentCreeb chat and calls. */
r.get('/:id/public', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const [{ data: p }, { data: a }, { data: specs }, listings, deals, { data: reviews }, { data: awards }, { data: creds }, { data: membership }] = await Promise.all([
    db.from('profiles').select('id, first_name, last_name, avatar_url, rating_avg, rating_count, nin_verified, business_status, role, created_at').eq('id', id).maybeSingle(),
    db.from('agent_profiles').select('*').eq('user_id', id).maybeSingle(),
    db.from('agent_specializations').select('code, property_types, transaction_type, areas, min_price_kobo, max_price_kobo, years_experience, description').eq('agent_id', id),
    db.from('properties').select('id', { count: 'exact', head: true }).eq('owner_id', id).eq('status', 'approved'),
    db.from('property_transactions').select('id', { count: 'exact', head: true }).eq('agent_id', id).eq('status', 'completed'),
    db.from('reviews').select('rating, professionalism, communication, accuracy, punctuality, transparency, knowledge').eq('agent_id', id).eq('hidden', false).limit(500),
    db.from('agent_awards').select('award, period').eq('agent_id', id).is('revoked_at', null),
    db.from('agent_credentials').select('kind, title, issuer').eq('agent_id', id).eq('status', 'verified'),
    db.from('team_members').select('teams!inner(id, name, kind, owner_id)').eq('user_id', id).eq('status', 'active').eq('teams.kind', 'agency').maybeSingle(),
  ]);
  if (!p || !LISTER.includes(p.role) || a?.account_status === 'suspended') throw notFound('Agent not found');
  const avg = (k: string) => { const xs = (reviews ?? []).map((r: any) => r[k]).filter((v: any) => v != null); return xs.length ? Math.round((xs.reduce((s: number, v: number) => s + v, 0) / xs.length) * 10) / 10 : null; };
  const stats = await agentStats(id);
  const level = (a?.level ?? computeAgentLevel(stats)) as keyof typeof AGENT_LEVEL_LABEL;
  res.json({
    agent: { id, name: a?.display_name || name(p), avatarUrl: p.avatar_url, title: a?.title ?? null, bio: a?.bio ?? null, accountType: a?.account_type ?? 'independent', yearsExperience: a?.years_experience ?? null,
      areas: a?.service_areas ?? [], languages: a?.languages ?? [], slug: a?.public_slug ?? null, rating: Number(p.rating_avg ?? 0), reviews: Number(p.rating_count ?? 0),
      level, levelLabel: AGENT_LEVEL_LABEL[level], responseMinutes: a?.avg_response_minutes ?? null, attendanceRate: stats.attendanceRate, activeListings: listings.count ?? 0, completedDeals: deals.count ?? 0,
      agency: (membership as any)?.teams ? { id: (membership as any).teams.id, name: (membership as any).teams.name } : null },
    badges: [p.nin_verified ? { key: 'identity', label: 'Identity verified' } : null, a?.professional_status === 'verified' ? { key: 'professional', label: 'Professional profile verified' } : null,
      p.business_status === 'verified' ? { key: 'business', label: 'Agency verified' } : null, ['gold', 'elite'].includes(level) ? { key: 'top', label: 'Top-performing agent' } : null].filter(Boolean),
    specializations: specs ?? [], awards: awards ?? [], verifiedCredentials: creds ?? [],
    ratingDetail: { professionalism: avg('professionalism'), communication: avg('communication'), accuracy: avg('accuracy'), punctuality: avg('punctuality'), transparency: avg('transparency'), knowledge: avg('knowledge') },
    note: 'A verified agent is not the same as a verified property: each listing shows its own authority and inspection status.',
  });
});

// ───────── My profile ─────────
r.get('/me', ...A, async (req, res) => {
  const [a, specs, creds, plan, stats] = await Promise.all([myAgent(req.user.id), db.from('agent_specializations').select('*').eq('agent_id', req.user.id).then((x) => x.data ?? [], () => []),
    db.from('agent_credentials').select('id, kind, title, issuer, number, expires_on, status, review_note, created_at').eq('agent_id', req.user.id).then((x) => x.data ?? [], () => []), agentPlan(req.user), agentStats(req.user.id)]);
  const level = computeAgentLevel(stats);
  res.json({ agent: a, specializations: specs, credentials: creds, plan, stats, level, levelLabel: AGENT_LEVEL_LABEL[level] });
});
r.patch('/me', ...A, async (req, res) => {
  const b = z.object({ accountType: z.enum(['independent', 'agency', 'consultant', 'developer_sales', 'letting_agent']).optional(), displayName: z.string().trim().max(80).nullable().optional(),
    title: z.string().max(80).nullable().optional(), bio: z.string().max(1500).nullable().optional(), yearsExperience: z.number().int().min(0).max(70).nullable().optional(),
    specializations: z.array(z.enum(SPECS)).max(12).optional(), serviceAreas: z.array(z.string().trim().max(60)).max(40).optional(), languages: z.array(z.string().max(30)).max(10).optional(),
    minPriceKobo: kobo.nullable().optional(), maxPriceKobo: kobo.nullable().optional(), previousAgencies: z.string().max(500).nullable().optional(), qualifications: z.string().max(500).nullable().optional(),
    associations: z.string().max(300).nullable().optional(), website: z.string().url().nullable().optional(), socials: z.record(z.string().max(200)).optional(),
    emergencyContactName: z.string().max(80).nullable().optional(), emergencyContactPhone: z.string().max(20).nullable().optional() }).parse(req.body);
  const row = Object.fromEntries(Object.entries({ account_type: b.accountType, display_name: b.displayName, title: b.title, bio: b.bio, years_experience: b.yearsExperience, specializations: b.specializations,
    service_areas: b.serviceAreas, languages: b.languages, min_price_kobo: b.minPriceKobo, max_price_kobo: b.maxPriceKobo, previous_agencies: b.previousAgencies, qualifications: b.qualifications,
    associations: b.associations, website: b.website, socials: b.socials, emergency_contact_name: b.emergencyContactName, emergency_contact_phone: b.emergencyContactPhone }).filter(([, v]) => v !== undefined));
  const prev = await myAgent(req.user.id);
  // Changing professional facts sends the profile back for review (§3.4).
  if (prev?.professional_status === 'verified' && (b.yearsExperience !== undefined || b.qualifications !== undefined || b.previousAgencies !== undefined)) (row as any).professional_status = 'submitted';
  const { data, error } = await db.from('agent_profiles').upsert({ user_id: req.user.id, ...row, updated_at: new Date().toISOString() }, { onConflict: 'user_id' }).select().single();
  if (error) throw badRequest('Could not save. Please try again shortly.', 'NOT_READY');
  res.json({ agent: data });
});
r.post('/me/submit', ...A, async (req, res) => {
  const a = await myAgent(req.user.id);
  if (!a?.specializations?.length || !a?.service_areas?.length) throw badRequest('Add your specialisations and areas first', 'INCOMPLETE');
  await db.from('agent_profiles').update({ professional_status: 'submitted' }).eq('user_id', req.user.id).neq('professional_status', 'verified');
  res.json({ ok: true, message: 'Sent for review. RentCreeb checks experience and work history within 2 working days.' });
});
r.put('/specializations/:code', ...A, async (req, res) => {
  const code = z.enum(SPECS).parse(req.params.code);
  const b = z.object({ propertyTypes: z.array(z.string().max(40)).max(15).default([]), transactionType: z.enum(['rent', 'sale', 'lease', 'both']).nullable().optional(), areas: z.array(z.string().max(60)).max(30).default([]),
    minPriceKobo: kobo.nullable().optional(), maxPriceKobo: kobo.nullable().optional(), yearsExperience: z.number().int().min(0).max(70).nullable().optional(), qualifications: z.string().max(500).nullable().optional(),
    partnerships: z.string().max(500).nullable().optional(), description: z.string().max(2000).nullable().optional() }).parse(req.body);
  const row = { agent_id: req.user.id, code, property_types: b.propertyTypes, transaction_type: b.transactionType ?? null, areas: b.areas, min_price_kobo: b.minPriceKobo ?? null, max_price_kobo: b.maxPriceKobo ?? null,
    years_experience: b.yearsExperience ?? null, qualifications: b.qualifications ?? null, partnerships: b.partnerships ?? null, description: b.description ?? null };
  const s = unwrap(await db.from('agent_specializations').upsert(row, { onConflict: 'agent_id,code' }).select().single());
  const a = await myAgent(req.user.id);
  if (!(a?.specializations ?? []).includes(code)) await db.from('agent_profiles').upsert({ user_id: req.user.id, specializations: [...(a?.specializations ?? []), code] }, { onConflict: 'user_id' });
  res.json({ specialization: s });
});
r.delete('/specializations/:code', ...A, async (req, res) => {
  const code = z.enum(SPECS).parse(req.params.code);
  await db.from('agent_specializations').delete().eq('agent_id', req.user.id).eq('code', code);
  const a = await myAgent(req.user.id);
  if (a) await db.from('agent_profiles').update({ specializations: (a.specializations ?? []).filter((x: string) => x !== code) }).eq('user_id', req.user.id);
  res.status(204).end();
});
r.post('/credentials', ...A, async (req, res) => {
  const b = z.object({ kind: z.enum(['licence', 'association', 'qualification', 'reference', 'other']), title: z.string().trim().min(3).max(120), issuer: z.string().max(120).optional(), number: z.string().max(80).optional(),
    path: z.string().startsWith(`artisan-docs/${req.user.id}/`).optional(), expiresOn: z.coerce.date().optional() }).parse(req.body);
  const c = unwrap(await db.from('agent_credentials').insert({ agent_id: req.user.id, kind: b.kind, title: b.title, issuer: b.issuer ?? null, number: b.number ?? null, storage_path: b.path ?? null, expires_on: b.expiresOn?.toISOString().slice(0, 10) ?? null }).select('id, kind, title, status').single());
  res.status(201).json({ credential: c, message: 'Uploaded. Only verified licences or memberships are ever shown on your profile.' });
});
r.delete('/credentials/:id', ...A, async (req, res) => { await db.from('agent_credentials').delete().eq('id', uuid.parse(req.params.id)).eq('agent_id', req.user.id).neq('status', 'verified'); res.status(204).end(); });
r.get('/share', ...A, async (req, res) => {
  let a = await myAgent(req.user.id);
  let slug = a?.public_slug as string | null;
  if (!slug) {
    slug = `${String(a?.display_name || `${req.user.first_name ?? ''}-${req.user.last_name ?? ''}`).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'agent'}-${randomBytes(2).toString('hex')}`;
    await db.from('agent_profiles').upsert({ user_id: req.user.id, public_slug: slug }, { onConflict: 'user_id' }).then(() => null, () => null);
  }
  const url = `https://rentcreeb.com/agents/${slug}`;
  res.json({ slug, url, text: `Find verified homes with me on RentCreeb: ${url}` });
  void a;
});

// ───────── Inventory ─────────
/** My inventory: own listings plus my agency's (listing permission). */
async function inventoryOwners(user: { id: string }) {
  const { data: t } = await db.from('team_members').select('permissions, teams!inner(owner_id)').eq('user_id', user.id).eq('status', 'active');
  return [user.id, ...((t ?? []).filter((m: any) => (m.permissions ?? []).includes('listings')).map((m: any) => m.teams.owner_id))];
}
async function canEditProperty(userId: string, p: any) { return p.owner_id === userId || p.listing_agent_id === userId || (await teamAccess(userId, p.owner_id, 'listings')); }
const INV = 'id, title, address, area, city, state, lat, lng, price_kobo, price_period, listed_in, property_type, bedrooms, bathrooms, status, market_state, last_confirmed_at, availability_paused_at, created_at, updated_at, owner_id, internal_ref, source_type, exclusive, exclusive_until, listing_agent_id, collab_mode, collab_split_pct, publish_at, quality_score, authority_status, authority_expires_on, inspected_at, agency_fee_kobo, caution_fee_kobo, service_charge_kobo, description, video_urls, virtual_tour_url, available_from, inspection_instructions, amenities, parking, property_media(count)';
r.get('/inventory', ...A, async (req, res) => {
  const q = z.object({ state: z.enum(['draft', 'awaiting', 'active', 'reserved', 'under_offer', 'rented', 'sold', 'unavailable', 'expired', 'rejected', 'archived', 'paused', 'all']).default('all'), q: z.string().max(80).optional() }).parse(req.query);
  const owners = await inventoryOwners(req.user);
  const { data, error } = await db.from('properties').select(INV).in('owner_id', owners).order('updated_at', { ascending: false }).limit(500);
  if (error) return res.json({ properties: [], counts: {} });
  const today = new Date().toISOString().slice(0, 10);
  const stateOf = (p: any) => p.status === 'unlisted' ? 'draft' : p.status === 'pending' ? 'awaiting' : p.status === 'rejected' ? 'rejected' : p.status === 'archived' ? 'archived'
    : p.availability_paused_at ? 'paused' : p.authority_expires_on && p.authority_expires_on < today ? 'expired' : p.status === 'rented' ? 'rented' : p.market_state === 'available' ? 'active' : p.market_state;
  const rows = (data ?? []).map((p: any) => ({ ...p, inventoryState: stateOf(p), availability: availability(p), mine: p.owner_id === req.user.id, quality: listingQuality(p, p.property_media?.[0]?.count ?? 0).score }));
  const counts: Record<string, number> = {}; for (const p of rows) counts[p.inventoryState] = (counts[p.inventoryState] ?? 0) + 1;
  const needle = q.q?.toLowerCase();
  res.json({ counts, properties: rows.filter((p) => q.state === 'all' || p.inventoryState === q.state).filter((p) => !needle || `${p.title} ${p.address} ${p.internal_ref ?? ''}`.toLowerCase().includes(needle)) });
});
r.get('/inventory/:id', ...A, async (req, res) => {
  const { data: p } = await db.from('properties').select('*, property_media(url, position)').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!p || !(await canEditProperty(req.user.id, p))) throw notFound('Property not found');
  const [{ data: log }, { data: dups }] = await Promise.all([
    db.from('property_availability_log').select('*').eq('property_id', p.id).order('created_at', { ascending: false }).limit(20),
    db.from('property_duplicates').select('other_id, score, reasons, status').eq('property_id', p.id).eq('status', 'open'),
  ]);
  res.json({ property: p, availability: availability(p), quality: listingQuality(p, (p.property_media ?? []).length), availabilityLog: log ?? [], duplicates: dups ?? [], authorityValid: authorityValid(p) });
});
const SOURCING = z.object({
  internalRef: z.string().max(40).nullable().optional(), sourceType: z.enum(['landlord', 'agent', 'developer', 'manager', 'import', 'network', 'own']).nullable().optional(),
  sourceName: z.string().max(120).nullable().optional(), sourceContact: z.string().max(120).nullable().optional(), ownerName: z.string().max(120).nullable().optional(), ownerPhone: z.string().max(30).nullable().optional(),
  sourcedAt: z.coerce.date().nullable().optional(), listingAgentId: uuid.nullable().optional(), exclusive: z.boolean().optional(), exclusiveUntil: z.coerce.date().nullable().optional(),
  marketState: z.enum(['available', 'reserved', 'under_offer', 'rented', 'sold', 'unavailable']).optional(), publishAt: z.coerce.date().nullable().optional(),
  serviceChargeKobo: kobo.nullable().optional(), legalFeeKobo: kobo.nullable().optional(), negotiable: z.boolean().nullable().optional(), availableFrom: z.coerce.date().nullable().optional(),
  furnishing: z.enum(['unfurnished', 'semi_furnished', 'furnished']).nullable().optional(), condition: z.enum(['new', 'renovated', 'good', 'fair', 'needs_work']).nullable().optional(),
  toilets: z.number().int().min(0).max(50).nullable().optional(), floorPlanUrls: z.array(z.string().url()).max(6).optional(), virtualTourUrl: tourLinkField,
  inspectionInstructions: z.string().max(1000).nullable().optional(), authorityExpiresOn: z.coerce.date().nullable().optional(),
  collabMode: z.enum(['none', 'referral', 'co_broke', 'open']).optional(), collabSplitPct: z.number().int().min(1).max(100).nullable().optional(), collabReferralFeeKobo: kobo.nullable().optional(),
  collabShowDetails: z.boolean().optional(), collabUntil: z.coerce.date().nullable().optional(), shortletReferralPct: z.number().int().min(1).max(50).nullable().optional(),
});
const d10 = (d: Date | null | undefined) => (d === null ? null : d === undefined ? undefined : d.toISOString().slice(0, 10));
r.patch('/inventory/:id', ...A, async (req, res) => {
  const b = SOURCING.parse(req.body);
  const { data: p } = await db.from('properties').select('id, owner_id, listing_agent_id, status, market_state, title').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!p || !(await canEditProperty(req.user.id, p))) throw notFound('Property not found');
  if ((b.collabMode && b.collabMode !== 'none') && p.owner_id !== req.user.id) throw forbidden('Only the listing’s owner sets collaboration terms');
  const row = Object.fromEntries(Object.entries({ internal_ref: b.internalRef, source_type: b.sourceType, source_name: b.sourceName, source_contact: b.sourceContact, owner_name: b.ownerName, owner_phone: b.ownerPhone,
    sourced_at: d10(b.sourcedAt), listing_agent_id: b.listingAgentId, exclusive: b.exclusive, exclusive_until: d10(b.exclusiveUntil), market_state: b.marketState, publish_at: b.publishAt === null ? null : b.publishAt?.toISOString(),
    service_charge_kobo: b.serviceChargeKobo, legal_fee_kobo: b.legalFeeKobo, negotiable: b.negotiable, available_from: d10(b.availableFrom), furnishing: b.furnishing, condition: b.condition, toilets: b.toilets,
    floor_plan_urls: b.floorPlanUrls, virtual_tour_url: b.virtualTourUrl, inspection_instructions: b.inspectionInstructions, authority_expires_on: d10(b.authorityExpiresOn), collab_mode: b.collabMode,
    collab_split_pct: b.collabSplitPct, collab_referral_fee_kobo: b.collabReferralFeeKobo, collab_show_details: b.collabShowDetails, collab_until: d10(b.collabUntil), shortlet_referral_pct: b.shortletReferralPct,
  }).filter(([, v]) => v !== undefined));
  const { data, error } = await db.from('properties').update({ ...row, updated_at: new Date().toISOString() }).eq('id', p.id).select().single();
  if (error) throw badRequest('Could not save. Please try again shortly.', 'NOT_READY');
  if (b.marketState && b.marketState !== p.market_state) await db.from('property_availability_log').insert({ property_id: p.id, actor_id: req.user.id, state: b.marketState });
  res.json({ property: data });
});
/** Confirm still available (resets the 30-day clock and un-pauses). */
r.post('/inventory/:id/confirm', ...A, async (req, res) => {
  const { note } = z.object({ note: z.string().max(300).optional() }).parse(req.body ?? {});
  const { data: p } = await db.from('properties').select('id, owner_id, listing_agent_id, availability_paused_at').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!p || !(await canEditProperty(req.user.id, p))) throw notFound('Property not found');
  const now = new Date().toISOString();
  await db.from('properties').update({ last_confirmed_at: now, availability_paused_at: null, confirm_reminded_at: null, market_state: 'available' }).eq('id', p.id);
  await db.from('property_availability_log').insert({ property_id: p.id, actor_id: req.user.id, state: 'confirmed', note: note ?? (p.availability_paused_at ? 'Confirmed and un-paused' : null) });
  res.json({ ok: true, confirmedAt: now });
});
r.post('/inventory/:id/unavailable', ...A, async (req, res) => {
  const { state, note } = z.object({ state: z.enum(['unavailable', 'rented', 'sold']).default('unavailable'), note: z.string().max(300).optional() }).parse(req.body ?? {});
  const { data: p } = await db.from('properties').select('id, owner_id, listing_agent_id').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!p || !(await canEditProperty(req.user.id, p))) throw notFound('Property not found');
  await db.from('properties').update({ market_state: state, ...(state === 'rented' ? { status: 'rented' } : {}) }).eq('id', p.id);
  await db.from('property_availability_log').insert({ property_id: p.id, actor_id: req.user.id, state, note: note ?? null });
  res.json({ ok: true });
});
r.post('/inventory/:id/duplicates', ...A, async (req, res) => {
  const { data: p } = await db.from('properties').select('*').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!p || !(await canEditProperty(req.user.id, p))) throw notFound('Property not found');
  const hits = await findDuplicates(p);
  res.json({ duplicates: hits, note: hits.length ? 'Possible duplicates were sent to RentCreeb for review. Nothing is merged automatically.' : 'No duplicates found.' });
});
/** Bulk actions (Business): confirm, pause, archive. */
r.post('/inventory/bulk', ...A, async (req, res) => {
  await needAgentFeature(req.user, 'business', 'Bulk property management');
  const b = z.object({ ids: z.array(uuid).min(1).max(200), action: z.enum(['confirm', 'unavailable', 'archive']) }).parse(req.body);
  const { data: props } = await db.from('properties').select('id, owner_id, listing_agent_id').in('id', b.ids);
  const ok: string[] = []; for (const p of props ?? []) if (await canEditProperty(req.user.id, p)) ok.push(p.id);
  const now = new Date().toISOString();
  const patch = b.action === 'confirm' ? { last_confirmed_at: now, availability_paused_at: null, confirm_reminded_at: null } : b.action === 'unavailable' ? { market_state: 'unavailable' } : { status: 'archived' };
  if (ok.length) { await db.from('properties').update(patch).in('id', ok); await db.from('property_availability_log').insert(ok.map((id) => ({ property_id: id, actor_id: req.user.id, state: b.action }))); }
  res.json({ updated: ok.length, skipped: b.ids.length - ok.length });
});
/** Import inventory as drafts (status unlisted): never published until each passes review. */
r.post('/inventory/import', ...A, async (req, res) => {
  await gate(req);
  const row = z.object({ title: z.string().trim().min(3).max(120), address: z.string().trim().min(3).max(300), area: z.string().max(80).optional(), state: z.string().max(60).optional(),
    priceKobo: kobo, listedIn: z.enum(['for-rent', 'for-sale', 'short-let']).default('for-rent'), propertyType: z.string().max(40).default('apartment'), bedrooms: z.number().int().min(0).max(50).optional(),
    bathrooms: z.number().int().min(0).max(50).optional(), internalRef: z.string().max(40).optional(), ownerName: z.string().max(120).optional(), ownerPhone: z.string().max(30).optional(), description: z.string().max(5000).optional() });
  const { rows } = z.object({ rows: z.array(row).min(1).max(200) }).parse(req.body);
  const ins = rows.map((x) => ({ owner_id: req.user.id, title: x.title, address: x.address, area: x.area ?? null, state: x.state ?? 'Lagos', price_kobo: x.priceKobo, listed_in: x.listedIn, property_type: x.propertyType,
    bedrooms: x.bedrooms ?? 0, bathrooms: x.bathrooms ?? 0, internal_ref: x.internalRef ?? null, owner_name: x.ownerName ?? null, owner_phone: x.ownerPhone ?? null, description: x.description ?? null,
    status: 'unlisted', source_type: 'import', sourced_at: new Date().toISOString().slice(0, 10) }));
  const { data, error } = await db.from('properties').insert(ins).select('id, title');
  if (error) throw badRequest('Import failed: ' + error.message.slice(0, 120));
  res.status(201).json({ created: data?.length ?? 0, properties: data, message: 'Imported as drafts. Add photos and authority, then submit each for review.' });
});
/** Professional discovery (§7.2): other people's listings open to collaboration, details as the owner allows. */
r.get('/network', ...A, async (req, res) => {
  const q = z.object({ area: z.string().max(60).optional(), listedIn: z.enum(['for-rent', 'for-sale', 'short-let']).optional(), mode: z.enum(['referral', 'co_broke', 'open']).optional(), maxPriceKobo: z.coerce.number().optional(), bedrooms: z.coerce.number().optional() }).parse(req.query);
  let qq = db.from('properties').select('id, title, area, city, listed_in, property_type, bedrooms, bathrooms, price_kobo, price_period, owner_id, collab_mode, collab_split_pct, collab_referral_fee_kobo, collab_show_details, collab_until, exclusive, last_confirmed_at, authority_status, created_at, address, property_media(url, position), owner:profiles!properties_owner_id_fkey(id, first_name, last_name, role, avatar_url)')
    .eq('status', 'approved').neq('collab_mode', 'none').neq('owner_id', req.user.id).is('availability_paused_at', null).order('updated_at', { ascending: false }).limit(200);
  if (q.listedIn) qq = qq.eq('listed_in', q.listedIn);
  if (q.mode) qq = qq.eq('collab_mode', q.mode);
  if (q.maxPriceKobo) qq = qq.lte('price_kobo', q.maxPriceKobo);
  if (q.bedrooms) qq = qq.gte('bedrooms', q.bedrooms);
  if (q.area) qq = qq.ilike('area', `%${q.area.replace(/[%_,()]/g, ' ')}%`);
  const { data, error } = await qq;
  if (error) return res.json({ properties: [] });
  const today = new Date().toISOString().slice(0, 10);
  res.json({ properties: (data ?? []).filter((p: any) => !p.collab_until || p.collab_until >= today).map((p: any) => ({ ...p, address: p.collab_show_details ? p.address : null, cover: (p.property_media ?? []).sort((a: any, b: any) => a.position - b.position)[0]?.url ?? null, property_media: undefined,
    availability: availability(p), owner: { id: p.owner.id, name: name(p.owner), role: p.owner.role, avatarUrl: p.owner.avatar_url } })) });
});

// ───────── Leads / CRM ─────────
/** Who may see a lead: its owner, the assignee, or agency staff with the leads permission (juniors only their own). */
async function leadAccess(lead: any, userId: string) {
  if (lead.owner_id === userId || lead.assigned_to === userId) return true;
  const { data: m } = await db.from('team_members').select('permissions, agent_role, teams!inner(owner_id)').eq('user_id', userId).eq('status', 'active').eq('teams.owner_id', lead.owner_id).maybeSingle();
  return !!m && (m.permissions ?? []).includes('leads') && m.agent_role !== 'junior_agent';
}
async function getLead(id: string, userId: string) {
  const { data } = await db.from('agent_leads').select('*').eq('id', uuid.parse(id)).maybeSingle();
  if (!data || !(await leadAccess(data, userId))) throw notFound('Lead not found');
  return data as any;
}
const STAGES = ['new', 'contacted', 'qualified', 'matched', 'inspection_scheduled', 'inspection_done', 'negotiation', 'documentation', 'won', 'lost'] as const;
r.get('/leads', ...A, async (req, res) => {
  const q = z.object({ stage: z.enum(STAGES).optional(), mine: z.coerce.boolean().optional(), q: z.string().max(80).optional(), overdue: z.coerce.boolean().optional(), category: z.string().max(30).optional(), tag: z.string().max(30).optional() }).parse(req.query);
  // Leads I own, leads assigned to me, and (agency staff with permission) the agency's leads.
  const { data: t } = await db.from('team_members').select('permissions, agent_role, teams!inner(owner_id)').eq('user_id', req.user.id).eq('status', 'active');
  const agencyOwners = (t ?? []).filter((m: any) => (m.permissions ?? []).includes('leads') && m.agent_role !== 'junior_agent').map((m: any) => m.teams.owner_id);
  const ors = [`owner_id.eq.${req.user.id}`, `assigned_to.eq.${req.user.id}`, ...agencyOwners.map((o: string) => `owner_id.eq.${o}`)].join(',');
  const { data, error } = await db.from('agent_leads').select('*, properties(id, title, area)').or(ors).is('merged_into', null).order('updated_at', { ascending: false }).limit(1000);
  if (error) return res.json({ leads: [], counts: {}, plan: await agentPlan(req.user) });
  const now = Date.now(); const needle = q.q?.toLowerCase();
  const all = (data ?? []).map((l: any) => ({ ...l, overdue: !!l.next_follow_up_at && Date.parse(l.next_follow_up_at) < now && !['won', 'lost'].includes(l.stage) }));
  const counts: Record<string, number> = {}; for (const l of all) counts[l.stage] = (counts[l.stage] ?? 0) + 1;
  const list = all.filter((l: any) => (!q.stage || l.stage === q.stage) && (!q.mine || l.assigned_to === req.user.id || (!l.assigned_to && l.owner_id === req.user.id)) && (!q.overdue || l.overdue)
    && (!q.category || l.category === q.category) && (!q.tag || (l.tags ?? []).includes(q.tag)) && (!needle || `${l.name} ${l.location ?? ''} ${l.properties?.title ?? ''} ${(l.tags ?? []).join(' ')}`.toLowerCase().includes(needle)));
  res.json({ leads: list, counts, overdue: all.filter((l: any) => l.overdue).length, plan: await agentPlan(req.user) });
});
const LEAD = z.object({ name: z.string().trim().min(2).max(120), phone: z.string().max(30).optional(), email: z.string().email().optional(), preferredContact: z.enum(['chat', 'call', 'whatsapp', 'email', 'sms']).optional(),
  propertyId: uuid.optional(), transactionType: z.enum(['rent', 'buy', 'lease', 'shortlet', 'invest']).optional(), location: z.string().max(80).optional(), budgetMinKobo: kobo.optional(), budgetMaxKobo: kobo.optional(),
  bedrooms: z.number().int().min(0).max(20).optional(), timeline: z.string().max(80).optional(), fundingNote: z.string().max(300).optional(),
  source: z.enum(['search', 'featured', 'campaign', 'agent_referral', 'profile', 'website', 'social', 'import', 'customer_referral', 'shortlet', 'manual']).default('manual'),
  priority: z.enum(['low', 'normal', 'high', 'hot']).optional(), category: z.enum(['buyer_tenant', 'landlord', 'investor', 'corporate', 'developer', 'manager', 'agent']).optional(),
  tags: z.array(z.string().trim().max(30)).max(15).optional(), nextFollowUpAt: z.coerce.date().optional(), consentMarketing: z.boolean().optional(), birthday: z.coerce.date().optional() });
const leadRow = (b: Partial<z.infer<typeof LEAD>>) => Object.fromEntries(Object.entries({ name: b.name, phone: b.phone, email: b.email, preferred_contact: b.preferredContact, property_id: b.propertyId, transaction_type: b.transactionType,
  location: b.location, budget_min_kobo: b.budgetMinKobo, budget_max_kobo: b.budgetMaxKobo, bedrooms: b.bedrooms, timeline: b.timeline, funding_note: b.fundingNote, source: b.source, priority: b.priority, category: b.category,
  tags: b.tags, next_follow_up_at: b.nextFollowUpAt?.toISOString(), consent_marketing: b.consentMarketing, birthday: b.birthday?.toISOString().slice(0, 10) }).filter(([, v]) => v !== undefined));
r.post('/leads', ...A, async (req, res) => {
  const b = LEAD.parse(req.body);
  const lead = unwrap(await db.from('agent_leads').insert({ owner_id: req.user.id, assigned_to: req.user.id, ...leadRow(b) }).select().single());
  await db.from('lead_events').insert({ lead_id: lead.id, actor_id: req.user.id, kind: 'created', body: `Added manually (${b.source})` });
  res.status(201).json({ lead });
});
r.post('/leads/import', ...A, async (req, res) => {
  await needAgentFeature(req.user, 'crm_basic', 'Importing leads');
  const { rows, consent } = z.object({ rows: z.array(LEAD).min(1).max(500), consent: z.literal(true, { errorMap: () => ({ message: 'Confirm these people agreed to be contacted' }) }) }).parse(req.body);
  void consent;
  const { data, error } = await db.from('agent_leads').insert(rows.map((x) => ({ owner_id: req.user.id, assigned_to: req.user.id, ...leadRow({ ...x, source: 'import' }) }))).select('id');
  if (error) throw badRequest('Import failed: ' + error.message.slice(0, 120));
  res.status(201).json({ created: data?.length ?? 0 });
});
r.get('/leads/:id', ...A, async (req, res) => {
  const lead = await getLead(String(req.params.id), req.user.id);
  const [{ data: events }, { data: reqs }, { data: offers }, { data: views }, { data: prop }, { data: assignee }] = await Promise.all([
    db.from('lead_events').select('*').eq('lead_id', lead.id).order('created_at', { ascending: false }).limit(100),
    db.from('lead_requirements').select('*, lead_matches(property_id, score, status, properties(id, title, area, price_kobo, price_period, bedrooms, listed_in))').eq('lead_id', lead.id),
    db.from('property_offers').select('id, amount_kobo, status, kind, created_at, properties(title)').eq('lead_id', lead.id),
    db.from('agent_viewings').select('id, scheduled_at, status, properties(title)').eq('lead_id', lead.id),
    lead.property_id ? db.from('properties').select('id, title, area, price_kobo, listed_in').eq('id', lead.property_id).maybeSingle() : Promise.resolve({ data: null }),
    lead.assigned_to ? db.from('profiles').select('id, first_name, last_name').eq('id', lead.assigned_to).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  res.json({ lead, property: prop, assignee: assignee ? { id: assignee.id, name: name(assignee) } : null, events: events ?? [], requirements: reqs ?? [], offers: offers ?? [], viewings: views ?? [], plan: await agentPlan(req.user) });
});
r.patch('/leads/:id', ...A, async (req, res) => {
  const lead = await getLead(String(req.params.id), req.user.id);
  const b = LEAD.partial().extend({ stage: z.enum(STAGES).optional(), lostReason: z.string().max(300).optional() }).parse(req.body);
  if ((b.tags || b.category) && (await agentPlan(req.user)).crm === 'none') throw forbidden('Tags and customer categories come with Agent Starter.', 'PLAN_REQUIRED');
  if (b.stage === 'lost' && !b.lostReason) throw badRequest('Say why the lead was lost');
  const now = new Date().toISOString();
  const patch: Record<string, unknown> = { ...leadRow(b), updated_at: now };
  if (b.stage) { patch.stage = b.stage; if (b.stage === 'lost') patch.lost_reason = b.lostReason; if (!lead.first_response_at && b.stage !== 'new') patch.first_response_at = now; if (b.stage !== 'new') patch.last_contact_at = now; }
  const { data } = await db.from('agent_leads').update(patch).eq('id', lead.id).select().single();
  if (b.stage && b.stage !== lead.stage) await db.from('lead_events').insert({ lead_id: lead.id, actor_id: req.user.id, kind: 'stage', body: `${lead.stage} → ${b.stage}${b.lostReason ? `: ${b.lostReason}` : ''}` });
  if (b.nextFollowUpAt) await db.from('lead_events').insert({ lead_id: lead.id, actor_id: req.user.id, kind: 'follow_up', body: `Follow up ${b.nextFollowUpAt.toISOString().slice(0, 16).replace('T', ' ')}` });
  res.json({ lead: data });
});
r.post('/leads/:id/events', ...A, async (req, res) => {
  const lead = await getLead(String(req.params.id), req.user.id);
  const b = z.object({ kind: z.enum(['note', 'call', 'message']), body: z.string().trim().min(1).max(2000), outcome: z.enum(['answered', 'no_answer', 'callback', 'not_interested']).optional() }).parse(req.body);
  if (b.kind === 'note' && (await agentPlan(req.user)).crm === 'none') throw forbidden('Private notes come with Agent Starter.', 'PLAN_REQUIRED');
  const now = new Date().toISOString();
  const e = unwrap(await db.from('lead_events').insert({ lead_id: lead.id, actor_id: req.user.id, kind: b.kind, body: b.body, data: b.outcome ? { outcome: b.outcome } : {} }).select().single());
  await db.from('agent_leads').update({ last_contact_at: now, updated_at: now, ...(lead.first_response_at ? {} : { first_response_at: now }), ...(lead.stage === 'new' && b.kind !== 'note' ? { stage: 'contacted' } : {}) }).eq('id', lead.id);
  res.status(201).json({ event: e });
});
/** Assign or transfer within the agency (logged; never to another agency). */
r.post('/leads/:id/assign', ...A, async (req, res) => {
  const lead = await getLead(String(req.params.id), req.user.id);
  const { to, note } = z.object({ to: uuid, note: z.string().max(300).optional() }).parse(req.body);
  const managers = lead.owner_id === req.user.id || (await db.from('team_members').select('agent_role, teams!inner(owner_id)').eq('user_id', req.user.id).eq('status', 'active').eq('teams.owner_id', lead.owner_id).maybeSingle()).data?.agent_role?.match(/admin|manager/);
  if (!managers) throw forbidden('Only the agency owner or a manager reassigns leads');
  const onTeam = to === lead.owner_id || !!(await db.from('team_members').select('id, teams!inner(owner_id)').eq('user_id', to).eq('status', 'active').eq('teams.owner_id', lead.owner_id).maybeSingle()).data;
  if (!onTeam) throw badRequest('Leads can only move inside the business that owns them', 'NOT_ON_TEAM');
  await db.from('agent_leads').update({ assigned_to: to, updated_at: new Date().toISOString() }).eq('id', lead.id);
  await db.from('lead_events').insert({ lead_id: lead.id, actor_id: req.user.id, kind: lead.assigned_to ? 'transfer' : 'assignment', body: note ?? null, data: { from: lead.assigned_to, to } });
  if (to !== req.user.id) void notify(to, 'lead', 'Lead assigned to you', lead.name, { leadId: lead.id });
  res.json({ ok: true });
});
r.post('/leads/:id/merge', ...A, async (req, res) => {
  const lead = await getLead(String(req.params.id), req.user.id);
  const { into } = z.object({ into: uuid }).parse(req.body);
  const target = await getLead(into, req.user.id);
  if (target.owner_id !== lead.owner_id || target.id === lead.id) throw badRequest('Merge leads of the same business only');
  await db.from('lead_events').update({ lead_id: target.id }).eq('lead_id', lead.id);
  await db.from('agent_leads').update({ merged_into: target.id, stage: 'lost', lost_reason: 'Merged duplicate' }).eq('id', lead.id);
  await db.from('lead_events').insert({ lead_id: target.id, actor_id: req.user.id, kind: 'merge', body: `Merged ${lead.name}` });
  res.json({ ok: true });
});
/** Saved requirement (§9 "Customer matching", Pro: full CRM). */
r.put('/leads/:id/requirement', ...A, async (req, res) => {
  const lead = await getLead(String(req.params.id), req.user.id);
  await needAgentFeature(req.user, 'crm_full', 'Property matching');
  const b = z.object({ listedIn: z.enum(['for-rent', 'for-sale', 'short-let']).nullable().optional(), propertyType: z.string().max(40).nullable().optional(), areas: z.array(z.string().max(60)).max(15).default([]),
    minBedrooms: z.number().int().min(0).max(20).nullable().optional(), minPriceKobo: kobo.nullable().optional(), maxPriceKobo: kobo.nullable().optional(), mustHave: z.array(z.string().max(40)).max(15).default([]), neededBy: z.coerce.date().nullable().optional() }).parse(req.body);
  const { data: existing } = await db.from('lead_requirements').select('id').eq('lead_id', lead.id).maybeSingle();
  const row = { lead_id: lead.id, listed_in: b.listedIn ?? null, property_type: b.propertyType ?? null, areas: b.areas, min_bedrooms: b.minBedrooms ?? null, min_price_kobo: b.minPriceKobo ?? null, max_price_kobo: b.maxPriceKobo ?? null,
    must_have: b.mustHave, needed_by: b.neededBy ? b.neededBy.toISOString().slice(0, 10) : null, active: true };
  const r1 = existing ? unwrap(await db.from('lead_requirements').update(row).eq('id', existing.id).select().single()) : unwrap(await db.from('lead_requirements').insert(row).select().single());
  // Match now against live listings (own, agency and collaboration-open).
  const { data: props } = await db.from('properties').select('id, title, area, listed_in, property_type, bedrooms, price_kobo, amenities, parking, owner_id, collab_mode').eq('status', 'approved').is('availability_paused_at', null).limit(1000);
  const owners = new Set(await inventoryOwners(req.user));
  const hits = (props ?? []).filter((p: any) => owners.has(p.owner_id) || p.collab_mode !== 'none').map((p: any) => ({ p, s: requirementScore(r1, p) })).filter((x) => x.s != null).sort((a, b2) => b2.s! - a.s!).slice(0, 30);
  if (hits.length) await db.from('lead_matches').upsert(hits.map((h) => ({ requirement_id: r1.id, property_id: h.p.id, score: h.s })), { onConflict: 'requirement_id,property_id', ignoreDuplicates: true });
  await db.from('lead_requirements').update({ last_matched_at: new Date().toISOString() }).eq('id', r1.id);
  res.json({ requirement: r1, matches: hits.map((h) => ({ propertyId: h.p.id, title: h.p.title, area: h.p.area, priceKobo: h.p.price_kobo, score: h.s, collaboration: !owners.has(h.p.owner_id) })) });
});

// ───────── Contacts (relationship database, Starter+) ─────────
r.get('/contacts', ...A, async (req, res) => {
  const { category } = z.object({ category: z.string().max(20).optional() }).parse(req.query);
  let q = db.from('agent_contacts').select('*').eq('owner_id', req.user.id).order('name');
  if (category) q = q.eq('category', category);
  const { data, error } = await q;
  res.json({ contacts: error ? [] : data ?? [] });
});
const CONTACT = z.object({ category: z.enum(['landlord', 'developer', 'manager', 'agent', 'buyer', 'tenant', 'investor', 'corporate']), name: z.string().trim().min(2).max(120), phone: z.string().max(30).nullable().optional(),
  email: z.string().email().nullable().optional(), company: z.string().max(120).nullable().optional(), notes: z.string().max(2000).nullable().optional(), birthday: z.coerce.date().nullable().optional(), leaseEnd: z.coerce.date().nullable().optional() });
const contactRow = (b: Partial<z.infer<typeof CONTACT>>) => Object.fromEntries(Object.entries({ category: b.category, name: b.name, phone: b.phone, email: b.email, company: b.company, notes: b.notes, birthday: d10(b.birthday), lease_end: d10(b.leaseEnd) }).filter(([, v]) => v !== undefined));
r.post('/contacts', ...A, async (req, res) => {
  await needAgentFeature(req.user, 'crm_basic', 'The contacts database');
  res.status(201).json({ contact: unwrap(await db.from('agent_contacts').insert({ owner_id: req.user.id, ...contactRow(CONTACT.parse(req.body)) }).select().single()) });
});
r.patch('/contacts/:id', ...A, async (req, res) => {
  const { data } = await db.from('agent_contacts').update(contactRow(CONTACT.partial().parse(req.body))).eq('id', uuid.parse(req.params.id)).eq('owner_id', req.user.id).select().maybeSingle();
  if (!data) throw notFound('Contact not found');
  res.json({ contact: data });
});
r.delete('/contacts/:id', ...A, async (req, res) => { await db.from('agent_contacts').delete().eq('id', uuid.parse(req.params.id)).eq('owner_id', req.user.id); res.status(204).end(); });

// ───────── Inspections: paid bookings + agent viewings ─────────
r.get('/inspections', ...A, async (req, res) => {
  const { status } = z.object({ status: z.enum(['upcoming', 'today', 'past', 'all']).default('upcoming') }).parse(req.query);
  const [{ data: bk }, { data: vw }] = await Promise.all([
    db.from('bookings').select('id, scheduled_at, status, amount_kobo, attendance, checked_in_at, report, lead_id, assigned_agent_id, properties(id, title, area), tenant:profiles!bookings_tenant_id_fkey(first_name, last_name)').or(`host_id.eq.${req.user.id},assigned_agent_id.eq.${req.user.id}`).order('scheduled_at', { ascending: false }).limit(300),
    db.from('agent_viewings').select('*, properties(id, title, area), agent_leads(id, name)').or(`agent_id.eq.${req.user.id},assigned_to.eq.${req.user.id},co_agent_id.eq.${req.user.id}`).order('scheduled_at', { ascending: false }).limit(300).then((x) => x, () => ({ data: [] as any[] })),
  ]);
  const now = Date.now(); const today = new Date().toLocaleDateString('en-CA');
  const STATUS: Record<string, string> = { pending_payment: 'requested', paid: 'awaiting_confirmation', confirmed: 'confirmed', completed: 'completed', cancelled: 'cancelled', refunded: 'cancelled', expired: 'cancelled', declined: 'cancelled' };
  const rows = [
    ...(bk ?? []).map((b: any) => ({ kind: 'paid' as const, id: b.id, at: b.scheduled_at, status: b.attendance === 'absent' ? 'absent' : b.checked_in_at && b.status === 'confirmed' ? 'arrived' : STATUS[b.status] ?? b.status, rawStatus: b.status, feeKobo: b.amount_kobo,
      property: b.properties, customer: name(b.tenant), report: b.report, leadId: b.lead_id })),
    ...(vw ?? []).map((v: any) => ({ kind: 'viewing' as const, id: v.id, at: v.scheduled_at, status: v.status, rawStatus: v.status, feeKobo: v.fee_kobo, property: v.properties, customer: v.agent_leads?.name ?? 'Client', report: v.report, leadId: v.lead_id, instructions: v.instructions })),
  ].filter((x) => status === 'all' || (status === 'today' ? new Date(x.at).toLocaleDateString('en-CA') === today : status === 'upcoming' ? Date.parse(x.at) >= now - 3 * 3600_000 && !['cancelled', 'completed', 'absent'].includes(x.status) : Date.parse(x.at) < now))
    .sort((a, b) => (status === 'past' ? Date.parse(b.at) - Date.parse(a.at) : Date.parse(a.at) - Date.parse(b.at)));
  res.json({ inspections: rows });
});
r.post('/viewings', ...A, async (req, res) => {
  await gate(req);
  const b = z.object({ propertyId: uuid, leadId: uuid.optional(), scheduledAt: z.coerce.date(), assignedTo: uuid.optional(), coAgentId: uuid.optional(), instructions: z.string().max(1000).optional(), feeKobo: z.number().int().min(0).default(0) }).parse(req.body);
  const { data: p } = await db.from('properties').select('id, owner_id, listing_agent_id, title, market_state, availability_paused_at, collab_mode').eq('id', b.propertyId).maybeSingle();
  if (!p) throw notFound('Property not found');
  const mine = await canEditProperty(req.user.id, p);
  const collab = !mine && (await db.from('agent_collaborations').select('id').eq('property_id', p.id).eq('status', 'accepted').or(`initiator_id.eq.${req.user.id},partner_id.eq.${req.user.id}`).limit(1)).data?.length;
  if (!mine && !collab) throw forbidden('You can schedule viewings for your inventory or properties you collaborate on');
  if (p.availability_paused_at || !['available', 'reserved'].includes(p.market_state ?? 'available')) throw badRequest('Confirm the property is still available before booking a viewing', 'NOT_AVAILABLE');
  if (b.leadId) await getLead(b.leadId, req.user.id);
  const v = unwrap(await db.from('agent_viewings').insert({ agent_id: req.user.id, assigned_to: b.assignedTo ?? req.user.id, co_agent_id: b.coAgentId ?? null, lead_id: b.leadId ?? null, property_id: p.id,
    scheduled_at: b.scheduledAt.toISOString(), instructions: b.instructions ?? null, fee_kobo: b.feeKobo }).select().single());
  if (b.leadId) { await db.from('agent_leads').update({ stage: 'inspection_scheduled', updated_at: new Date().toISOString() }).eq('id', b.leadId).in('stage', ['new', 'contacted', 'qualified', 'matched']); await db.from('lead_events').insert({ lead_id: b.leadId, actor_id: req.user.id, kind: 'viewing', body: `Viewing of ${p.title} on ${b.scheduledAt.toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' })}` }); }
  if (b.assignedTo && b.assignedTo !== req.user.id) void notify(b.assignedTo, 'booking_confirmed', 'Viewing assigned to you', p.title, { viewingId: v.id });
  res.status(201).json({ viewing: v, note: b.feeKobo ? 'The fee is recorded for your records only. Paid inspections through RentCreeb are booked by the customer.' : undefined });
});
async function myViewing(id: string, userId: string) {
  const { data } = await db.from('agent_viewings').select('*, properties(title)').eq('id', uuid.parse(id)).maybeSingle();
  if (!data || ![data.agent_id, data.assigned_to, data.co_agent_id].includes(userId)) throw notFound('Viewing not found');
  return data as any;
}
r.patch('/viewings/:id', ...A, async (req, res) => {
  const v = await myViewing(String(req.params.id), req.user.id);
  const b = z.object({ status: z.enum(['requested', 'confirmed', 'en_route', 'arrived', 'completed', 'absent', 'rescheduled', 'cancelled']).optional(), scheduledAt: z.coerce.date().optional(), assignedTo: uuid.optional(), coAgentId: uuid.nullable().optional() }).parse(req.body);
  if (['completed', 'absent', 'cancelled'].includes(v.status) && b.status && b.status !== v.status) throw badRequest('This viewing is closed', 'BAD_STATE');
  const patch: Record<string, unknown> = {};
  if (b.scheduledAt) { patch.scheduled_at = b.scheduledAt.toISOString(); patch.status = 'confirmed'; patch.reminded_at = null; }
  if (b.status) patch.status = b.status;
  if (b.assignedTo) patch.assigned_to = b.assignedTo;
  if (b.coAgentId !== undefined) patch.co_agent_id = b.coAgentId;
  const { data } = await db.from('agent_viewings').update(patch).eq('id', v.id).select().single();
  if (v.lead_id && b.status === 'absent') await db.from('lead_events').insert({ lead_id: v.lead_id, actor_id: req.user.id, kind: 'viewing', body: 'Customer did not attend' });
  res.json({ viewing: data });
});
r.post('/viewings/:id/check-in', ...A, async (req, res) => {
  const v = await myViewing(String(req.params.id), req.user.id);
  const b = z.object({ lat: z.number().optional(), lng: z.number().optional() }).parse(req.body ?? {});
  await db.from('agent_viewings').update({ status: 'arrived', checked_in_at: new Date().toISOString(), check_in_lat: b.lat ?? null, check_in_lng: b.lng ?? null }).eq('id', v.id);
  res.json({ ok: true });
});
/** Inspection report on a paid booking or a viewing (§10.4); moves the lead on and reconfirms availability. */
r.post('/inspections/:kind/:id/report', ...A, async (req, res) => {
  const kind = z.enum(['paid', 'viewing']).parse(req.params.kind);
  const b = z.object({ attended: z.boolean(), feedback: z.string().max(2000).optional(), interest: z.enum(['none', 'low', 'medium', 'high']).optional(), observations: z.string().max(2000).optional(),
    issues: z.string().max(1000).optional(), questions: z.string().max(1000).optional(), nextAction: z.string().max(300).optional(), followUpAt: z.coerce.date().optional(), stillAvailable: z.boolean().default(true),
    photos: z.array(z.string().url()).max(8).default([]) }).parse(req.body);
  const report = { ...b, followUpAt: b.followUpAt?.toISOString(), recordedAt: new Date().toISOString(), by: req.user.id };
  let leadId: string | null = null; let propertyId: string | null = null;
  if (kind === 'paid') {
    const { data: bk } = await db.from('bookings').select('id, host_id, assigned_agent_id, lead_id, property_id, status').eq('id', uuid.parse(req.params.id)).maybeSingle();
    if (!bk || ![bk.host_id, bk.assigned_agent_id].includes(req.user.id)) throw notFound('Inspection not found');
    await db.from('bookings').update({ report, attendance: b.attended ? 'attended' : 'absent' }).eq('id', bk.id);
    leadId = bk.lead_id; propertyId = bk.property_id;
  } else {
    const v = await myViewing(String(req.params.id), req.user.id);
    await db.from('agent_viewings').update({ report, status: b.attended ? 'completed' : 'absent' }).eq('id', v.id);
    leadId = v.lead_id; propertyId = v.property_id;
  }
  if (leadId) {
    await db.from('agent_leads').update({ stage: b.attended ? 'inspection_done' : 'qualified', next_follow_up_at: b.followUpAt?.toISOString() ?? null, last_contact_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('id', leadId).not('stage', 'in', '(negotiation,documentation,won,lost)');
    await db.from('lead_events').insert({ lead_id: leadId, actor_id: req.user.id, kind: 'viewing', body: b.attended ? `Inspection done · interest ${b.interest ?? 'not recorded'}${b.nextAction ? ` · next: ${b.nextAction}` : ''}` : 'Customer did not attend' });
  }
  if (propertyId && b.stillAvailable) { await db.from('properties').update({ last_confirmed_at: new Date().toISOString(), availability_paused_at: null }).eq('id', propertyId); await db.from('property_availability_log').insert({ property_id: propertyId, actor_id: req.user.id, state: 'confirmed', note: 'Confirmed at inspection' }); }
  if (propertyId && !b.stillAvailable) await db.from('properties').update({ market_state: 'unavailable' }).eq('id', propertyId);
  res.json({ ok: true });
});

export default r;
export { canEditProperty, getLead, inventoryOwners, leadAccess, myAgent };
