import { randomUUID } from 'node:crypto';
import type { Router } from 'express';
import { z } from 'zod';
import { db } from '../../lib/supabase';
import { HttpError, badRequest, conflict, notFound } from '../../lib/errors';
import { uuid } from '../../lib/common';
import { logger } from '../../lib/logger';
import { paystack } from '../../lib/paystack';
import { notify } from '../../services/notify';
import { confirmPayment } from '../../services/paymentProcessor';
import { refundEscrow } from '../../services/escrow';
import { audit } from './shared';

/**
 * Staff actions on a single payment: invalidate a pending one, refund a paid one (to the card or the wallet).
 * The console's bulk actions call these once per selected payment, so every rule here also holds in bulk.
 */

/** Payments whose money stays with RentCreeb: they can go back to the card or into the payer's wallet. */
const DIRECT = new Set(['subscription', 'nin_verification', 'promotion']);
/** Payments held in escrow until the inspection or job is done. */
const ESCROWED = new Set(['inspection', 'job_escrow']);
/** Wallet credits from a refund: card money, so it waits 24 h before it can be withdrawn (see wallet.routes.ts). */
export const REFUND_TO_WALLET_KIND = 'payment_refund';

export type RefundTo = 'card' | 'wallet';
export type RefundRoute = { ok: true; via: 'escrow' | 'topup' | 'direct' } | { ok: false; reason: string };

/** How a refund of this payment is carried out, or why it can't be done from the payments page. */
export function refundRoute(purpose: string, to: RefundTo, escrowStatus: string | null): RefundRoute {
  if (ESCROWED.has(purpose) || escrowStatus) {
    if (escrowStatus === 'held') return { ok: true, via: 'escrow' };
    if (escrowStatus === 'released')
      return { ok: false, reason: 'This money was already paid out to the host or artisan, so it cannot be refunded from here.' };
    if (escrowStatus === 'refunded') return { ok: false, reason: 'This payment was already refunded.' };
    return { ok: false, reason: 'No escrow was found for this payment. Check the booking or job first.' };
  }
  if (purpose === 'wallet_topup') {
    if (to === 'wallet') return { ok: false, reason: 'A wallet top-up can only go back to the card or bank it came from.' };
    return { ok: true, via: 'topup' };
  }
  if (DIRECT.has(purpose)) return { ok: true, via: 'direct' };
  return {
    ok: false,
    reason: `${purpose.replace(/_/g, ' ')} payments are passed on to someone else (a landlord, host, provider or plan). Refund it from its own page, so the money is taken back from the right place.`,
  };
}

const naira = (k: number) => `₦${(k / 100).toLocaleString('en-NG')}`;
const ref = (kind: string, id: string) => `${kind}:${id}:${randomUUID().slice(0, 8)}`;

export function mountPaymentActions(r: Router) {
  /**
   * Gives up on a pending payment (abandoned checkout, test payment, duplicate). Paystack is asked first: if the money
   * did arrive, the payment is completed instead. If it arrives later, the usual late-payment rule credits the wallet.
   */
  r.post('/payments/:id/invalidate', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { reason } = z.object({ reason: z.string().trim().min(3).max(300) }).parse(req.body);
    const { data: p } = await db.from('payments').select('id, reference, status').eq('id', id).maybeSingle();
    if (!p) throw notFound('Payment not found');
    if (p.status !== 'pending') throw badRequest(`Only pending payments can be invalidated (this one is ${p.status}).`, 'BAD_STATE');

    let paystackStatus = 'not found';
    try {
      const tx = await paystack.verify(p.reference);
      paystackStatus = tx.status;
      if (tx.status === 'success') {
        const done = await confirmPayment(p.reference, tx);
        await audit(req, 'payment.recheck', 'payment', id, { before: 'pending', after: done.status, via: 'invalidate' });
        throw conflict('Paystack says this was paid, so it has been completed instead of invalidated.', 'ALREADY_PAID');
      }
    } catch (err) {
      // Paystack has no transaction for a checkout that was never opened. Anything else (Paystack down) stops here.
      const unknownRef = err instanceof HttpError && err.status === 502 && /not found/i.test(err.message);
      if (!unknownRef) throw err;
    }

    const { data: claimed } = await db.from('payments').update({ status: 'failed' }).eq('id', id).eq('status', 'pending').select('id').maybeSingle();
    if (!claimed) throw conflict('This payment changed while you were looking at it. Refresh and try again.');
    await audit(req, 'payment.invalidate', 'payment', id, { reason, paystackStatus });
    res.json({ status: 'failed', paystackStatus });
  });

  /**
   * Refunds a successful payment, in full or in part, to the card (through Paystack) or to the payer's wallet.
   * A payment is refunded once: it is marked refunded before any money moves, so two staff can't both refund it.
   */
  r.post('/payments/:id/refund', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const b = z
      .object({
        reason: z.string().trim().min(3).max(300),
        to: z.enum(['card', 'wallet']).default('card'),
        amountKobo: z.number().int().positive().optional(),
        cancelPurchase: z.boolean().default(false),
      })
      .parse(req.body);
    const { data: p } = await db
      .from('payments')
      .select('id, user_id, purpose, reference, amount_kobo, status, subscription_id, booking_id')
      .eq('id', id)
      .maybeSingle();
    if (!p) throw notFound('Payment not found');
    if (p.status === 'refunded') throw conflict('This payment was already refunded.', 'ALREADY_REFUNDED');
    if (p.status !== 'success') throw badRequest(`Only successful payments can be refunded (this one is ${p.status}).`, 'BAD_STATE');
    if (b.to === 'wallet' && !p.user_id) throw badRequest("The payer's account was deleted: refund to the card instead.", 'NO_WALLET');

    const { data: escrow } = await db.from('escrows').select('id, status, amount_kobo').eq('payment_id', id).order('created_at').limit(1).maybeSingle();
    const route = refundRoute(p.purpose, b.to, escrow?.status ?? null);
    if (!route.ok) throw badRequest(route.reason, 'REFUND_NOT_HERE');
    const cap = route.via === 'escrow' ? Number(escrow!.amount_kobo) : Number(p.amount_kobo);
    const amount = b.amountKobo ?? cap;
    if (amount > cap) throw badRequest(`At most ${naira(cap)} can be refunded.`, 'TOO_MUCH');
    const walletCredit = (desc: string) =>
      db.rpc('wallet_credit', { p_user: p.user_id, p_amount: amount, p_kind: REFUND_TO_WALLET_KIND, p_desc: desc, p_ref: ref('admin-refund', id) });

    if (route.via === 'escrow') {
      if (b.to === 'card') {
        let done;
        try {
          done = await refundEscrow(escrow!.id, amount);
        } catch (err) {
          logger.error({ err, id }, 'admin payment refund (escrow) failed');
          throw badRequest('Paystack refused the refund. Nothing was changed; check the Paystack dashboard.', 'REFUND_FAILED');
        }
        if (!done) throw conflict('This escrow is no longer held.');
      } else {
        const { data: claimed } = await db.from('escrows').update({ status: 'refunded', released_at: new Date().toISOString() }).eq('id', escrow!.id).eq('status', 'held').select('id').maybeSingle();
        if (!claimed) throw conflict('This escrow is no longer held.');
        const { error } = await walletCredit(`Refund: ${b.reason}`);
        if (error) {
          await db.from('escrows').update({ status: 'held', released_at: null }).eq('id', escrow!.id).eq('status', 'refunded');
          throw badRequest(`The wallet could not be credited (${error.message}). Nothing was changed.`, 'REFUND_FAILED');
        }
        await db.from('payments').update({ status: 'refunded' }).eq('id', id).eq('status', 'success');
      }
      if (p.booking_id)
        await db.from('bookings').update({ status: 'refunded', refund_kobo: amount, cancelled_reason: b.reason }).eq('id', p.booking_id).in('status', ['paid', 'confirmed']);
    } else {
      const { data: claimed } = await db.from('payments').update({ status: 'refunded' }).eq('id', id).eq('status', 'success').select('id').maybeSingle();
      if (!claimed) throw conflict('This payment changed while you were looking at it. Refresh and try again.');
      let debitRef: string | null = null;
      try {
        if (route.via === 'topup') {
          // The top-up is taken back out of the wallet first: a refund to the card must not leave the money there too.
          debitRef = ref('admin-refund-debit', id);
          const { error } = await db.rpc('wallet_debit', { p_user: p.user_id, p_amount: amount, p_kind: 'refund_debit', p_desc: 'Top-up refunded to your card', p_ref: debitRef });
          if (error) {
            debitRef = null;
            throw badRequest(
              /INSUFFICIENT/.test(error.message) ? `The wallet no longer holds ${naira(amount)}, so the top-up can't be refunded in full.` : error.message,
              'INSUFFICIENT_FUNDS',
            );
          }
        }
        if (b.to === 'card') await paystack.refund(p.reference, amount);
        else {
          const { error } = await walletCredit(`Refund: ${b.reason}`);
          if (error) throw badRequest(`The wallet could not be credited (${error.message}).`, 'REFUND_FAILED');
        }
      } catch (err) {
        await db.from('payments').update({ status: 'success' }).eq('id', id).eq('status', 'refunded');
        if (debitRef)
          await db.rpc('wallet_credit', { p_user: p.user_id, p_amount: amount, p_kind: 'refund_reversal', p_desc: 'Refund cancelled: top-up returned', p_ref: ref('admin-refund-undo', id) });
        logger.error({ err, id }, 'admin payment refund failed');
        if (err instanceof HttpError && err.status < 500) throw err;
        throw badRequest('Paystack refused the refund. Nothing was changed; check the Paystack dashboard.', 'REFUND_FAILED');
      }
    }

    let cancelled = false;
    if (b.cancelPurchase && p.purpose === 'subscription' && p.subscription_id) {
      const { data: s } = await db.from('subscriptions').update({ status: 'cancelled' }).eq('id', p.subscription_id).in('status', ['active', 'pending']).select('id').maybeSingle();
      cancelled = !!s;
    }
    if (p.user_id)
      await notify(
        p.user_id,
        'refund',
        'Refund on its way',
        b.to === 'card'
          ? `${naira(amount)} is being refunded to your card or bank (usually 3 to 10 working days). ${b.reason}`
          : `${naira(amount)} was added to your RentCreeb wallet. ${b.reason}`,
      );
    await audit(req, 'payment.refund', 'payment', id, { to: b.to, amountKobo: amount, reason: b.reason, via: route.via, cancelledPurchase: cancelled });
    res.json({ refundedKobo: amount, to: b.to, cancelledPurchase: cancelled });
  });
}
