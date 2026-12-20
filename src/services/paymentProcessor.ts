import { recordEvent } from '../lib/monitor';
import { onDevInstallmentPaid, onDevReservationPaid } from './devOS';
import { db } from '../lib/supabase';
import { paystack } from '../lib/paystack';
import { logger } from '../lib/logger';
import { addDays, pct } from '../lib/common';
import { env } from '../config/env';
import { issueOtp } from '../lib/otp';
import { sendSms } from '../lib/sms';
import { notify } from './notify';
import { settleRent } from './rent';
import { logForJob } from './maintenance';
import { ensureConversation } from './conversations';
import { settleBillPayment } from '../routes/bills.routes';
import { tellParties } from './jobOrders';
import { rentKeepaDeposited } from './rentkeepaNotify';
import { activateSubscription } from './plans';
import { onUtilityPayment } from './utilities';
import { onShortletPaid } from './shortlets';
import { jobFee } from './jobFees';
import { issueInvoice } from './artisanDocs';
import { onCommissionPaid } from './agentCommission';
import { onPromotionPaid } from './promotions';
import { onPaymentForReferral } from './referrals';
import { onCoTenancyPaid } from './coTenancy';
import { recordPaymentRisk } from './paymentRisk';
import { feeOn, getFees } from './fees';

type VerifiedTx = Awaited<ReturnType<typeof paystack.verify>>;
/** Purposes whose late payment can still be used as intended (a prepaid credit, consumed later). */
const LATE_OK = new Set(['nin_verification']);

/** A late success on a row we had marked failed: credit the payer's wallet once (idempotent by reference) and tell them. */
async function creditLatePayment(existing: any, tx: VerifiedTx) {
  if (tx.amount !== Number(existing.amount_kobo) || (tx.currency && tx.currency !== 'NGN')) {
    logger.error({ reference: existing.reference, paid: tx.amount, expected: existing.amount_kobo }, 'LATE PAYMENT MISMATCH: not credited, needs staff review');
    recordEvent('payment_mismatch', { reference: existing.reference, late: true });
    await raiseSettlementIssue(existing, new Error('Late payment amount or currency does not match'));
    return { status: 'failed' as string, payment: existing };
  }
  const { data: credited, error } = await db.rpc('wallet_credit', { p_user: existing.user_id, p_amount: Number(existing.amount_kobo), p_kind: 'late_payment',
    p_desc: 'Payment that arrived after its checkout had closed', p_ref: `late-pay:${existing.reference}` });
  if (error) {
    logger.error({ err: error.message, reference: existing.reference }, 'LATE PAYMENT: wallet credit failed');
    await raiseSettlementIssue(existing, error);
  } else if (credited) {
    logger.warn({ reference: existing.reference, purpose: existing.purpose }, 'late payment credited to wallet');
    recordEvent('payment_late_credited');
    await notify(existing.user_id, 'payment_success', 'Payment added to your wallet',
      'A payment reached us after its checkout had closed, so we added it to your RentCreeb wallet. You can use it or withdraw it.', { reference: existing.reference });
  }
  return { status: 'credited_to_wallet' as string, payment: existing };
}

/** Puts a failed settlement in front of staff (admin → All issues, marked urgent). Never throws. */
async function raiseSettlementIssue(payment: any, err: unknown) {
  try {
    const { data: open } = await db.from('support_tickets').select('id').eq('category', 'payment_settlement').contains('meta', { reference: payment.reference }).limit(1);
    if (open?.length) return;
    await db.from('support_tickets').insert({
      user_id: payment.user_id, kind: 'bug', category: 'payment_settlement', severity: 'high', priority: 'high', awaiting: 'staff',
      subject: 'Payment received: we are finishing it for you',
      message: `Payment ${payment.reference} (${payment.purpose}, ₦${(Number(payment.amount_kobo) / 100).toLocaleString('en-NG')}) was received, but setting up what it pays for did not finish. Our team will complete it.`,
      meta: { reference: payment.reference, paymentId: payment.id, purpose: payment.purpose, error: String((err as Error)?.message ?? err).slice(0, 500) },
    });
  } catch (e) { logger.error({ err: e, reference: payment.reference }, 'could not raise settlement issue'); }
}

/**
 * Safety net for lost webhooks: asks Paystack about payments still pending after 10 minutes (up to 3 days old).
 * Only a definite answer changes anything: success settles, failed/reversed fails. "abandoned" or "ongoing" is left
 * alone, because a bank transfer can still arrive.
 */
export async function requeryPendingPayments() {
  const now = Date.now();
  const { data, error } = await db.from('payments').select('reference').eq('status', 'pending')
    .lt('created_at', new Date(now - 10 * 60_000).toISOString()).gt('created_at', new Date(now - 3 * 864e5).toISOString())
    .order('created_at', { ascending: true }).limit(25);
  if (error) return logger.warn({ err: error.message }, 'pending-payment requery: list failed');
  for (const { reference } of data ?? []) {
    try {
      const tx = await paystack.verify(reference);
      if (['success', 'failed', 'reversed'].includes(tx.status)) {
        const r = await confirmPayment(reference, tx);
        if (tx.status === 'success') { logger.warn({ reference, status: r.status }, 'pending payment settled by requery (webhook missed)'); recordEvent('payment_requery_settled'); }
      }
    } catch (err) { logger.warn({ err, reference }, 'pending-payment requery failed for one payment'); }
  }
}

/**
 * Single entry point for confirming a Paystack payment (webhook AND client-side verify).
 * Idempotent: the pending->success transition happens exactly once.
 */
export async function confirmPayment(reference: string, verified?: VerifiedTx) {
  const tx = verified ?? await paystack.verify(reference);
  const { data: existing } = await db.from('payments').select('*').eq('reference', reference).maybeSingle();
  if (!existing) return { status: 'unknown' as const };
  // Paid after we had given up on it (e.g. a bank transfer that landed after the checkout was closed and marked failed):
  // the money arrived but the thing it was for may be gone or already paid another way, so don't settle it. Credit it.
  // A verification credit has nothing that can go stale, so a late success simply becomes the usable credit it was meant to be.
  if (existing.status === 'failed' && tx.status === 'success' && LATE_OK.has(existing.purpose) && tx.amount === Number(existing.amount_kobo) && (!tx.currency || tx.currency === 'NGN')) {
    const { data: revived } = await db.from('payments').update({ status: 'success', paid_at: new Date().toISOString(), channel: tx.channel })
      .eq('id', existing.id).eq('status', 'failed').select().maybeSingle();
    if (revived) { logger.warn({ reference, purpose: existing.purpose }, 'late payment revived as a credit'); return { status: 'success' as string, payment: revived }; }
  }
  if (existing.status === 'failed' && tx.status === 'success') return creditLatePayment(existing, tx);
  if (existing.status !== 'pending') return { status: existing.status as string, payment: existing };

  if (tx.status !== 'success') {
    // Paystack calls a checkout that is still open (not paid YET) "abandoned", so only give up on one after an hour;
    // asking early (the app checks while its checkout is open) must never fail a payment the person is about to make.
    const stale = Date.now() - new Date(existing.created_at).getTime() > 60 * 60_000;
    if (['failed', 'reversed'].includes(tx.status) || (tx.status === 'abandoned' && stale))
      await db.from('payments').update({ status: 'failed' }).eq('id', existing.id).eq('status', 'pending');
    return { status: tx.status, payment: existing };
  }
  // Never trust the amount, currency or reference blindly: the payment row is the source of truth.
  if (tx.amount !== Number(existing.amount_kobo) || (tx.currency && tx.currency !== 'NGN') || (tx.reference && tx.reference !== reference)) {
    logger.error({ reference, paid: tx.amount, currency: tx.currency, txRef: tx.reference, expected: existing.amount_kobo }, 'PAYMENT MISMATCH');
    recordEvent('payment_mismatch', { reference });
    await db.from('payments').update({ status: 'failed' }).eq('id', existing.id).eq('status', 'pending');
    void recordPaymentRisk(existing, tx);
    await raiseSettlementIssue(existing, new Error(`Paid ${tx.amount} ${tx.currency ?? ''} but expected ${existing.amount_kobo} NGN: not settled`));
    return { status: 'failed', payment: existing };
  }

  const { data: payment } = await db.from('payments')
    .update({ status: 'success', paid_at: new Date().toISOString(), channel: tx.channel })
    .eq('id', existing.id).eq('status', 'pending').select().maybeSingle();
  if (!payment) return { status: 'success', payment: existing }; // another worker won the race

  const handlers: Record<string, (p: any) => Promise<void>> = {
    inspection: onInspection, subscription: onSubscription, rent: onRent, rentsave: onRentSave, job_escrow: onJobEscrow, commission: onCommissionPaid, dev_reservation: onDevReservationPaid, dev_installment: onDevInstallmentPaid, job_topup: onJobTopup, bill: settleBillPayment, utility: onUtilityPayment, wallet_topup: onWalletTopup,
    // Nothing to settle: the paid row itself is the credit that POST /verification/nin claims (see used_at, migration 035).
    nin_verification: async () => {},
    shortlet: onShortletPaid,
    promotion: onPromotionPaid,
    cotenancy: onCoTenancyPaid, // co-tenancy contribution (migration 058): credited to the named payee
  };
  try {
    const handler = handlers[payment.purpose];
    if (!handler) throw new Error(`No settlement handler for purpose "${payment.purpose}"`);
    await handler(payment);
  } catch (err) {
    // The money is in, but what it pays for wasn't set up. Handlers aren't safe to re-run blindly, so raise it with staff.
    logger.error({ err, reference, purpose: payment.purpose }, 'SETTLEMENT FAILED: payment succeeded but its post-payment step did not');
    recordEvent('payment_settlement_failed', { reference, purpose: payment.purpose });
    await raiseSettlementIssue(payment, err);
  }
  void onPaymentForReferral(payment.user_id, payment.purpose); // referral credits (migration 050)
  void recordPaymentRisk(payment, tx); // card/bank/IP details + fraud score for admin (migration 066)
  return { status: 'success', payment };
}

async function onInspection(p: any) {
  const { data: b } = await db.from('bookings').select('*, properties(title), tenant:profiles!bookings_tenant_id_fkey(phone), host:profiles!bookings_host_id_fkey(phone)')
    .eq('id', p.booking_id).single();
  if (!b) return;
  await db.from('bookings').update({ status: 'paid' }).eq('id', b.id);
  await db.from('escrows').insert({
    kind: 'inspection', payment_id: p.id, booking_id: b.id, payer_id: b.tenant_id, payee_id: b.host_id,
    amount_kobo: b.amount_kobo, fee_kobo: b.fee_kobo,
  });
  // OTP goes to BOTH tenant and host; tenant enters it in-app to confirm the booking.
  const code = await issueOtp({ purpose: 'booking_confirm', bookingId: b.id });
  const msg = `RentCreeb: your booking code is ${code}. Never share it outside the app.`;
  if (b.tenant?.phone) await sendSms(b.tenant.phone, msg);
  if (b.host?.phone) await sendSms(b.host.phone, `RentCreeb: booking code for ${b.properties?.title} is ${code}.`);
  await notify(b.tenant_id, 'payment_success', 'Payment received', 'Enter the OTP sent to your phone to confirm your inspection.', { bookingId: b.id });
  await notify(b.host_id, 'booking_request', 'New inspection booking', `${b.properties?.title}`, { bookingId: b.id });
}

async function onSubscription(p: any) {
  // Renewals add time on top; plan changes carry the unused value over (services/plans).
  const a = await activateSubscription(p.subscription_id);
  if (!a) return;
  const until = new Date(a.expiresAt).toLocaleDateString('en-NG', { day: 'numeric', month: 'long', year: 'numeric' });
  const body = a.kind === 'renewal' ? `Your ${a.plan.name} plan is renewed until ${until}.`
    : a.carriedDays > 0 ? `Your ${a.plan.name} plan is active until ${until}, including ${a.carriedDays} days carried over from your previous plan.`
    : `Your ${a.plan.name} plan is active until ${until}. You can now list properties.`;
  await notify(p.user_id, 'subscription_active', 'Plan activated', body);
}

/** Money added to the wallet by card / transfer. The wallet reference makes it credit exactly once. */
async function onWalletTopup(p: any) {
  await db.from('wallets').upsert({ user_id: p.user_id }, { onConflict: 'user_id', ignoreDuplicates: true });
  const { data: credited } = await db.rpc('wallet_credit', { p_user: p.user_id, p_amount: Number(p.amount_kobo), p_kind: 'topup', p_desc: 'Wallet top-up', p_ref: `topup:${p.id}` });
  if (credited) await notify(p.user_id, 'payment_success', 'Wallet funded 💰', `₦${(Number(p.amount_kobo) / 100).toLocaleString('en-NG')} was added to your RentCreeb wallet.`, { wallet: true });
}

async function onRent(p: any) {
  await settleRent(p.rent_payment_id, p.id);
}

async function onRentSave(p: any) {
  await db.rpc('rentsave_add', { p_plan: p.rentsave_plan_id, p_amount: p.amount_kobo });
  // Paid after the goal was cancelled (the card payment was still processing): the money follows the tenant's choice.
  const { data: plan } = await db.from('rentsave_plans').select('status, funds_choice').eq('id', p.rentsave_plan_id).maybeSingle();
  if (plan?.status === 'cancelled' || plan?.status === 'cancellation_pending') {
    if (plan.status === 'cancelled' && plan.funds_choice === 'wallet')
      await db.rpc('rentkeepa_cancel_return', { p_plan: p.rentsave_plan_id, p_user: p.user_id, p_ref: `rk-cancel-late:${p.id}` });
    return; // no "deposit received" milestone messages for a cancelled goal
  }
  await rentKeepaDeposited(p.user_id, p.rentsave_plan_id, Number(p.amount_kobo));
}

async function onJobEscrow(p: any) {
  const { data: q } = await db.from('job_quotes').select('*, jobs(*)').eq('id', p.quote_id).single();
  if (!q) return;
  const job = (q as any).jobs;
  await db.from('escrows').insert({
    kind: 'job', payment_id: p.id, job_id: job.id, payer_id: p.user_id, payee_id: q.artisan_id,
    amount_kobo: q.amount_kobo, fee_kobo: await jobFee(job.id, Number(q.amount_kobo), q), // 8% of labour (materials excluded)
  });
  await db.from('job_quotes').update({ status: 'accepted' }).eq('id', q.id);
  // Invoice + receipt (migration 051): paid in full into the protected payment.
  void issueInvoice({ jobId: job.id, artisanId: q.artisan_id, customerId: p.user_id, lines: q.breakdown ?? [], totalKobo: Number(q.amount_kobo), commissionKobo: await jobFee(job.id, Number(q.amount_kobo), q), paidKobo: Number(q.amount_kobo) });
  if (q.technician_id) await db.from('jobs').update({ assigned_technician_id: q.technician_id }).eq('id', job.id).then(() => null, () => null);
  await db.from('job_quotes').update({ status: 'declined' }).eq('job_id', job.id).neq('id', q.id).eq('status', 'pending');
  await db.from('jobs').update({ status: 'assigned', artisan_id: q.artisan_id, accepted_quote_id: q.id }).eq('id', job.id);
  if (job.maintenance_request_id) await db.from('maintenance_requests').update({ status: 'in_progress' }).eq('id', job.maintenance_request_id);
  await logForJob(job, null, 'assigned', 'Artisan assigned — payment protected');
  await ensureConversation('job', job.id, job.landlord_id, q.artisan_id);
  // A repair the tenant asked for: they approve the work, so they get their own chat with the artisan.
  if (job.tenant_id) await ensureConversation('job', job.id, job.tenant_id, q.artisan_id);
  await notify(q.artisan_id, 'quote_accepted', 'Your quote was accepted! 🎉', `${job.title} — the payment is protected by RentCreeb and released when the work is confirmed.`, { jobId: job.id });
  // Tenant and landlord both follow every job order.
  const { data: a } = await db.from('profiles').select('first_name, last_name').eq('id', q.artisan_id).maybeSingle();
  const who = [a?.first_name, a?.last_name].filter(Boolean).join(' ') || 'An artisan';
  await tellParties(job, null, 'maintenance_update', 'Artisan assigned', `${job.title}: ${who} was hired and ₦${(Number(q.amount_kobo) / 100).toLocaleString('en-NG')} is held by RentCreeb until the work is confirmed.`, { jobId: job.id });
}

/** The payer paid the extra amount for an approved higher final price: grow the escrow. */
async function onJobTopup(p: any) {
  // Compare-and-set so two top-ups confirmed at the same moment can't overwrite each other.
  let e: any = null;
  for (let i = 0; i < 5; i++) {
    const { data: cur } = await db.from('escrows').select('*').eq('job_id', p.job_id).eq('kind', 'job').eq('status', 'held').maybeSingle();
    if (!cur) { logger.error({ payment: p.id }, 'TOP-UP PAID BUT NO HELD ESCROW - needs manual refund'); return; }
    const newAmount = Number(cur.amount_kobo) + Number(p.amount_kobo);
    const { data: ok } = await db.from('escrows').update({ amount_kobo: newAmount, fee_kobo: await jobFee(p.job_id, newAmount) }).eq('id', cur.id).eq('amount_kobo', cur.amount_kobo).select('id').maybeSingle();
    if (ok) { e = cur; break; }
  }
  if (!e) { logger.error({ payment: p.id }, 'TOP-UP ESCROW UPDATE KEPT CONFLICTING'); return; }
  if (p.variation_id) {
    // Approved variation (extra work) paid: it joins the protected payment and gets its own invoice.
    const { data: v } = await db.from('job_variations').update({ status: 'paid' }).eq('id', p.variation_id).select('*').maybeSingle();
    const lines = [...((v?.materials ?? []) as any[]).map((m: any) => ({ item: m.item, amountKobo: Number(m.qty ?? 1) * Number(m.costKobo ?? 0), kind: 'materials' })), ...(v?.labour_kobo ? [{ item: 'Extra labour', amountKobo: Number(v.labour_kobo), kind: 'labour' }] : [])];
    void issueInvoice({ jobId: p.job_id, artisanId: e.payee_id, customerId: p.user_id, lines, totalKobo: Number(p.amount_kobo), commissionKobo: await (async () => { const f = (await getFees()).artisanJob; return f.mode === 'pct' ? feeOn(f, Number(v?.labour_kobo ?? p.amount_kobo)) : 0; /* a flat job fee is charged once, on the job */ })(), paidKobo: Number(p.amount_kobo), note: `Variation: ${v?.description ?? ''}` });
    await notify(e.payee_id, 'revision_approved', 'Variation approved and paid', 'The extra work was approved and paid. It is released when the work is confirmed.', { jobId: p.job_id });
    return;
  }
  await db.from('jobs').update({ revision_status: 'approved' }).eq('id', p.job_id);
  await notify(e.payee_id, 'revision_approved', 'Revised amount approved', 'Your updated final cost was approved and paid. It is released when the work is confirmed.', { jobId: p.job_id });
  const { data: job } = await db.from('jobs').select('id, title, landlord_id, tenant_id').eq('id', p.job_id).maybeSingle();
  if (job) await tellParties(job, p.user_id, 'maintenance_update', 'Higher final price approved', `${job.title}: the difference was paid and is held until the work is confirmed.`, { jobId: job.id });
}
