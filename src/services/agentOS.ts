import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import { forbidden } from '../lib/errors';
import { env } from '../config/env';
import { notify } from './notify';
import { entitlements } from './plans';
import { feeOn, getFees } from './fees';

/**
 * Agent OS rules (migration 052, agent spec). Pure helpers plus small read/write services shared by the agent routes,
 * crons and tests: plan features, the permission chain (§26.3), earned levels, availability windows, listing quality,
 * duplicate detection, lead creation and agency distribution, requirement matching, and commission split maths.
 */

// ───────── Plan features (Free / Starter / Pro / Business / Enterprise) ─────────
export type AgentPlan = { code: string; name: string; crm: 'none' | 'basic' | 'full'; pro: boolean; business: boolean; listings: number | null; seats: number | null; templates: number | null };
export async function agentPlan(user: { id: string; role: string }): Promise<AgentPlan> {
  try {
    const ent = await entitlements({ id: user.id, role: 'agent' }, 'agent');
    const l: any = ent.plan?.limits ?? {};
    return { code: ent.plan?.code ?? 'agent_free', name: ent.plan?.name ?? 'Free Agent', crm: (['none', 'basic', 'full'].includes(l.crm) ? l.crm : 'basic') as AgentPlan['crm'],
      pro: !!l.pro, business: !!l.business, listings: ent.limits.listings, seats: ent.limits.seats, templates: typeof l.templates === 'number' ? l.templates : null };
  } catch { return { code: 'agent_free', name: 'Free Agent', crm: 'none', pro: false, business: false, listings: 5, seats: 1, templates: 0 }; }
}
export async function needAgentFeature(user: { id: string; role: string }, need: 'crm_basic' | 'crm_full' | 'pro' | 'business', what: string) {
  const p = await agentPlan(user);
  const ok = need === 'crm_basic' ? p.crm !== 'none' : need === 'crm_full' ? p.crm === 'full' : need === 'pro' ? p.pro : p.business;
  if (!ok) throw forbidden(`${what} is part of ${need === 'crm_basic' ? 'Agent Starter' : need === 'business' ? 'Agent Business' : 'Agent Pro'} and above. Upgrade in Profile → Plan.`, 'PLAN_REQUIRED');
  return p;
}

// ───────── Permission chain (§26.3) ─────────
export type Denial = { ok: false; code: string; message: string };
/** 1 active account · 2 identity verified · 3 plan · 4 role · 5 access · 6 property authority · 7 state · 8 approvals (checked by callers). */
export function agentGate(user: { nin_verified?: boolean | null; is_suspended?: boolean | null }, ap: { account_status?: string } | null, need: { identity?: boolean } = {}): { ok: true } | Denial {
  if (user.is_suspended || ap?.account_status === 'suspended') return { ok: false, code: 'ACCOUNT_SUSPENDED', message: 'Your agent account is suspended. Contact RentCreeb Support.' };
  if (ap?.account_status === 'under_review') return { ok: false, code: 'ACCOUNT_UNDER_REVIEW', message: 'Your account is under review, so this is paused for now.' };
  if (need.identity && !user.nin_verified) return { ok: false, code: 'VERIFICATION_REQUIRED', message: 'Verify your identity (NIN) first.' };
  return { ok: true };
}
/** A listing may be marketed by an agent only with authority evidence that hasn't expired (identity is not authority). */
export function authorityValid(p: { authority_status?: string | null; authority_expires_on?: string | null }, today = new Date().toISOString().slice(0, 10)) {
  if (!p.authority_status || p.authority_status === 'none' || p.authority_status === 'rejected') return false;
  return !p.authority_expires_on || p.authority_expires_on >= today;
}

// ───────── Availability (30 days, paused after 14 overdue) ─────────
export const CONFIRM_DAYS = 30, PAUSE_AFTER_DAYS = 14;
export function availability(p: { last_confirmed_at?: string | null; created_at?: string; availability_paused_at?: string | null }, now = Date.now()) {
  const last = Date.parse(p.last_confirmed_at ?? p.created_at ?? new Date(now).toISOString());
  const days = Math.floor((now - last) / 864e5);
  const state = p.availability_paused_at ? 'paused' : days >= CONFIRM_DAYS + PAUSE_AFTER_DAYS ? 'pause_due' : days >= CONFIRM_DAYS ? 'overdue' : days >= CONFIRM_DAYS - 3 ? 'due_soon' : 'fresh';
  return { daysSince: days, state, dueOn: new Date(last + CONFIRM_DAYS * 864e5).toISOString().slice(0, 10), pausesOn: new Date(last + (CONFIRM_DAYS + PAUSE_AFTER_DAYS) * 864e5).toISOString().slice(0, 10) };
}

// ───────── Listing quality (§6.4) ─────────
export function listingQuality(p: any, mediaCount: number): { score: number; tips: string[] } {
  const tips: string[] = []; let score = 0;
  const add = (ok: boolean, pts: number, tip: string) => { if (ok) score += pts; else tips.push(tip); };
  add(Number(p.price_kobo) > 0, 15, 'Add the price.');
  add(mediaCount >= 5, 15, `Add at least 5 photos (${mediaCount} now).`);
  add(mediaCount >= 1 && (p.video_urls?.length ?? 0) > 0 || !!p.virtual_tour_url, 5, 'Add a walkthrough video or virtual tour.');
  add(!!p.lat && !!p.lng, 10, 'Pin the exact location on the map.');
  add(String(p.description ?? '').trim().length >= 120, 15, 'Write a fuller description (at least 120 characters).');
  add(p.listed_in === 'for-sale' || p.agency_fee_kobo != null || p.caution_fee_kobo != null || p.service_charge_kobo != null, 10, 'Disclose the fees (agency, caution, service charge).');
  add(authorityValid(p), 15, 'Upload valid authority to market this property.');
  add(availability(p).state === 'fresh' || availability(p).state === 'due_soon', 10, 'Confirm the property is still available.');
  add(!!p.inspection_instructions || !!p.available_from, 5, 'Add availability date or inspection instructions.');
  return { score, tips };
}

// ───────── Duplicate detection (§5.4): flags for review, never merges ─────────
const norm = (v: unknown) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const words = (v: unknown) => new Set(norm(v).split(' ').filter((w) => w.length > 2));
const jaccard = (a: Set<string>, b: Set<string>) => { if (!a.size || !b.size) return 0; let i = 0; for (const x of a) if (b.has(x)) i++; return i / (a.size + b.size - i); };
export function duplicateScore(a: any, b: any): { score: number; reasons: string[] } {
  const reasons: string[] = []; let score = 0;
  const addr = jaccard(words(a.address), words(b.address));
  if (addr >= 0.7) { score += 40; reasons.push('Same or very similar address'); } else if (addr >= 0.45) { score += 20; reasons.push('Similar address'); }
  if (a.lat != null && b.lat != null && Math.abs(a.lat - b.lat) < 0.0004 && Math.abs(a.lng - b.lng) < 0.0004) { score += 25; reasons.push('Within about 40 metres'); }
  if (a.owner_phone && b.owner_phone && norm(a.owner_phone).slice(-10) === norm(b.owner_phone).slice(-10)) { score += 20; reasons.push('Same landlord contact'); }
  if (a.property_type === b.property_type && Number(a.bedrooms) === Number(b.bedrooms) && a.listed_in === b.listed_in) { score += 10; reasons.push('Same type and bedrooms'); }
  if (jaccard(words(a.description), words(b.description)) >= 0.6) { score += 15; reasons.push('Very similar description'); }
  return { score: Math.min(100, score), reasons };
}
export async function findDuplicates(p: any) {
  try {
    if (!p.area) return [];
    const { data } = await db.from('properties').select('id, owner_id, address, lat, lng, owner_phone, property_type, bedrooms, listed_in, description, status').ilike('area', p.area).neq('id', p.id).in('status', ['pending', 'approved']).limit(300);
    const hits = (data ?? []).map((o: any) => ({ o, ...duplicateScore(p, o) })).filter((x) => x.score >= 60);
    for (const h of hits) await db.from('property_duplicates').upsert({ property_id: p.id, other_id: h.o.id, score: h.score, reasons: h.reasons }, { onConflict: 'property_id,other_id', ignoreDuplicates: true });
    return hits.map((h) => ({ id: h.o.id, score: h.score, reasons: h.reasons, sameOwner: h.o.owner_id === p.owner_id }));
  } catch (err) { logger.warn({ err }, 'duplicate check failed'); return []; }
}

// ───────── Levels (§18.3): earned, never bought ─────────
export type AgentLevel = 'none' | 'bronze' | 'silver' | 'gold' | 'elite';
export type AgentStats = { verified: boolean; completedDeals: number; ratingAvg: number; ratingCount: number; disputes: number; attendanceRate: number | null; confirmRate: number | null; responseMinutes: number | null; professional: boolean };
export function computeAgentLevel(s: AgentStats): AgentLevel {
  if (!s.verified) return 'none';
  const attended = s.attendanceRate == null || s.attendanceRate >= 0.9;
  const fresh = s.confirmRate == null || s.confirmRate >= 0.8;
  const fast = s.responseMinutes == null || s.responseMinutes <= 6 * 60;
  if (s.completedDeals >= 30 && s.ratingCount >= 30 && s.ratingAvg >= 4.7 && s.disputes <= 1 && attended && fresh && fast && s.professional) return 'elite';
  if (s.completedDeals >= 10 && s.ratingCount >= 10 && s.ratingAvg >= 4.5 && s.disputes <= 2 && attended && fresh) return 'gold';
  if (s.ratingCount >= 3 && s.ratingAvg >= 4.0 && fresh) return 'silver';
  return 'bronze';
}
export const AGENT_LEVEL_LABEL: Record<AgentLevel, string> = { none: 'New', bronze: 'Bronze Agent', silver: 'Silver Agent', gold: 'Gold Agent', elite: 'Elite Agent' };
export async function agentStats(agentId: string): Promise<AgentStats> {
  const safe = async <T>(p: PromiseLike<T>, fb: T) => { try { return await p; } catch { return fb; } };
  const [prof, ap, deals, disputes, book, view, props] = await Promise.all([
    safe(db.from('profiles').select('nin_verified, rating_avg, rating_count').eq('id', agentId).maybeSingle().then((x) => x.data), null as any),
    safe(db.from('agent_profiles').select('professional_status, avg_response_minutes').eq('user_id', agentId).maybeSingle().then((x) => x.data), null as any),
    safe(db.from('property_transactions').select('id', { count: 'exact', head: true }).eq('agent_id', agentId).eq('status', 'completed').then((x) => x.count ?? 0), 0),
    safe(db.from('commission_agreements').select('id, property_transactions!inner(agent_id)', { count: 'exact', head: true }).eq('property_transactions.agent_id', agentId).eq('status', 'disputed').then((x) => x.count ?? 0), 0),
    safe(db.from('bookings').select('attendance').eq('host_id', agentId).not('attendance', 'is', null).limit(500).then((x) => x.data ?? []), [] as any[]),
    safe(db.from('agent_viewings').select('status').eq('agent_id', agentId).in('status', ['completed', 'absent']).limit(500).then((x) => x.data ?? []), [] as any[]),
    safe(db.from('properties').select('last_confirmed_at, created_at, availability_paused_at').eq('owner_id', agentId).eq('status', 'approved').limit(500).then((x) => x.data ?? []), [] as any[]),
  ]);
  // Attendance: inspections the agent attended (a customer no-show doesn't count against the agent).
  const totalVisits = book.length + view.length;
  const attendance = totalVisits ? (book.filter((b: any) => b.attendance === 'attended').length + view.filter((v: any) => v.status === 'completed').length + book.filter((b: any) => b.attendance === 'absent').length + view.filter((v: any) => v.status === 'absent').length) / totalVisits : null;
  const fresh = props.length ? props.filter((p: any) => ['fresh', 'due_soon'].includes(availability(p).state)).length / props.length : null;
  return { verified: !!prof?.nin_verified, completedDeals: deals, ratingAvg: Number(prof?.rating_avg ?? 0), ratingCount: Number(prof?.rating_count ?? 0), disputes,
    attendanceRate: attendance, confirmRate: fresh, responseMinutes: ap?.avg_response_minutes ?? null, professional: ap?.professional_status === 'verified' };
}
export async function refreshAgentLevel(agentId: string) {
  try { const s = await agentStats(agentId); const level = computeAgentLevel(s); await db.from('agent_profiles').upsert({ user_id: agentId, level, level_updated_at: new Date().toISOString() }, { onConflict: 'user_id' }); return level; }
  catch (err) { logger.warn({ err, agentId }, 'agent level refresh failed'); return 'none' as AgentLevel; }
}

// ───────── Leads: from enquiries, distributed inside agencies (§8, §13.4) ─────────
const LISTERS = ['agent', 'landlord', 'estate_manager'];
/** An enquiry or inspection on a listing becomes a trackable lead for the listing's owner (or their agency). */
export async function leadFromEnquiry(o: { propertyId: string; customerId: string; source: 'listing' | 'inspection' | 'shortlet' | 'featured' }) {
  try {
    const { data: p } = await db.from('properties').select('id, owner_id, team_id, title, area, listed_in, price_kobo, bedrooms').eq('id', o.propertyId).maybeSingle();
    if (!p || p.owner_id === o.customerId) return null;
    const { data: owner } = await db.from('profiles').select('id, role').eq('id', p.owner_id).maybeSingle();
    if (!owner || !LISTERS.includes(owner.role)) return null;
    const { data: c } = await db.from('profiles').select('first_name, last_name, phone, email').eq('id', o.customerId).maybeSingle();
    const { data: existing } = await db.from('agent_leads').select('id, stage').eq('owner_id', p.owner_id).eq('customer_id', o.customerId).eq('property_id', p.id).is('merged_into', null).maybeSingle();
    if (existing) {
      if (o.source === 'inspection' && ['new', 'contacted', 'qualified', 'matched'].includes(existing.stage)) await db.from('agent_leads').update({ stage: 'inspection_scheduled', updated_at: new Date().toISOString() }).eq('id', existing.id);
      await db.from('lead_events').insert({ lead_id: existing.id, kind: o.source === 'inspection' ? 'viewing' : 'message', body: o.source === 'inspection' ? 'Booked an inspection' : 'Sent another enquiry' });
      return existing.id;
    }
    const lead = (await db.from('agent_leads').insert({
      owner_id: p.owner_id, team_id: p.team_id ?? null, customer_id: o.customerId, name: [c?.first_name, c?.last_name].filter(Boolean).join(' ') || 'RentCreeb user',
      // Contact details stay in the in-app chat; the lead keeps only what the customer gave RentCreeb, with consent for service messages.
      phone: null, email: null, preferred_contact: 'chat', property_id: p.id, transaction_type: p.listed_in === 'for-sale' ? 'buy' : p.listed_in === 'short-let' ? 'shortlet' : 'rent',
      location: p.area, budget_max_kobo: p.price_kobo, bedrooms: p.bedrooms, source: o.source, stage: o.source === 'inspection' ? 'inspection_scheduled' : 'new',
    }).select('id').single()).data;
    if (!lead) return null;
    await db.from('lead_events').insert({ lead_id: lead.id, kind: 'created', body: `${o.source === 'inspection' ? 'Inspection booked' : 'Enquiry'} on ${p.title}` });
    const assignee = await distributeLead(p.owner_id, p.team_id, { location: p.area, propertyType: p.listed_in });
    if (assignee && assignee !== p.owner_id) {
      await db.from('agent_leads').update({ assigned_to: assignee }).eq('id', lead.id);
      await db.from('lead_events').insert({ lead_id: lead.id, kind: 'assignment', data: { to: assignee, rule: 'auto' } });
      void notify(assignee, 'lead', 'New lead assigned to you', `${p.title}: reply within an hour to win it.`, { leadId: lead.id });
    } else void notify(p.owner_id, 'lead', 'New lead', `${p.title}: reply within an hour to win it.`, { leadId: lead.id });
    return lead.id;
  } catch (err) { logger.warn({ err }, 'lead from enquiry failed'); return null; }
}
/** Agency distribution rule: manual (owner keeps it), round robin, location, specialisation or lightest workload. */
export async function distributeLead(ownerId: string, teamId: string | null, ctx: { location?: string | null; propertyType?: string | null } = {}) {
  const { data: team } = teamId ? await db.from('teams').select('*').eq('id', teamId).maybeSingle() : await db.from('teams').select('*').eq('owner_id', ownerId).eq('kind', 'agency').maybeSingle();
  if (!team || team.kind !== 'agency' || team.distribution === 'manual') return ownerId;
  const { data: members } = await db.from('team_members').select('user_id, agent_role, areas, specializations').eq('team_id', team.id).eq('status', 'active').in('agent_role', ['agent', 'junior_agent', 'sales_manager', 'branch_manager']);
  const pool = (members ?? []).filter((m: any) => m.user_id);
  if (!pool.length) return ownerId;
  const n = (v: unknown) => String(v ?? '').toLowerCase();
  let candidates = pool;
  if (team.distribution === 'location' && ctx.location) { const hit = pool.filter((m: any) => (m.areas ?? []).some((a: string) => n(ctx.location).includes(n(a)) || n(a).includes(n(ctx.location)))); if (hit.length) candidates = hit; }
  if (team.distribution === 'specialization' && ctx.propertyType) { const want = ctx.propertyType === 'for-sale' ? 'residential_sales' : ctx.propertyType === 'short-let' ? 'shortlet_brokerage' : 'residential_rentals'; const hit = pool.filter((m: any) => (m.specializations ?? []).includes(want)); if (hit.length) candidates = hit; }
  if (team.distribution === 'workload' || team.distribution === 'location' || team.distribution === 'specialization') {
    const { data: open } = await db.from('agent_leads').select('assigned_to').in('assigned_to', candidates.map((m: any) => m.user_id)).not('stage', 'in', '(won,lost)');
    const load = new Map<string, number>(); for (const l of open ?? []) load.set(l.assigned_to, (load.get(l.assigned_to) ?? 0) + 1);
    return candidates.sort((a: any, b: any) => (load.get(a.user_id) ?? 0) - (load.get(b.user_id) ?? 0))[0].user_id;
  }
  // Round robin
  const i = team.rr_cursor % candidates.length;
  await db.from('teams').update({ rr_cursor: team.rr_cursor + 1 }).eq('id', team.id);
  return candidates[i].user_id;
}

// ───────── Requirement matching (§9) ─────────
export function requirementScore(r: any, p: any): number | null {
  if (r.listed_in && p.listed_in !== r.listed_in) return null;
  if (r.max_price_kobo && Number(p.price_kobo) > Number(r.max_price_kobo) * 1.1) return null;
  if (r.min_bedrooms && Number(p.bedrooms ?? 0) < r.min_bedrooms) return null;
  if (r.property_type && p.property_type && r.property_type !== p.property_type) return null;
  let score = 50;
  const areas = (r.areas ?? []).map(norm);
  if (areas.length) { const a = norm(p.area); if (!areas.some((x: string) => a === x || a.includes(x) || x.includes(a))) return null; score += 20; }
  if (r.max_price_kobo && Number(p.price_kobo) <= Number(r.max_price_kobo)) score += 15;
  const have = new Set([...(p.amenities ?? []), ...(p.parking ? ['parking'] : [])].map(norm));
  const must = (r.must_have ?? []).map(norm);
  if (must.length) { const got = must.filter((m: string) => have.has(m)).length; score += Math.round((got / must.length) * 15); if (got < must.length) score -= 10; }
  return Math.max(0, Math.min(100, score));
}

// ───────── Commission maths (§12) ─────────
export type SplitIn = { beneficiaryId: string; role: string; pct: number };
/** Total commission from the basis; splits must total 100% and are rounded so the parts add up to the whole. */
export function commissionTotal(basis: string, agreedKobo: number, ratePct?: number | null, fixedKobo?: number | null) {
  if (['fixed', 'referral_flat', 'custom'].includes(basis) && fixedKobo) return Math.round(fixedKobo);
  if (ratePct) return Math.round((agreedKobo * ratePct) / 100);
  return fixedKobo ? Math.round(fixedKobo) : 0;
}
export function splitAmounts(totalKobo: number, splits: SplitIn[]) {
  const sum = splits.reduce((s, x) => s + x.pct, 0);
  if (Math.abs(sum - 100) > 0.001) throw new Error('SPLITS_MUST_TOTAL_100');
  let left = totalKobo;
  return splits.map((x, i) => { const amt = i === splits.length - 1 ? left : Math.floor((totalKobo * x.pct) / 100); left -= amt; return { ...x, amountKobo: amt }; });
}
/** RentCreeb's fee on commissions it collects (env, default 0). Deducted from each beneficiary pro rata. */
/** RentCreeb's fee on a deal commission payment (Admin → Fees & commissions): a % of it or a flat amount, never more than it. */
export const commissionFee = async (amountKobo: number) => feeOn((await getFees()).agentDeal, amountKobo);

/** Migration 052 columns exist? Cached for 10 minutes, so search keeps working if the backend deploys first. */
let colsCache: { at: number; ok: boolean } | null = null;
export async function hasAgentColumns() {
  if (colsCache && Date.now() - colsCache.at < 600_000) return colsCache.ok;
  const { error } = await db.from('properties').select('availability_paused_at').limit(1);
  colsCache = { at: Date.now(), ok: !error };
  return colsCache.ok;
}
