import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import { currentSubscription, freePlan } from './plans';

/**
 * Artisan marketplace rules (migration 051, artisan spec). Everything here is pure or read-only so routes, crons and
 * tests share one definition of: service taxonomy and high-risk work, earned performance levels, plan features,
 * the permission check for job actions, and the job-matching score.
 */

// ───────── Taxonomy ─────────
export type Category = { code: string; parent_code: string | null; name: string; high_risk: boolean; sort_order: number; active: boolean };
let cache: { at: number; rows: Category[] } | null = null;
export async function categories(): Promise<Category[]> {
  if (cache && Date.now() - cache.at < 5 * 60_000) return cache.rows;
  const { data, error } = await db.from('service_categories').select('*').order('sort_order');
  if (error) return cache?.rows ?? FALLBACK; // before migration 051
  cache = { at: Date.now(), rows: (data ?? []) as Category[] };
  return cache.rows;
}
export const clearCategoryCache = () => { cache = null; };
/** Used before migration 051 runs, so the app still gets a list. */
const FALLBACK: Category[] = ['Plumbing', 'Electrical', 'Carpentry', 'Painting', 'Tiling', 'Air conditioning', 'Cleaning', 'Generator services', 'Solar and inverter',
  'Roofing', 'Masonry', 'Pest control', 'Security systems', 'Internet and technology', 'Glass and aluminium', 'Moving services', 'Landscaping', 'Facility maintenance',
  'Appliance repairs', 'Upholstery'].map((name, i) => ({ code: name.toLowerCase().split(' ')[0], parent_code: null, name, high_risk: ['Electrical', 'Solar and inverter', 'Masonry'].includes(name), sort_order: i, active: true }));

const norm = (v: unknown) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
/** Map a code or a free-text category ("Plumbing", "AC repair") to a taxonomy row. */
export function resolveCategory(rows: Category[], value: unknown): Category | null {
  const v = norm(value); if (!v) return null;
  return rows.find((c) => c.code === String(value)) ?? rows.find((c) => norm(c.name) === v)
    ?? rows.find((c) => !c.parent_code && (v.startsWith(norm(c.name).split(' ')[0]) || norm(c.name).startsWith(v))) ?? null;
}
/** A job is high-risk when its service (or its main category, when only that is known) is marked high-risk. */
export function isHighRisk(rows: Category[], code: string | null | undefined, category?: string | null): boolean {
  const c = code ? rows.find((x) => x.code === code) : resolveCategory(rows, category);
  return !!c?.high_risk;
}
export const mainOf = (code: string | null | undefined) => (code ? code.split('.')[0] : null);

// ───────── Performance levels (earned, never bought) ─────────
export type Level = 'none' | 'bronze' | 'silver' | 'gold' | 'elite';
export type PerfStats = { completed: number; ratingAvg: number; ratingCount: number; disputes: number; cancellations: number; responseMinutes: number | null; professional: boolean };
/**
 * Bronze: approved and at least one completed job. Silver: 10+ jobs, 4.0+ from 5+ reviews.
 * Gold: 40+ jobs, 4.5+ from 20+ reviews, dispute rate ≤ 5%, responds within a day on average.
 * Elite: 100+ jobs, 4.7+ from 50+ reviews, dispute rate ≤ 2%, cancellations ≤ 3%, and professionally verified.
 * Ratings never decide alone: few reviews can't outrank a long, solid track record.
 */
export function computeLevel(s: PerfStats): Level {
  if (s.completed < 1) return 'none';
  const disputeRate = s.completed ? s.disputes / s.completed : 0;
  const cancelRate = s.completed ? s.cancellations / (s.completed + s.cancellations) : 0;
  const fast = s.responseMinutes == null || s.responseMinutes <= 24 * 60;
  if (s.completed >= 100 && s.ratingCount >= 50 && s.ratingAvg >= 4.7 && disputeRate <= 0.02 && cancelRate <= 0.03 && s.professional && fast) return 'elite';
  if (s.completed >= 40 && s.ratingCount >= 20 && s.ratingAvg >= 4.5 && disputeRate <= 0.05 && fast) return 'gold';
  if (s.completed >= 10 && s.ratingCount >= 5 && s.ratingAvg >= 4.0) return 'silver';
  return 'bronze';
}
export const LEVEL_LABEL: Record<Level, string> = { none: 'New', bronze: 'Bronze Artisan', silver: 'Silver Artisan', gold: 'Gold Artisan', elite: 'Elite Artisan' };

export async function perfStats(artisanId: string): Promise<PerfStats> {
  const [done, cancelled, prof, profile, disputes, quotes] = await Promise.all([
    db.from('jobs').select('id', { count: 'exact', head: true }).eq('artisan_id', artisanId).eq('status', 'completed'),
    db.from('jobs').select('id', { count: 'exact', head: true }).eq('artisan_id', artisanId).eq('status', 'cancelled').not('started_at', 'is', null),
    db.from('artisan_profiles').select('professional_status').eq('user_id', artisanId).maybeSingle(),
    db.from('profiles').select('rating_avg, rating_count').eq('id', artisanId).maybeSingle(),
    db.from('job_disputes').select('id, jobs!inner(artisan_id)', { count: 'exact', head: true }).eq('jobs.artisan_id', artisanId).in('resolution', ['partial_refund', 'full_refund', 'correction']),
    db.from('job_quotes').select('created_at, jobs(created_at)').eq('artisan_id', artisanId).neq('status', 'draft').order('created_at', { ascending: false }).limit(50),
  ]);
  const gaps = (quotes.data ?? []).map((q: any) => (Date.parse(q.created_at) - Date.parse(q.jobs?.created_at ?? q.created_at)) / 60_000).filter((m) => m >= 0);
  return {
    completed: done.count ?? 0, cancellations: cancelled.count ?? 0, disputes: disputes.error ? 0 : disputes.count ?? 0,
    ratingAvg: Number(profile.data?.rating_avg ?? 0), ratingCount: Number(profile.data?.rating_count ?? 0),
    responseMinutes: gaps.length ? Math.round(gaps.sort((a, b) => a - b)[Math.floor(gaps.length / 2)]) : null,
    professional: prof.data?.professional_status === 'verified',
  };
}
/** Recompute and store an artisan's level (after each completed job, review or dispute decision; and nightly). */
export async function refreshLevel(artisanId: string): Promise<Level> {
  try {
    const s = await perfStats(artisanId);
    const level = computeLevel(s);
    await db.from('artisan_profiles').update({ level, level_updated_at: new Date().toISOString(), avg_response_minutes: s.responseMinutes }).eq('user_id', artisanId);
    return level;
  } catch (err) { logger.warn({ err, artisanId }, 'level refresh failed'); return 'none'; }
}

// ───────── Plan features (Free / Pro / Business) ─────────
export type ArtisanPlan = { code: string; name: string; pro: boolean; business: boolean; portfolio: number | null; templates: number | null; seats: number | null; locations: number | null; expiresAt: string | null };
export async function artisanPlan(userId: string): Promise<ArtisanPlan> {
  const sub = await currentSubscription(userId, 'artisan').catch(() => null);
  const plan: any = sub?.subscription_plans ?? (await freePlan('artisan').catch(() => null));
  const l = plan?.limits ?? {};
  const num = (v: unknown) => (typeof v === 'number' ? v : null);
  return { code: plan?.code ?? 'artisan_free', name: plan?.name ?? 'Free', pro: !!l.pro, business: !!l.business, portfolio: num(l.portfolio) ?? 12, templates: num(l.templates) ?? 3,
    seats: num(l.seats) ?? 1, locations: num(l.locations) ?? 1, expiresAt: sub?.expires_at ?? null };
}

// ───────── Permission evaluation (spec §27): every condition must pass ─────────
export type Denial = { ok: false; code: string; message: string };
export type Allowed = { ok: true };
type ArtisanRow = { review_status?: string; account_status?: string; restricted_categories?: string[] | null; professional_status?: string; professional_categories?: string[] | null; bookings_paused?: boolean };
type JobRow = { status: string; high_risk?: boolean | null; service_code?: string | null; category?: string; invited_artisan_id?: string | null };

/**
 * May this artisan quote on (or accept) this job?
 *  1. account active   2. identity verified   3. profile approved   4. professional verification for high-risk work
 *  5. category not restricted   6. the job is open to them (open market, or they were invited)   7. the job is in a quotable state.
 * Subscriptions never decide this: Free artisans can find, quote and earn.
 */
export function canQuote(user: { id: string; nin_verified?: boolean | null; is_suspended?: boolean | null }, ap: ArtisanRow | null, job: JobRow, rows: Category[]): Allowed | Denial {
  if (!ap) return { ok: false, code: 'ARTISAN_NOT_APPROVED', message: 'Finish your artisan profile and submit it for review first.' };
  if (user.is_suspended || ap.account_status === 'suspended') return { ok: false, code: 'ACCOUNT_SUSPENDED', message: 'Your artisan account is suspended. Contact RentCreeb Support.' };
  if (ap.account_status === 'under_review') return { ok: false, code: 'ACCOUNT_UNDER_REVIEW', message: 'Your account is under review, so you can’t take new jobs right now.' };
  if (!user.nin_verified) return { ok: false, code: 'VERIFICATION_REQUIRED', message: 'Verify your identity (NIN) to quote on jobs.' };
  if (ap.review_status !== 'approved') return { ok: false, code: 'ARTISAN_NOT_APPROVED', message: 'Your artisan profile is not approved yet.' };
  if (ap.bookings_paused) return { ok: false, code: 'BOOKINGS_PAUSED', message: 'You paused new bookings. Resume them in Business → Services.' };
  const cat = (job.service_code ? rows.find((c) => c.code === job.service_code) : null) ?? resolveCategory(rows, job.category);
  const main = mainOf(cat?.code);
  const restricted = ap.restricted_categories ?? [];
  if (cat && (restricted.includes(cat.code) || (main && restricted.includes(main)))) return { ok: false, code: 'CATEGORY_RESTRICTED', message: 'RentCreeb has restricted you from this kind of work. Contact support to discuss it.' };
  const highRisk = job.high_risk ?? !!cat?.high_risk;
  if (highRisk) {
    const cleared = ap.professional_status === 'verified' && (ap.professional_categories ?? []).some((c) => c === cat?.code || c === main);
    if (!cleared) return { ok: false, code: 'PROFESSIONAL_VERIFICATION_REQUIRED', message: `${cat?.name ?? 'This work'} is safety-critical. Upload a relevant certificate or licence in Business → Credentials; once RentCreeb verifies it you can quote.` };
  }
  if (job.invited_artisan_id && job.invited_artisan_id !== user.id) return { ok: false, code: 'NOT_INVITED', message: 'This customer asked a specific artisan.' };
  if (job.status !== 'open') return { ok: false, code: 'BAD_STATE', message: 'This job is no longer taking quotes.' };
  return { ok: true };
}

// ───────── Job matching (spec §7.2, §7.5) ─────────
export type MatchArtisan = {
  user_id: string; skill_category?: string | null; additional_skills?: string[] | null; categories?: string[] | null; service_areas?: string[] | null; coverage_lgas?: string[] | null;
  available?: boolean; availability_status?: string; base_lat?: number | null; base_lng?: number | null; max_travel_km?: number | null; travel_outside?: boolean; emergency_service?: boolean;
  min_job_kobo?: number | null; level?: string; avg_response_minutes?: number | null; professional_status?: string; professional_categories?: string[] | null;
  restricted_categories?: string[] | null; account_status?: string; review_status?: string; bookings_paused?: boolean;
};
export type MatchJob = { category?: string; service_code?: string | null; title?: string; area?: string | null; lga?: string | null; lat?: number | null; lng?: number | null; urgency?: string; budget_max_kobo?: number; high_risk?: boolean };
const LEVEL_POINTS: Record<string, number> = { none: 0, bronze: 2, silver: 5, gold: 8, elite: 10 };
const km = (aLat: number, aLng: number, bLat: number, bLng: number) => {
  const r = (d: number) => (d * Math.PI) / 180; const dLat = r(bLat - aLat), dLng = r(bLng - aLng);
  return 2 * 6371 * Math.asin(Math.sqrt(Math.sin(dLat / 2) ** 2 + Math.cos(r(aLat)) * Math.cos(r(bLat)) * Math.sin(dLng / 2) ** 2));
};
/**
 * Score 0–100 for how well an artisan fits a job, or null when they must not get it at all (wrong trade, out of
 * coverage, unavailable, not cleared for high-risk work, restricted). Weights: skill 35, distance/coverage 20,
 * budget fit 10, response speed 10, track record (earned level) 10, workload 10, emergency fit 5.
 * Paid plans and promotions play no part (spec §7.5).
 */
export function matchScore(a: MatchArtisan, job: MatchJob, rows: Category[], ctx: { activeJobs?: number } = {}): number | null {
  if (a.review_status && a.review_status !== 'approved') return null;
  if (a.account_status && a.account_status !== 'active' && a.account_status !== 'restricted') return null;
  if (a.available === false || a.availability_status === 'unavailable' || a.bookings_paused) return null;
  const cat = (job.service_code ? rows.find((c) => c.code === job.service_code) : null) ?? resolveCategory(rows, job.category);
  const main = mainOf(cat?.code);
  if (cat && (a.restricted_categories ?? []).some((c) => c === cat.code || c === main)) return null;
  if ((job.high_risk ?? cat?.high_risk) && !(a.professional_status === 'verified' && (a.professional_categories ?? []).some((c) => c === cat?.code || c === main))) return null;
  // Skill
  const codes = a.categories ?? [];
  const words = [a.skill_category, ...(a.additional_skills ?? [])].map(norm).filter(Boolean);
  let skill = 0;
  if (cat && codes.includes(cat.code)) skill = 35;
  else if (main && codes.includes(main)) skill = 30;
  else if (cat && words.some((w) => w === norm(cat.name) || (main && w.startsWith(main)) || norm(cat.name).startsWith(w))) skill = 28;
  else if (words.some((w) => w.length > 3 && norm(job.title).includes(w))) skill = 20;
  else if (words.some((w) => ['other', 'general repair', 'handyman'].includes(w))) skill = 10;
  if (!skill) return null;
  // Coverage / distance
  let place = 10;
  if (job.lat != null && job.lng != null && a.base_lat != null && a.base_lng != null) {
    const d = km(a.base_lat, a.base_lng, job.lat, job.lng);
    if (a.max_travel_km && d > a.max_travel_km && !a.travel_outside) return null;
    place = Math.max(0, 20 - Math.round(d / 2));
  } else {
    const areas = [...(a.service_areas ?? []), ...(a.coverage_lgas ?? [])].map(norm).filter(Boolean);
    const where = [norm(job.area), norm(job.lga)].filter(Boolean);
    if (areas.length && where.length) {
      const hit = where.some((w) => areas.some((x) => w === x || w.startsWith(x + ' ') || x.startsWith(w + ' ') || w.includes(' ' + x)));
      if (!hit && !a.travel_outside) return null;
      place = hit ? 20 : 5;
    }
  }
  const budget = !job.budget_max_kobo || !a.min_job_kobo || job.budget_max_kobo >= a.min_job_kobo ? 10 : 0;
  const rm = a.avg_response_minutes;
  const response = rm == null ? 5 : rm <= 60 ? 10 : rm <= 6 * 60 ? 7 : rm <= 24 * 60 ? 4 : 1;
  const record = LEVEL_POINTS[a.level ?? 'none'] ?? 0;
  const load = ctx.activeJobs == null ? 7 : Math.max(0, 10 - ctx.activeJobs * 2);
  const urgent = job.urgency === 'urgent' ? (a.emergency_service ? 5 : 0) : 5;
  if (a.availability_status === 'busy') return Math.round((skill + place + budget + response + record + Math.min(load, 3) + urgent) * 0.8);
  return skill + place + budget + response + record + load + urgent;
}

/** Best-matching artisans for a job: top `limit` by score (not every artisan in the city). */
export async function matchArtisans(job: MatchJob & { id?: string }, excludeIds: string[] = [], limit = 25) {
  const rows = await categories();
  const { data: pros, error } = await db.from('artisan_profiles').select('*').eq('review_status', 'approved').limit(2000);
  if (error) return [];
  const ids = (pros ?? []).map((p: any) => p.user_id);
  const { data: active } = ids.length ? await db.from('jobs').select('artisan_id').in('artisan_id', ids).in('status', ['assigned', 'diagnosing', 'awaiting_approval', 'approved', 'in_progress']) : { data: [] as any[] };
  const load = new Map<string, number>(); for (const j of active ?? []) load.set(j.artisan_id, (load.get(j.artisan_id) ?? 0) + 1);
  return (pros ?? []).filter((p: any) => !excludeIds.includes(p.user_id))
    .map((p: any) => ({ id: p.user_id as string, score: matchScore(p, job, rows, { activeJobs: load.get(p.user_id) ?? 0 }) }))
    .filter((x): x is { id: string; score: number } => x.score != null)
    .sort((x, y) => y.score - x.score).slice(0, limit);
}

// ───────── Earnings breakdown (spec §13.1: never mix these balances) ─────────
export async function earningsSummary(userId: string) {
  const [wallet, held, released, payouts, disputed, refunds] = await Promise.all([
    db.from('wallets').select('available_kobo').eq('user_id', userId).maybeSingle(),
    db.from('escrows').select('amount_kobo, fee_kobo, job_id').eq('payee_id', userId).eq('kind', 'job').eq('status', 'held'),
    db.from('escrows').select('amount_kobo, fee_kobo').eq('payee_id', userId).eq('kind', 'job').eq('status', 'released'),
    db.from('withdrawals').select('amount_kobo, status').eq('user_id', userId),
    db.from('job_disputes').select('job_id, jobs!inner(artisan_id)').eq('jobs.artisan_id', userId).not('status', 'in', '(resolved,closed)'),
    db.from('escrows').select('amount_kobo').eq('payee_id', userId).eq('kind', 'job').eq('status', 'refunded'),
  ]);
  const disputedJobs = new Set((disputed.error ? [] : disputed.data ?? []).map((d: any) => d.job_id));
  const net = (e: any) => Number(e.amount_kobo) - Number(e.fee_kobo ?? 0);
  const heldRows = held.data ?? [];
  const sum = (xs: any[], f: (x: any) => number) => xs.reduce((s, x) => s + f(x), 0);
  return {
    availableKobo: Number(wallet.data?.available_kobo ?? 0),
    pendingKobo: sum(heldRows.filter((e: any) => !disputedJobs.has(e.job_id)), net),
    reservedKobo: sum(heldRows.filter((e: any) => disputedJobs.has(e.job_id)), net),
    totalEarnedKobo: sum(released.data ?? [], net),
    commissionPaidKobo: sum(released.data ?? [], (e) => Number(e.fee_kobo ?? 0)),
    withdrawnKobo: sum((payouts.data ?? []).filter((p: any) => p.status === 'success'), (p) => Number(p.amount_kobo)),
    refundsKobo: sum(refunds.data ?? [], (e) => Number(e.amount_kobo)),
  };
}
