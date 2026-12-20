import { db } from '../lib/supabase';
import { forbidden } from '../lib/errors';
import { notify } from './notify';
import { getFees, type Fee } from './fees';

/**
 * Plans for every role (migration 046, Commercial & Ecosystem Master Plan Section 30): what each plan allows
 * (entitlements and capacity), and how a payment turns into dates (quotes / activation). One place for these rules so
 * listings, properties, units, projects, shortlet commission, analytics, support, the app and the website all agree.
 *
 * Audiences: agent, landlord, manager (estate managers), developer, investor, host (shortlet hosting; a second plan any
 * lister can hold) and artisan. Every audience has a free plan, so nobody is locked out: paid plans add capacity,
 * seats, automation, analytics and (hosts) a lower booking commission. Annual = 10 × monthly (two months free).
 */
export type Billing = 'monthly' | 'yearly';
export type Audience = 'agent' | 'landlord' | 'manager' | 'developer' | 'investor' | 'host' | 'artisan';
export const AUDIENCES: Audience[] = ['agent', 'landlord', 'manager', 'developer', 'investor', 'host', 'artisan'];
export type Limits = { listings?: number; properties?: number; units?: number; projects?: number; seats?: number; extraUnitKobo?: number; promoCredits?: number; analyticsMonths?: number; pro?: boolean };
export type Plan = {
  id: string; code: string | null; audience: Audience; name: string; price_kobo: number; yearly_price_kobo: number | null; interval_days: number;
  listing_limit: number | null; analytics: 'basic' | 'full'; priority_support: boolean; description: string | null; active: boolean; sort_order: number;
  limits: Limits | null; features: string[] | null; commission_pct: number | null; contact_sales: boolean;
};
const DAY = 86_400_000;

/** Which plan family a role buys. Shortlet hosting ('host') is a separate plan any lister can add. */
export const audienceFor = (role: string): Audience | null =>
  role === 'agent' ? 'agent' : role === 'landlord' ? 'landlord' : role === 'estate_manager' ? 'manager' : role === 'developer' ? 'developer'
    : role === 'investor' ? 'investor' : role === 'artisan' ? 'artisan' : null;
/** Who may buy plans of an audience. */
export const canBuy = (role: string, audience: Audience) =>
  audience === 'host' ? ['agent', 'landlord', 'estate_manager'].includes(role) : audienceFor(role) === audience;
/** Whether this account's role may buy plans of an audience (one role per account). */
export const canBuyHeld = (p: { role: string; roles?: string[] | null }, audience: Audience) => canBuy(p.role, audience);

/** Yearly billing = 10 × the monthly price (two months free) unless the plan sets its own yearly price. */
export const yearlyPrice = (monthlyKobo: number) => monthlyKobo * 10;
export const priceFor = (plan: Pick<Plan, 'price_kobo' | 'yearly_price_kobo'>, billing: Billing) =>
  billing === 'yearly' ? Number(plan.yearly_price_kobo ?? yearlyPrice(Number(plan.price_kobo))) : Number(plan.price_kobo);
export const daysFor = (plan: Pick<Plan, 'interval_days'>, billing: Billing) => (billing === 'yearly' ? 365 : Number(plan.interval_days || 30));
/** Extra units (property managers) cost this much per unit for the billing period. */
export const extraUnitsPrice = (plan: Pick<Plan, 'limits'>, units: number, billing: Billing) =>
  Math.max(0, units) * Number(plan.limits?.extraUnitKobo ?? 0) * (billing === 'yearly' ? 10 : 1);
/** Analytics window for the basic level. */
export const BASIC_ANALYTICS_MONTHS = 3;

const limitOf = (p: Plan | null, key: keyof Limits): number | null => {
  if (!p) return null;
  if (key === 'listings' && p.listing_limit != null && p.limits?.listings == null) return p.listing_limit; // legacy agent plans
  const v = p.limits?.[key];
  return typeof v === 'number' ? v : null; // missing = unlimited
};

/** The plain-language list of what a plan includes (used by the apps and website). */
export function planFeatures(p: Plan) {
  if (p.features?.length) return p.features.map((label, i) => ({ key: `f${i}`, label, included: true }));
  return [ // legacy agent plans
    { key: 'listings', label: p.listing_limit == null ? 'Unlimited active listings' : `Up to ${p.listing_limit} active listings`, included: true },
    { key: 'analytics', label: p.analytics === 'full' ? 'Full analytics (up to 24 months)' : `Basic analytics (last ${BASIC_ANALYTICS_MONTHS} months)`, included: true },
    { key: 'priority_support', label: 'Priority support', included: !!p.priority_support },
  ];
}

const planCache = new Map<string, { at: number; plans: Plan[] }>();
/** Active plans for an audience, cheapest first (cached for a minute). */
export async function plansFor(audience: Audience): Promise<Plan[]> {
  const c = planCache.get(audience);
  if (c && Date.now() - c.at < 60_000) return c.plans;
  const { data } = await db.from('subscription_plans').select('*').eq('audience', audience).eq('active', true).order('sort_order').order('price_kobo');
  const plans = (data ?? []) as Plan[];
  planCache.set(audience, { at: Date.now(), plans });
  return plans;
}
export const clearPlanCache = () => planCache.clear();
/** The free plan of an audience (what everyone has without paying). */
export async function freePlan(audience: Audience): Promise<Plan | null> {
  const plans = await plansFor(audience);
  return plans.find((p) => p.code === `${audience}_free` || p.code === 'host_casual') ?? plans.find((p) => Number(p.price_kobo) === 0 && !p.contact_sales) ?? null;
}

/** The user's active paid subscription for an audience (legacy rows without an audience count as 'agent'). */
export async function currentSubscription(userId: string, audience: Audience = 'agent') {
  const { data } = await db.from('subscriptions').select('*, subscription_plans!inner(*)').eq('agent_id', userId).eq('status', 'active')
    .eq('subscription_plans.audience', audience).gt('expires_at', new Date().toISOString()).order('expires_at', { ascending: false }).limit(1).maybeSingle();
  return data as (Record<string, any> & { subscription_plans: Plan; extra_units: number }) | null;
}

export type Usage = { listings: number; properties: number; units: number; projects: number };
/** What the user currently uses against plan capacity. */
export async function usage(userId: string): Promise<Usage> {
  const [{ count: listings }, { data: props }, { count: projects }] = await Promise.all([
    // Listings: waiting for review or live (drafts, paused and rejected don't count).
    db.from('properties').select('id', { count: 'exact', head: true }).eq('owner_id', userId).in('status', ['pending', 'approved']),
    // Properties under management: everything except archived.
    db.from('properties').select('id').eq('owner_id', userId).neq('status', 'archived'),
    db.from('dev_projects').select('id', { count: 'exact', head: true }).eq('developer_id', userId).eq('published', true),
  ]);
  // Units: the user's own properties, properties they manage under a live authorisation (managers), and developer
  // inventory. Failing lookups (before migration 054) count as zero rather than blocking anyone.
  const { data: managed } = await db.from('property_authorizations').select('property_id').eq('grantee_id', userId).eq('role', 'manager').eq('status', 'active').then((x) => x, () => ({ data: [] as any[] }));
  const ids = [...new Set([...(props ?? []).map((p: any) => p.id), ...(managed ?? []).map((m: any) => m.property_id)])];
  const [{ count: units }, { count: devUnits }] = await Promise.all([
    ids.length ? db.from('units').select('id', { count: 'exact', head: true }).in('property_id', ids) : Promise.resolve({ count: 0 }),
    db.from('dev_units').select('id, dev_projects!inner(developer_id)', { count: 'exact', head: true }).eq('dev_projects.developer_id', userId).not('status', 'in', '(withdrawn,draft)').then((x) => x, () => ({ count: 0 })),
  ]);
  return { listings: listings ?? 0, properties: (props ?? []).length, units: (units ?? 0) + (devUnits ?? 0), projects: projects ?? 0 };
}
/** Kept for older callers. */
export const listingsUsed = async (ownerId: string) => (await usage(ownerId)).listings;

export type Entitlements = {
  audience: Audience | null;
  /** Kept for older app builds: true only when the role has nothing usable without paying (none today: every role has a free plan). */
  needsPlan: boolean;
  /** A paid plan is active. */
  active: boolean;
  plan: Plan | null;
  isFree: boolean;
  expiresAt: string | null;
  limits: { listings: number | null; properties: number | null; units: number | null; projects: number | null; seats: number | null };
  extraUnits: number;
  usage: Usage;
  /** Older app builds read these two. */
  listingLimit: number | null;
  listingsUsed: number;
  analytics: 'none' | 'basic' | 'full';
  analyticsMonths: number;
  prioritySupport: boolean;
  promoCredits: number;
};

/** What the user's plan (or the free plan) allows right now, with their usage. */
export async function entitlements(user: { id: string; role: string }, audience: Audience | null = audienceFor(user.role)): Promise<Entitlements> {
  const [use, sub, free] = await Promise.all([usage(user.id), audience ? currentSubscription(user.id, audience) : null, audience ? freePlan(audience) : null]);
  const plan = (sub?.subscription_plans as Plan | undefined) ?? free;
  const extraUnits = Number(sub?.extra_units ?? 0);
  const units = limitOf(plan, 'units');
  const limits = {
    listings: limitOf(plan, 'listings'), properties: limitOf(plan, 'properties'), units: units == null ? null : units + extraUnits,
    projects: limitOf(plan, 'projects'), seats: limitOf(plan, 'seats'),
  };
  const analytics = plan?.analytics ?? 'basic';
  return {
    audience, needsPlan: false, active: !!sub, plan, isFree: !sub, expiresAt: sub?.expires_at ?? null, limits, extraUnits, usage: use,
    listingLimit: limits.listings, listingsUsed: use.listings, analytics,
    analyticsMonths: Number(plan?.limits?.analyticsMonths ?? (analytics === 'full' ? 24 : BASIC_ANALYTICS_MONTHS)),
    prioritySupport: !!plan?.priority_support, promoCredits: Number(plan?.limits?.promoCredits ?? 0),
  };
}

const LIMIT_TEXT: Record<'listings' | 'properties' | 'units' | 'projects', (n: number) => string> = {
  listings: (n) => `${n} active listing${n === 1 ? '' : 's'}`, properties: (n) => `${n} propert${n === 1 ? 'y' : 'ies'}`,
  units: (n) => `${n} unit${n === 1 ? '' : 's'}`, projects: (n) => `${n} published project${n === 1 ? '' : 's'}`,
};
/**
 * Refuses an action that would go over the plan's capacity (listing, property, units or project).
 * Code LISTING_LIMIT_REACHED (older apps open the plans page on it) with the plan name and what to do.
 */
export async function assertCapacity(user: { id: string; role: string }, kind: 'listings' | 'properties' | 'units' | 'projects', adding = 1) {
  if (adding <= 0) return;
  const ent = await entitlements(user);
  const limit = ent.limits[kind];
  if (limit == null) return;
  const used = ent.usage[kind];
  if (used + adding <= limit) return;
  const name = ent.plan?.name ?? 'free';
  const extra = kind === 'units' && ent.plan?.limits?.extraUnitKobo ? ' or add extra units' : '';
  throw forbidden(`Your ${name} plan allows ${LIMIT_TEXT[kind](limit)} (you have ${used}). Upgrade your plan${extra} to add more.`, 'LISTING_LIMIT_REACHED');
}

/**
 * Booking commission for a shortlet host: a paid host plan's percentage; otherwise the no-plan host commission from
 * Admin → Fees & commissions, which is either a flat amount per booking or a percentage (the free host plan's
 * percentage when it sets one).
 */
export async function hostCommission(hostId: string): Promise<Fee> {
  const sub = await currentSubscription(hostId, 'host');
  if (sub?.subscription_plans?.commission_pct != null) return { mode: 'pct', value: Number(sub.subscription_plans.commission_pct) };
  const f = (await getFees()).shortletHost;
  if (f.mode === 'flat') return f;
  const free = await freePlan('host');
  return { mode: 'pct', value: Number(free?.commission_pct ?? f.value) };
}

/**
 * What paying for `plan` on `billing` would do right now:
 * - new: starts now.
 * - renewal (same plan while active): adds the new period on top of the current end date, nothing is lost.
 * - change (different plan of the same audience while active): starts now; the unused value of the current plan is
 *   converted into extra days on the new plan at the new plan's daily price (upgrade = fewer bonus days, downgrade = more).
 */
export async function quote(userId: string, plan: Plan, billing: Billing, extraUnits = 0, now = new Date()) {
  const amountKobo = priceFor(plan, billing) + extraUnitsPrice(plan, extraUnits, billing);
  const days = daysFor(plan, billing);
  const cur = await currentSubscription(userId, plan.audience ?? 'agent');
  if (!cur) {
    return { kind: 'new' as const, amountKobo, days, carriedDays: 0, startsAt: now.toISOString(), expiresAt: new Date(now.getTime() + days * DAY).toISOString(), current: null };
  }
  const curPlan = cur.subscription_plans;
  const curBilling: Billing = cur.billing_cycle === 'yearly' ? 'yearly' : 'monthly';
  const remainingMs = Math.max(0, new Date(cur.expires_at).getTime() - now.getTime());
  if (curPlan.id === plan.id && Number(cur.extra_units ?? 0) === extraUnits) {
    const start = new Date(cur.expires_at);
    return { kind: 'renewal' as const, amountKobo, days, carriedDays: Math.floor(remainingMs / DAY), startsAt: now.toISOString(), expiresAt: new Date(start.getTime() + days * DAY).toISOString(), current: cur };
  }
  // Value left on the current plan, in kobo, then bought back as days of the new plan.
  const curTotal = priceFor(curPlan, curBilling) + extraUnitsPrice(curPlan, Number(cur.extra_units ?? 0), curBilling);
  const curDaily = curTotal / daysFor(curPlan, curBilling);
  const newDaily = amountKobo / days;
  const remainingValue = (remainingMs / DAY) * curDaily;
  const carriedDays = newDaily > 0 ? Math.floor(remainingValue / newDaily) : 0;
  const kind = amountKobo / days >= curDaily ? 'upgrade' as const : 'downgrade' as const;
  return { kind, amountKobo, days, carriedDays, startsAt: now.toISOString(), expiresAt: new Date(now.getTime() + (days + carriedDays) * DAY).toISOString(), current: cur };
}

/** After Paystack confirms the payment: activate the subscription with the dates from `quote` (computed at payment time). */
export async function activateSubscription(subscriptionId: string) {
  const { data: sub } = await db.from('subscriptions').select('*, subscription_plans(*)').eq('id', subscriptionId).maybeSingle();
  if (!sub || sub.status === 'active') return null; // unknown or already activated (webhook retries)
  const plan = sub.subscription_plans as Plan;
  const q = await quote(sub.agent_id, plan, sub.billing_cycle === 'yearly' ? 'yearly' : 'monthly', Number(sub.extra_units ?? 0));
  if (q.current) await db.from('subscriptions').update({ status: 'expired' }).eq('id', q.current.id);
  await db.from('subscriptions').update({
    status: 'active', starts_at: q.startsAt, expires_at: q.expiresAt, carried_days: q.carriedDays, replaces_subscription_id: q.current?.id ?? null,
  }).eq('id', sub.id);
  return { ...q, plan };
}

/** Daily: remind subscribers 7, 3 and 1 days before a plan ends (plans never renew on their own). */
export async function runPlanExpiryReminders(now = new Date(), notifyFn?: (userId: string, type: string, title: string, body: string, data?: Record<string, unknown>) => Promise<unknown>) {
  const send = notifyFn ?? notify;
  const soon = new Date(now.getTime() + 8 * DAY).toISOString();
  const { data } = await db.from('subscriptions').select('id, agent_id, expires_at, subscription_plans(name, audience)').eq('status', 'active')
    .gt('expires_at', now.toISOString()).lt('expires_at', soon);
  for (const s of data ?? []) {
    const days = Math.ceil((new Date(s.expires_at).getTime() - now.getTime()) / DAY);
    if (![7, 3, 1].includes(days)) continue;
    const plan = (s as any).subscription_plans;
    const what = plan?.audience === 'host' ? 'Your host commission returns to 12% when it ends.' : 'After that you move to the free plan and can\'t add more than it allows.';
    await send(s.agent_id, 'subscription_expiring', days === 1 ? 'Your plan ends tomorrow' : `Your plan ends in ${days} days`,
      `${plan?.name ?? 'Your'} plan ends on ${new Date(s.expires_at).toLocaleDateString('en-NG', { day: 'numeric', month: 'long' })}. ${what} Renewing early adds the time on top.`, { subscriptionId: s.id });
  }
}
