import { db } from '../lib/supabase';
import { notify } from './notify';

/**
 * Agent plans: what each plan allows (entitlements), and how a payment turns into dates (quotes / activation).
 * One place for these rules so listings, analytics, support, the app and the website all agree.
 */
export type Billing = 'monthly' | 'yearly';
export type Plan = {
  id: string; name: string; price_kobo: number; interval_days: number; listing_limit: number | null;
  analytics: 'basic' | 'full'; priority_support: boolean; description: string | null; active: boolean; sort_order: number;
};

const DAY = 86_400_000;
/** Yearly billing = 12 months less 20%, rounded to the naira (same as the apps show). */
export const yearlyPrice = (monthlyKobo: number) => Math.round((monthlyKobo * 12 * 0.8) / 100) * 100;
export const priceFor = (plan: Pick<Plan, 'price_kobo'>, billing: Billing) => (billing === 'yearly' ? yearlyPrice(Number(plan.price_kobo)) : Number(plan.price_kobo));
export const daysFor = (plan: Pick<Plan, 'interval_days'>, billing: Billing) => (billing === 'yearly' ? 365 : Number(plan.interval_days || 30));

/** Analytics window for the basic level. */
export const BASIC_ANALYTICS_MONTHS = 3;

/** The plain-language list of what a plan includes (used by the apps and website). */
export function planFeatures(p: Pick<Plan, 'listing_limit' | 'analytics' | 'priority_support'>) {
  return [
    { key: 'listings', label: p.listing_limit == null ? 'Unlimited active listings' : `Up to ${p.listing_limit} active listings`, included: true },
    { key: 'escrow', label: 'Escrow-protected inspection bookings', included: true },
    { key: 'analytics', label: p.analytics === 'full' ? 'Full analytics (up to 24 months)' : `Basic analytics (last ${BASIC_ANALYTICS_MONTHS} months)`, included: true },
    { key: 'priority_support', label: 'Priority support', included: !!p.priority_support },
  ];
}

export async function currentSubscription(agentId: string) {
  const { data } = await db.from('subscriptions').select('*, subscription_plans(*)').eq('agent_id', agentId).eq('status', 'active')
    .gt('expires_at', new Date().toISOString()).order('expires_at', { ascending: false }).limit(1).maybeSingle();
  return data as (Record<string, any> & { subscription_plans: Plan }) | null;
}

export type Entitlements = {
  /** Agents need a plan; landlords and estate managers manage their own properties without one. */
  needsPlan: boolean;
  active: boolean;
  plan: Plan | null;
  expiresAt: string | null;
  listingLimit: number | null; // null = unlimited
  listingsUsed: number;
  analytics: 'none' | 'basic' | 'full';
  prioritySupport: boolean;
};

/** Counted against the listing limit: listings waiting for review or live. */
export async function listingsUsed(ownerId: string) {
  const { count } = await db.from('properties').select('id', { count: 'exact', head: true }).eq('owner_id', ownerId).in('status', ['pending', 'approved']);
  return count ?? 0;
}

export async function entitlements(user: { id: string; role: string }): Promise<Entitlements> {
  const used = await listingsUsed(user.id);
  if (user.role !== 'agent') {
    return { needsPlan: false, active: true, plan: null, expiresAt: null, listingLimit: null, listingsUsed: used, analytics: 'full', prioritySupport: false };
  }
  const sub = await currentSubscription(user.id);
  const plan = sub?.subscription_plans ?? null;
  return {
    needsPlan: true, active: !!sub, plan, expiresAt: sub?.expires_at ?? null,
    listingLimit: plan ? plan.listing_limit : 0, listingsUsed: used,
    analytics: plan ? plan.analytics : 'basic', prioritySupport: !!plan?.priority_support,
  };
}

/**
 * What paying for `plan` on `billing` would do right now:
 * - new: starts now.
 * - renewal (same plan while active): adds the new period on top of the current end date, nothing is lost.
 * - change (different plan while active): starts now; the unused value of the current plan is converted into extra
 *   days on the new plan at the new plan's daily price (upgrade = fewer bonus days, downgrade = more).
 */
export async function quote(agentId: string, plan: Plan, billing: Billing, now = new Date()) {
  const amountKobo = priceFor(plan, billing);
  const days = daysFor(plan, billing);
  const cur = await currentSubscription(agentId);
  if (!cur) {
    return { kind: 'new' as const, amountKobo, days, carriedDays: 0, startsAt: now.toISOString(), expiresAt: new Date(now.getTime() + days * DAY).toISOString(), current: null };
  }
  const curPlan = cur.subscription_plans;
  const curBilling: Billing = cur.billing_cycle === 'yearly' ? 'yearly' : 'monthly';
  const remainingMs = Math.max(0, new Date(cur.expires_at).getTime() - now.getTime());
  if (curPlan.id === plan.id) {
    const start = new Date(cur.expires_at);
    return { kind: 'renewal' as const, amountKobo, days, carriedDays: Math.floor(remainingMs / DAY), startsAt: now.toISOString(), expiresAt: new Date(start.getTime() + days * DAY).toISOString(), current: cur };
  }
  // Value left on the current plan, in kobo, then bought back as days of the new plan.
  const curDaily = priceFor(curPlan, curBilling) / daysFor(curPlan, curBilling);
  const newDaily = amountKobo / days;
  const remainingValue = (remainingMs / DAY) * curDaily;
  const carriedDays = newDaily > 0 ? Math.floor(remainingValue / newDaily) : 0;
  const kind = priceFor(plan, 'monthly') >= priceFor(curPlan, 'monthly') ? 'upgrade' as const : 'downgrade' as const;
  return { kind, amountKobo, days, carriedDays, startsAt: now.toISOString(), expiresAt: new Date(now.getTime() + (days + carriedDays) * DAY).toISOString(), current: cur };
}

/** After Paystack confirms the payment: activate the subscription with the dates from `quote` (computed at payment time). */
export async function activateSubscription(subscriptionId: string) {
  const { data: sub } = await db.from('subscriptions').select('*, subscription_plans(*)').eq('id', subscriptionId).maybeSingle();
  if (!sub || sub.status === 'active') return null; // unknown or already activated (webhook retries)
  const q = await quote(sub.agent_id, sub.subscription_plans as Plan, sub.billing_cycle === 'yearly' ? 'yearly' : 'monthly');
  if (q.current) await db.from('subscriptions').update({ status: 'expired' }).eq('id', q.current.id);
  await db.from('subscriptions').update({
    status: 'active', starts_at: q.startsAt, expires_at: q.expiresAt, carried_days: q.carriedDays, replaces_subscription_id: q.current?.id ?? null,
  }).eq('id', sub.id);
  return { ...q, plan: sub.subscription_plans as Plan };
}

/** Daily: remind agents 7, 3 and 1 days before their plan ends (plans never renew on their own). */
export async function runPlanExpiryReminders(now = new Date(), notifyFn?: (userId: string, type: string, title: string, body: string, data?: Record<string, unknown>) => Promise<unknown>) {
  const send = notifyFn ?? notify;
  const soon = new Date(now.getTime() + 8 * DAY).toISOString();
  const { data } = await db.from('subscriptions').select('id, agent_id, expires_at, subscription_plans(name)').eq('status', 'active')
    .gt('expires_at', now.toISOString()).lt('expires_at', soon);
  for (const s of data ?? []) {
    const days = Math.ceil((new Date(s.expires_at).getTime() - now.getTime()) / DAY);
    if (![7, 3, 1].includes(days)) continue;
    const name = (s as any).subscription_plans?.name ?? 'Your';
    await send(s.agent_id, 'subscription_expiring', days === 1 ? 'Your plan ends tomorrow' : `Your plan ends in ${days} days`,
      `${name} plan ends on ${new Date(s.expires_at).toLocaleDateString('en-NG', { day: 'numeric', month: 'long' })}. Renew now to keep your listings visible; renewing early adds the time on top.`, { subscriptionId: s.id });
  }
}
