import { Router } from 'express';
import { z } from 'zod';
import { db, unwrap } from '../lib/supabase';
import { uuid } from '../lib/common';
import { notFound } from '../lib/errors';
import { authenticate, requireRole, requireVerified } from '../middleware/auth';
import { createPayment } from '../services/payments';
import { isWebUrl } from '../lib/webAuth';
import { entitlements, planFeatures, priceFor, quote, type Plan } from '../services/plans';

export { yearlyPrice } from '../services/plans';

const r = Router();
const BILLING = z.enum(['monthly', 'yearly']).default('monthly');

const withFeatures = (p: Plan) => ({ ...p, monthlyKobo: priceFor(p, 'monthly'), yearlyKobo: priceFor(p, 'yearly'), features: planFeatures(p) });

async function activePlan(id: string) {
  const { data } = await db.from('subscription_plans').select('*').eq('id', id).eq('active', true).maybeSingle();
  if (!data) throw notFound('Plan not found');
  return data as Plan;
}

/** Public: plans with prices for both billing cycles and the privileges each includes. */
r.get('/plans', async (_req, res) => {
  const { data } = await db.from('subscription_plans').select('*').eq('active', true).order('sort_order').order('price_kobo');
  res.json({ plans: (data ?? []).map((p) => withFeatures(p as Plan)) });
});

/** The agent's plan, what it allows right now, and their usage. */
r.get('/current', authenticate, requireRole('agent'), async (req, res) => {
  const [{ data }, ent] = await Promise.all([
    db.from('subscriptions').select('*, subscription_plans(*)').eq('agent_id', req.user.id).in('status', ['active', 'expired'])
      .order('expires_at', { ascending: false, nullsFirst: false }).limit(1).maybeSingle(),
    entitlements(req.user),
  ]);
  const active = !!data && data.status === 'active' && new Date(data.expires_at) > new Date();
  res.json({
    subscription: data ? { ...data, subscription_plans: data.subscription_plans ? withFeatures(data.subscription_plans as Plan) : null } : null,
    active, entitlements: ent,
  });
});

/** Price and dates before paying: new plan, renewal (time is added) or plan change (unused value carried over). */
r.post('/quote', authenticate, requireRole('agent'), async (req, res) => {
  const { planId, billing } = z.object({ planId: uuid, billing: BILLING }).parse(req.body);
  const plan = await activePlan(planId);
  const q = await quote(req.user.id, plan, billing);
  res.json({ quote: { kind: q.kind, amountKobo: q.amountKobo, days: q.days, carriedDays: q.carriedDays, startsAt: q.startsAt, expiresAt: q.expiresAt,
    currentPlan: q.current ? { id: q.current.subscription_plans.id, name: q.current.subscription_plans.name, expiresAt: q.current.expires_at } : null }, plan: withFeatures(plan) });
});

/** Pay via Paystack → webhook activates the plan (services/plans.activateSubscription). */
r.post('/checkout', authenticate, requireRole('agent'), requireVerified, async (req, res) => {
  const { planId, billing, callbackUrl } = z.object({ planId: uuid, billing: BILLING, callbackUrl: z.string().max(500).refine(isWebUrl, 'Unsupported callback URL').optional() }).parse(req.body);
  const plan = await activePlan(planId);
  const amount = priceFor(plan, billing);
  // Old unpaid checkouts are dropped so the history stays clean (a paid one is never pending).
  await db.from('subscriptions').update({ status: 'cancelled' }).eq('agent_id', req.user.id).eq('status', 'pending');
  const sub = unwrap(await db.from('subscriptions').insert({ agent_id: req.user.id, plan_id: plan.id, billing_cycle: billing }).select().single());
  const payment = await createPayment(req.user, 'subscription', amount, { subscription_id: sub.id }, { callbackUrl });
  res.status(201).json({ subscription: sub, payment });
});

/** Past and current subscriptions with what was paid. */
r.get('/history', authenticate, requireRole('agent'), async (req, res) => {
  const { data } = await db.from('subscriptions').select('id, status, billing_cycle, starts_at, expires_at, carried_days, created_at, subscription_plans(name), payments(id, amount_kobo, status, reference, paid_at)')
    .eq('agent_id', req.user.id).in('status', ['active', 'expired']).order('created_at', { ascending: false }).limit(50);
  res.json({ subscriptions: data ?? [] });
});

export default r;
