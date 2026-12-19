import { randomUUID } from 'crypto';
import { db, unwrap } from '../lib/supabase';
import { paystack } from '../lib/paystack';
import { HttpError } from '../lib/errors';
import { assertFeatureOn } from './controls';
import { isWebUrl } from '../lib/webAuth';
import { logger } from '../lib/logger';

export type Purpose = 'commission' | 'inspection' | 'subscription' | 'rent' | 'rentsave' | 'job_escrow' | 'job_topup' | 'bill' | 'utility' | 'wallet_topup' | 'nin_verification' | 'shortlet' | 'promotion' | 'dev_reservation' | 'dev_installment' | 'cotenancy';
type Refs = Partial<Record<'commission_agreement_id' | 'variation_id' | 'promotion_id' | 'booking_id' | 'subscription_id' | 'job_id' | 'quote_id' | 'tenancy_id' | 'rent_payment_id' | 'rentsave_plan_id' | 'bill_item_id' | 'utility_order_id' | 'shortlet_booking_id' | 'dev_reservation_id' | 'dev_installment_id' | 'cotenancy_obligation_id', string>>;

/** Creates a pending payment row and a Paystack transaction. Returns what the RN client needs. */
/** `callbackUrl`: where Paystack sends the payer afterwards (the website passes its own page; the app uses the default). */
export async function createPayment(user: Profile, purpose: Purpose, amountKobo: number, refs: Refs = {}, opts: { callbackUrl?: string } = {}) {
  await assertFeatureOn('payments'); // admin kill switch (Control centre)
  if (!user.email) throw new HttpError(400, 'Account has no email', 'NO_EMAIL');
  const reference = `RC_${purpose.toUpperCase()}_${randomUUID().replace(/-/g, '').slice(0, 18)}`;
  const payment = unwrap(
    await db.from('payments').insert({ user_id: user.id, purpose, reference, amount_kobo: amountKobo, ...refs }).select().single(),
  );
  // Paystack sends the payer here afterwards: only ever our own website, never an address a client made up (phishing).
  const callbackUrl = opts.callbackUrl && isWebUrl(opts.callbackUrl) ? opts.callbackUrl : undefined;
  if (opts.callbackUrl && !callbackUrl) logger.warn({ purpose, userId: user.id }, 'payment callback URL rejected (not our website)');
  const init = await paystack.initialize({ email: user.email, amountKobo, reference, metadata: { purpose, payment_id: payment.id, user_id: user.id }, callbackUrl });
  await db.from('payments').update({ access_code: init.access_code }).eq('id', payment.id);
  return { paymentId: payment.id as string, reference, authorizationUrl: init.authorization_url, accessCode: init.access_code, amountKobo };
}
