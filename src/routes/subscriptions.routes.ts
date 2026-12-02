import { Router } from 'express';
import { z } from 'zod';
import { db, unwrap } from '../lib/supabase';
import { uuid } from '../lib/common';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { authenticate, requireVerified } from '../middleware/auth';
import { createPayment } from '../services/payments';
import { isWebUrl } from '../lib/webAuth';
import { AUDIENCES, audienceFor, canBuy, canBuyHeld, entitlements, extraUnitsPrice, planFeatures, priceFor, quote, type Audience, type Plan } from '../services/plans';

export { yearlyPrice } from '../services/plans';

/**
 * Plans for every role (migration 046): agent, landlord, manager, developer, investor, shortlet host, artisan.
 * GET /plans?audience=landlord (default agent, for older app builds; "all" = every audience).
 */
const r = Router();
const BILLING = z.enum(['monthly', 'yearly']).default('monthly');
const AUD = z.enum(AUDIENCES as [Audience, ...Audience[]]);

const withFeatures = (p: Plan) => ({
  ...p, monthlyKobo: priceFor(p, 'monthly'), yearlyKobo: priceFor(p, 'yearly'), features: planFeatures(p),
  isFree: Number(p.price_kobo) === 0 && !p.contact_sales, contactSales: !!p.contact_sales,
});

async function activePlan(id: string) {
  const { data } = await db.from('subscription_plans').select('*').eq('id', id).eq('active', true).maybeSingle();
  if (!data) throw notFound('Plan not found');
  return data as Plan;
}
/** The audience a request is about: explicit, or the user's own role plan. */
const audienceOf = (q: unknown, role: string): Audience => {
  const a = z.object({ audience: AUD.optional() }).parse(q ?? {}).audience;
  const own = audienceFor(role);
  if (a) return a;
  if (!own) throw forbidden('There are no plans for this account type');
  return own;
};

/** Public: plans with prices for both billing cycles and what each includes. */
r.get('/plans', async (req, res) => {
  const { audience } = z.object({ audience: z.union([AUD, z.literal('all')]).default('agent') }).parse(req.query);
  let q = db.from('subscription_plans').select('*').eq('active', true).order('sort_order').order('price_kobo');
  if (audience !== 'all') q = q.eq('audience', audience);
  const { data } = await q;
  res.json({ plans: (data ?? []).map((p) => withFeatures(p as Plan)), audience });
});

/** The user's plan for an audience (paid or free), what it allows right now, and their usage. */
r.get('/current', authenticate, async (req, res) => {
  const audience = audienceOf(req.query, req.user.role);
  if (!canBuyHeld(req.user as any, audience)) throw forbidden('This plan type is not available for your account');
  const [{ data }, ent] = await Promise.all([
    db.from('subscriptions').select('*, subscription_plans!inner(*)').eq('agent_id', req.user.id).eq('subscription_plans.audience', audience).in('status', ['active', 'expired'])
      .order('expires_at', { ascending: false, nullsFirst: false }).limit(1).maybeSingle(),
    entitlements(req.user, audience),
  ]);
  const active = !!data && data.status === 'active' && new Date(data.expires_at) > new Date();
  res.json({
    audience,
    subscription: data ? { ...data, subscription_plans: data.subscription_plans ? withFeatures(data.subscription_plans as Plan) : null } : null,
    active, entitlements: { ...ent, plan: ent.plan ? withFeatures(ent.plan) : null },
  });
});

const buyBody = z.object({ planId: uuid, billing: BILLING, extraUnits: z.number().int().min(0).max(5000).default(0) });
async function buyable(user: { role: string; roles?: string[] | null }, planId: string, extraUnits: number) {
  const plan = await activePlan(planId);
  if (!canBuyHeld(user, plan.audience)) throw forbidden('This plan is not available for your account type');
  if (plan.contact_sales) throw badRequest('This plan is arranged with our team. Contact RentCreeb to set it up.', 'CONTACT_SALES');
  if (Number(plan.price_kobo) === 0) throw badRequest('The free plan is already yours. Nothing to pay.', 'FREE_PLAN');
  if (extraUnits && !plan.limits?.extraUnitKobo) throw badRequest('This plan has no extra units', 'NO_EXTRA_UNITS');
  return plan;
}

/** Price and dates before paying: new plan, renewal (time is added) or plan change (unused value carried over). */
r.post('/quote', authenticate, async (req, res) => {
  const b = buyBody.parse(req.body);
  const plan = await buyable(req.user as any, b.planId, b.extraUnits);
  const q = await quote(req.user.id, plan, b.billing, b.extraUnits);
  res.json({ quote: { kind: q.kind, amountKobo: q.amountKobo, planKobo: priceFor(plan, b.billing), extraUnitsKobo: extraUnitsPrice(plan, b.extraUnits, b.billing),
    days: q.days, carriedDays: q.carriedDays, startsAt: q.startsAt, expiresAt: q.expiresAt,
    currentPlan: q.current ? { id: q.current.subscription_plans.id, name: q.current.subscription_plans.name, expiresAt: q.current.expires_at } : null }, plan: withFeatures(plan) });
});

/** Pay via Paystack → webhook activates the plan (services/plans.activateSubscription). */
r.post('/checkout', authenticate, requireVerified, async (req, res) => {
  const b = buyBody.extend({ callbackUrl: z.string().max(500).refine(isWebUrl, 'Unsupported callback URL').optional() }).parse(req.body);
  const plan = await buyable(req.user as any, b.planId, b.extraUnits);
  const amount = priceFor(plan, b.billing) + extraUnitsPrice(plan, b.extraUnits, b.billing);
  // Old unpaid checkouts for the same audience are dropped so the history stays clean (a paid one is never pending).
  const { data: stale } = await db.from('subscriptions').select('id, subscription_plans!inner(audience)').eq('agent_id', req.user.id).eq('status', 'pending').eq('subscription_plans.audience', plan.audience);
  if (stale?.length) await db.from('subscriptions').update({ status: 'cancelled' }).in('id', stale.map((s: any) => s.id));
  const sub = unwrap(await db.from('subscriptions').insert({ agent_id: req.user.id, plan_id: plan.id, billing_cycle: b.billing, extra_units: b.extraUnits }).select().single());
  const payment = await createPayment(req.user, 'subscription', amount, { subscription_id: sub.id }, { callbackUrl: b.callbackUrl });
  res.status(201).json({ subscription: sub, payment });
});

/** Past and current subscriptions (every audience) with what was paid. */
r.get('/history', authenticate, async (req, res) => {
  const { data } = await db.from('subscriptions').select('id, status, billing_cycle, extra_units, starts_at, expires_at, carried_days, created_at, subscription_plans(name, audience), payments(id, amount_kobo, status, reference, paid_at)')
    .eq('agent_id', req.user.id).in('status', ['active', 'expired']).order('created_at', { ascending: false }).limit(50);
  res.json({ subscriptions: data ?? [] });
});

export default r;
