import { Router } from 'express';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { db, unwrap } from '../lib/supabase';
import { badRequest, notFound } from '../lib/errors';
import { kobo, uuid } from '../lib/common';
import { authenticate, requireRole, requireVerified } from '../middleware/auth';
import { moneyLimit } from '../middleware/moneyLimit';
import { createPayment } from '../services/payments';
import { settleRent } from '../services/rent';
import { notify } from '../services/notify';
import { planFor, rentKeepaInsights } from '../services/rentkeepa';

/**
 * RentKeepa (internal prefix `rentsave` kept on purpose): rent goals, savings plans, readiness, deposits,
 * withdrawals to the wallet and applying savings to rent. Mounted at /rentsave (and /rentkeepa).
 */
const r = Router();
r.use(authenticate, requireRole('tenant'), moneyLimit);

const FREQ = z.enum(['daily', 'weekly', 'monthly', 'custom', 'flexible']);
const RENT_FREQ = z.enum(['annual', 'biannual', 'quarterly', 'monthly', 'other']);
const futureDate = z.string().date().refine((d) => new Date(d).getTime() > Date.now() - 86_400_000, 'Pick a date that has not passed');

/** Successful deposit dates per plan (for the consistency part of readiness). */
async function depositDates(planIds: string[]) {
  if (!planIds.length) return new Map<string, string[]>();
  const { data } = await db.from('payments').select('rentsave_plan_id, paid_at, created_at').in('rentsave_plan_id', planIds).eq('status', 'success');
  const m = new Map<string, string[]>();
  for (const p of data ?? []) m.set(p.rentsave_plan_id, [...(m.get(p.rentsave_plan_id) ?? []), p.paid_at ?? p.created_at]);
  return m;
}

const withInsights = (p: any, dates: string[] = []) => {
  const insights = rentKeepaInsights(p, dates);
  return { ...p, progressPercent: insights.progressPercent, insights };
};

async function ownPlan(id: string, userId: string) {
  const { data } = await db.from('rentsave_plans').select('*').eq('id', id).eq('tenant_id', userId).maybeSingle();
  if (!data) throw notFound('Plan not found');
  return data;
}

/** Live numbers for the goal form (§5.1): target, remaining, time left and recommended contribution. Nothing is saved. */
r.post('/preview', async (req, res) => {
  const b = z.object({
    rentKobo: kobo, extrasKobo: z.number().int().min(0).default(0), alreadySavedKobo: z.number().int().min(0).default(0),
    dueDate: z.string().date().optional(), frequency: FREQ, intervalDays: z.number().int().min(2).max(90).optional(),
  }).parse(req.body);
  res.json({ plan: planFor(b) });
});

/** Create a rent goal (§5.1). Contribution defaults to the recommended amount. */
r.post('/', requireVerified, async (req, res) => {
  const b = z.object({
    name: z.string().trim().min(1).max(60).default('Rent Savings'),
    rentKobo: kobo.optional(), targetKobo: kobo.optional(), // targetKobo: older app versions
    rentFrequency: RENT_FREQ.default('annual'),
    dueDate: futureDate.optional(), targetDate: z.string().date().optional(),
    alreadySavedKobo: z.number().int().min(0).default(0),
    extrasKobo: z.number().int().min(0).default(0), extrasNote: z.string().trim().max(200).optional(),
    frequency: FREQ, intervalDays: z.number().int().min(2).max(90).optional(),
    contributionKobo: kobo.optional(), tenancyId: uuid.optional(),
  }).parse(req.body);
  const rent = b.rentKobo ?? b.targetKobo;
  if (!rent) throw badRequest('Enter your rent amount');
  if (b.frequency === 'custom' && !b.intervalDays) throw badRequest('Choose how many days between savings');
  const dueDate = b.dueDate ?? b.targetDate ?? null;
  const target = rent + b.extrasKobo;
  if (b.alreadySavedKobo >= target) throw badRequest('You have already saved your full target');
  const preview = planFor({ rentKobo: rent, extrasKobo: b.extrasKobo, alreadySavedKobo: b.alreadySavedKobo, dueDate, frequency: b.frequency, intervalDays: b.intervalDays });
  const contribution = b.contributionKobo ?? Math.max(100_00, preview.recommendedKobo || 0);
  if (contribution > target) throw badRequest('Contribution cannot exceed target');
  const plan = unwrap(await db.from('rentsave_plans').insert({
    tenant_id: req.user.id, name: b.name, rent_kobo: rent, rent_frequency: b.rentFrequency, target_kobo: target,
    external_saved_kobo: b.alreadySavedKobo, extras_kobo: b.extrasKobo, extras_note: b.extrasNote ?? null,
    contribution_kobo: contribution, frequency: b.frequency, interval_days: b.frequency === 'custom' ? b.intervalDays : null,
    target_date: dueDate, tenancy_id: b.tenancyId,
  }).select().single());
  res.status(201).json({ plan: withInsights(plan) });
});

r.get('/', async (req, res) => {
  const plans = (await db.from('rentsave_plans').select('*').eq('tenant_id', req.user.id).order('created_at', { ascending: false })).data ?? [];
  const dates = await depositDates(plans.map((p) => p.id));
  res.json({ plans: plans.map((p) => withInsights(p, dates.get(p.id))) });
});

r.get('/:id', async (req, res) => {
  const plan = await ownPlan(String(req.params.id), req.user.id);
  const dates = await depositDates([plan.id]);
  res.json({ plan: withInsights(plan, dates.get(plan.id)) });
});

/** Edit the goal or plan: pause/resume, amounts, dates, frequency, reminders. */
r.patch('/:id', async (req, res) => {
  const b = z.object({
    status: z.enum(['active', 'paused']).optional(), name: z.string().trim().min(1).max(60).optional(),
    contributionKobo: kobo.optional(), frequency: FREQ.optional(), intervalDays: z.number().int().min(2).max(90).nullable().optional(),
    rentKobo: kobo.optional(), rentFrequency: RENT_FREQ.optional(), extrasKobo: z.number().int().min(0).optional(), extrasNote: z.string().trim().max(200).nullable().optional(),
    dueDate: futureDate.nullable().optional(), alreadySavedKobo: z.number().int().min(0).optional(), remindersEnabled: z.boolean().optional(),
  }).parse(req.body);
  const cur = await ownPlan(String(req.params.id), req.user.id);
  if (ENDED.includes(cur.status)) throw badRequest('This goal was cancelled. Create a new goal to start saving again.', 'GOAL_CANCELLED');
  const rent = b.rentKobo ?? Number(cur.rent_kobo ?? cur.target_kobo);
  const extras = b.extrasKobo ?? Number(cur.extras_kobo ?? 0);
  const freq = b.frequency ?? cur.frequency;
  if (freq === 'custom' && !(b.intervalDays ?? cur.interval_days)) throw badRequest('Choose how many days between savings');
  const patch: Record<string, unknown> = {
    status: b.status, name: b.name, contribution_kobo: b.contributionKobo, frequency: b.frequency,
    interval_days: freq === 'custom' ? b.intervalDays ?? cur.interval_days : null,
    rent_kobo: rent, rent_frequency: b.rentFrequency, extras_kobo: extras, extras_note: b.extrasNote,
    target_kobo: rent + extras, target_date: b.dueDate, external_saved_kobo: b.alreadySavedKobo,
    reminders_enabled: b.remindersEnabled, updated_at: new Date().toISOString(),
  };
  // A plan that reaches / leaves its target after an edit changes status accordingly (paused stays paused).
  const saved = Number(cur.saved_kobo) + Number(b.alreadySavedKobo ?? cur.external_saved_kobo ?? 0);
  if (cur.status !== 'paused' && !b.status) patch.status = saved >= rent + extras ? 'completed' : 'active';
  const { data } = await db.from('rentsave_plans').update(patch).eq('id', cur.id).eq('tenant_id', req.user.id).select().maybeSingle();
  if (!data) throw notFound('Plan not found');
  const dates = await depositDates([data.id]);
  res.json({ plan: withInsights(data, dates.get(data.id)) });
});

/** Add money via Paystack (default amount = plan contribution). The website passes its own return page. */
r.post('/:id/contribute', requireVerified, async (req, res) => {
  const { amountKobo, callbackUrl } = z.object({ amountKobo: kobo.optional(), callbackUrl: z.string().url().optional() }).parse(req.body ?? {});
  const plan = await ownPlan(String(req.params.id), req.user.id);
  if (ENDED.includes(plan.status)) throw badRequest('This goal was cancelled. Create a new goal to start saving again.', 'GOAL_CANCELLED');
  if (plan.status === 'paused') throw badRequest('Resume this plan to add money');
  const amount = amountKobo ?? Number(plan.contribution_kobo);
  if (amount < 100_00) throw badRequest('The smallest deposit is ₦100');
  res.status(201).json({ payment: await createPayment(req.user, 'rentsave', amount, { rentsave_plan_id: plan.id }, { callbackUrl }) });
});

/** Move savings to the RentCreeb wallet (§5.4 withdrawal flow); from there it can go to a bank account. */
r.post('/:id/withdraw', requireVerified, async (req, res) => {
  const { amountKobo } = z.object({ amountKobo: kobo }).parse(req.body);
  const plan = await ownPlan(String(req.params.id), req.user.id);
  if (plan.status === 'cancellation_pending') throw badRequest('Your savings are being returned to your wallet. Please wait a moment.', 'RETURN_IN_PROGRESS');
  if (Number(plan.saved_kobo) < amountKobo) throw badRequest('That is more than your RentKeepa balance', 'INSUFFICIENT_SAVINGS');
  const ref = `rk-wd:${plan.id}:${randomUUID()}`;
  const { error } = await db.rpc('rentsave_withdraw', { p_plan: plan.id, p_user: req.user.id, p_amount: amountKobo, p_ref: ref });
  if (error) throw badRequest(/INSUFFICIENT/.test(error.message) ? 'That is more than your RentKeepa balance' : 'Could not complete the withdrawal. Please try again.', 'WITHDRAW_FAILED');
  const naira = `₦${Math.round(amountKobo / 100).toLocaleString('en-NG')}`;
  await notify(req.user.id, 'rentsave', 'Withdrawal complete', `${naira} moved from RentKeepa to your RentCreeb wallet.`, { planId: plan.id });
  const fresh = await ownPlan(plan.id, req.user.id);
  res.json({ plan: withInsights(fresh), withdrawnKobo: amountKobo, reference: ref });
});

/**
 * Pay the currently due rent from saved funds (Figma "Pay Rent with RentKeepa" 4505:4675).
 * Default: the whole instalment (savings must cover it). With `amountKobo`: a partial payment — the instalment is split
 * and the remainder stays due.
 */
r.post('/:id/apply-to-rent', requireVerified, async (req, res) => {
  const { tenancyId, amountKobo } = z.object({ tenancyId: uuid, amountKobo: kobo.optional() }).parse(req.body);
  const plan = await ownPlan(String(req.params.id), req.user.id);
  if (plan.status === 'cancellation_pending') throw badRequest('Your savings are being returned to your wallet. Please wait a moment.', 'RETURN_IN_PROGRESS');
  const { data: t } = await db.from('tenancies').select('id').eq('id', tenancyId).eq('tenant_id', req.user.id).eq('status', 'active').maybeSingle();
  if (!t) throw notFound('Active tenancy not found');
  const { data: due } = await db.from('rent_payments').select('*').eq('tenancy_id', t.id).in('status', ['due', 'overdue']).order('due_date').limit(1).maybeSingle();
  if (!due) throw badRequest('No rent currently due', 'NOTHING_DUE');
  const dueKobo = Number(due.amount_kobo);
  const amount = amountKobo ?? dueKobo;
  if (amount <= 0) throw badRequest('Enter an amount to apply', 'BAD_AMOUNT');
  if (amount > dueKobo) throw badRequest('That is more than the rent currently due', 'BAD_AMOUNT');
  if (Number(plan.saved_kobo) < amount) throw badRequest('Your savings do not cover that amount', 'INSUFFICIENT_SAVINGS');
  const { error } = await db.rpc('rentsave_debit', { p_plan: plan.id, p_amount: amount });
  if (error) throw badRequest('Your savings do not cover that amount', 'INSUFFICIENT_SAVINGS');
  if (!(await settleRent(due.id, null, { amountKobo: amount }))) {
    await db.rpc('rentsave_add', { p_plan: plan.id, p_amount: amount }); // already paid elsewhere: put the money back
    throw badRequest('This rent was already paid', 'ALREADY_PAID');
  }
  await db.rpc('rentsave_record', { p_plan: plan.id, p_user: req.user.id, p_kind: 'apply_to_rent', p_amount: amount, p_ref: `rk-rent:${due.id}:${amount}`, p_note: 'Applied to rent' });
  res.json({ status: 'paid', paidKobo: amount, remainingKobo: dueKobo - amount });
});

/**
 * Savings history (§5.4): deposits (every status), withdrawals and rent payments from savings, newest first.
 * `deposits` is kept for older app versions.
 */
r.get('/:id/history', async (req, res) => {
  const plan = await ownPlan(String(req.params.id), req.user.id);
  const [{ data: pays }, { data: entries }] = await Promise.all([
    db.from('payments').select('id, amount_kobo, status, reference, paid_at, created_at, channel').eq('rentsave_plan_id', plan.id).order('created_at', { ascending: false }).limit(100),
    db.from('rentsave_entries').select('id, kind, amount_kobo, status, reference, note, created_at').eq('plan_id', plan.id).order('created_at', { ascending: false }).limit(100),
  ]);
  // A checkout left pending for over a day was abandoned: show it as cancelled.
  const STATUS: Record<string, string> = { success: 'successful', pending: 'pending', processing: 'pending', failed: 'failed', abandoned: 'cancelled', reversed: 'reversed', refunded: 'reversed' };
  const items = [
    ...(pays ?? []).map((p) => ({ id: p.id, kind: 'deposit' as const, amountKobo: Number(p.amount_kobo), status: p.status === 'pending' && Date.now() - +new Date(p.created_at) > 86_400_000 ? 'cancelled' : STATUS[p.status] ?? p.status, reference: p.reference, channel: p.channel, date: p.paid_at ?? p.created_at })),
    ...(entries ?? []).map((e) => ({ id: e.id, kind: e.kind as 'withdrawal' | 'apply_to_rent' | 'cancel_return' | 'clear_return', amountKobo: Number(e.amount_kobo), status: STATUS[e.status] ?? e.status, reference: e.reference, channel: null, date: e.created_at, note: e.note })),
  ].sort((a, b) => +new Date(b.date) - +new Date(a.date));
  res.json({ items, deposits: (pays ?? []).filter((p) => p.status === 'success') });
});

// ───────── Cancel a goal (migration 044) ─────────
/** Goals that have ended by cancellation: no deposits, edits or reminders. */
const ENDED = ['cancellation_pending', 'cancelled'];
const naira = (k: number) => `₦${Math.round(k / 100).toLocaleString('en-NG')}`;

/** Move a cancelled goal's savings to the wallet (one transaction, never twice). Records a failure for retry. */
async function returnFunds(planId: string, userId: string) {
  const ref = `rk-cancel:${planId}:${randomUUID()}`;
  const { data, error } = await db.rpc('rentkeepa_cancel_return', { p_plan: planId, p_user: userId, p_ref: ref });
  if (error) {
    await db.from('rentsave_plans').update({ funds_return_status: 'failed', funds_return_error: error.message.slice(0, 300), updated_at: new Date().toISOString() }).eq('id', planId);
    return { ok: false as const };
  }
  return { ok: true as const, amount: Number(data ?? 0) };
}

/**
 * Cancel a rent goal at any time, with no penalty. Future contributions and reminders stop; the savings are never lost.
 * fundsChoice 'wallet' (default): the saved money is returned to the RentCreeb wallet (credited only when the move
 * succeeds; if it fails the goal stays "cancellation pending" and can be retried). 'keep': the money stays on the
 * cancelled goal and can be withdrawn later. The goal and its history are kept; a new goal can be created right away.
 */
r.post('/:id/cancel', async (req, res) => {
  const b = z.object({ fundsChoice: z.enum(['wallet', 'keep']).default('wallet'), reason: z.string().trim().max(300).optional() }).parse(req.body ?? {});
  const plan = await ownPlan(String(req.params.id), req.user.id);
  if (ENDED.includes(plan.status)) throw badRequest('This goal is already cancelled', 'ALREADY_CANCELLED');
  const saved = Number(plan.saved_kobo);
  const toWallet = b.fundsChoice === 'wallet' && saved > 0;
  // Step 1: end the plan (stops contributions and reminders at once), only if nobody else changed it meanwhile.
  const { data: claimed } = await db.from('rentsave_plans').update({
    status: toWallet ? 'cancellation_pending' : 'cancelled', cancelled_at: new Date().toISOString(), cancel_reason: b.reason ?? null,
    funds_choice: saved > 0 ? b.fundsChoice : null, funds_return_status: toWallet ? 'pending' : 'not_requested', updated_at: new Date().toISOString(),
  }).eq('id', plan.id).eq('tenant_id', req.user.id).eq('status', plan.status).select().maybeSingle();
  if (!claimed) throw badRequest('This goal changed just now. Refresh and try again.', 'CONFLICT');
  // Step 2: return the money (wallet choice).
  let returned = 0; let failed = false;
  if (toWallet) { const r2 = await returnFunds(plan.id, req.user.id); if (r2.ok) returned = r2.amount; else failed = true; }
  const fresh = await ownPlan(plan.id, req.user.id);
  await notify(req.user.id, 'rentsave', 'Rent goal cancelled',
    failed ? `"${plan.name}" is cancelled. We couldn't return your ${naira(saved)} to your wallet yet: open the goal and tap "Try again".`
      : returned ? `"${plan.name}" is cancelled and ${naira(returned)} is back in your RentCreeb wallet.`
      : saved > 0 ? `"${plan.name}" is cancelled. Your ${naira(saved)} stays saved: withdraw it whenever you like.`
      : `"${plan.name}" is cancelled. You can start a new rent goal any time.`, { planId: plan.id });
  res.status(failed ? 202 : 200).json({ plan: withInsights(fresh), returnedKobo: returned, fundsReturnStatus: fresh.funds_return_status });
});

/**
 * Complete goal: mark it achieved (also before the target, e.g. "I'm done saving"). Contributions and reminders stop;
 * the savings stay available for rent (Pay Rent with RentKeepa) or to move to the wallet. Editing the goal reopens it.
 */
r.post('/:id/complete', async (req, res) => {
  const plan = await ownPlan(String(req.params.id), req.user.id);
  if (ENDED.includes(plan.status)) throw badRequest('This goal was cancelled', 'GOAL_CANCELLED');
  if (plan.status === 'completed') throw badRequest('This goal is already complete', 'ALREADY_COMPLETE');
  const { data } = await db.from('rentsave_plans').update({ status: 'completed', completed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', plan.id).eq('tenant_id', req.user.id).eq('status', plan.status).select().maybeSingle();
  if (!data) throw badRequest('This goal changed just now. Refresh and try again.', 'CONFLICT');
  await notify(req.user.id, 'rentsave', 'Rent goal complete 🎉', Number(plan.saved_kobo) > 0
    ? `"${plan.name}" is marked complete. Your ${naira(Number(plan.saved_kobo))} is ready for rent, or move it to your wallet any time.`
    : `"${plan.name}" is marked complete.`, { planId: plan.id });
  res.json({ plan: withInsights(data) });
});

/**
 * Clear progress (start over): the goal's savings go to the RentCreeb wallet (never erased) and its progress resets
 * to 0%. The goal stays with the same target and dates; the history is kept.
 */
r.post('/:id/clear', requireVerified, async (req, res) => {
  const plan = await ownPlan(String(req.params.id), req.user.id);
  if (ENDED.includes(plan.status)) throw badRequest('This goal was cancelled', 'GOAL_CANCELLED');
  const ref = `rk-clear:${plan.id}:${randomUUID()}`;
  const { data, error } = await db.rpc('rentkeepa_clear', { p_plan: plan.id, p_user: req.user.id, p_ref: ref });
  if (error) throw badRequest('Could not clear this goal right now. Your savings are safe. Please try again.', 'CLEAR_FAILED');
  const moved = Number(data ?? 0);
  await notify(req.user.id, 'rentsave', 'Goal progress cleared', moved
    ? `${naira(moved)} from "${plan.name}" is now in your RentCreeb wallet, and the goal starts again from 0%.`
    : `"${plan.name}" starts again from 0%.`, { planId: plan.id });
  const fresh = await ownPlan(plan.id, req.user.id);
  res.json({ plan: withInsights(fresh), returnedKobo: moved });
});

/** Retry returning a cancelled goal's savings to the wallet (after a failed or interrupted return). */
r.post('/:id/cancel/retry', async (req, res) => {
  const plan = await ownPlan(String(req.params.id), req.user.id);
  if (plan.status !== 'cancellation_pending' && !(plan.status === 'cancelled' && plan.funds_choice === 'wallet' && Number(plan.saved_kobo) > 0))
    throw badRequest('There is nothing to return for this goal', 'NOTHING_TO_RETURN');
  await db.from('rentsave_plans').update({ funds_return_status: 'pending', updated_at: new Date().toISOString() }).eq('id', plan.id);
  const r2 = await returnFunds(plan.id, req.user.id);
  const fresh = await ownPlan(plan.id, req.user.id);
  if (r2.ok && r2.amount) await notify(req.user.id, 'rentsave', 'Savings returned', `${naira(r2.amount)} from "${plan.name}" is back in your RentCreeb wallet.`, { planId: plan.id });
  res.status(r2.ok ? 200 : 202).json({ plan: withInsights(fresh), returnedKobo: r2.ok ? r2.amount : 0, fundsReturnStatus: fresh.funds_return_status });
});

export default r;
