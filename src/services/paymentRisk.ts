import { createHash } from 'crypto';
import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import { raise, recordEvent } from '../lib/monitor';

/**
 * Payment monitoring (migration 066): keeps what Paystack reported about a payment and scores it for fraud.
 *
 * The score never blocks a payment: money already taken is better watched than bounced. A payment that scores
 * REVIEW_AT or more is put in front of staff (admin → Payments → Needs review, an urgent issue, and an alert), and its
 * payer cannot withdraw from their wallet until staff clear it (see wallet withdraw).
 */
export const REVIEW_AT = 50;

/** The parts of Paystack's transaction we keep. Paystack never sends the full card number. */
export interface PaystackTx {
  status: string; amount: number; reference: string; channel: string; currency: string;
  id?: number; gateway_response?: string; paid_at?: string; ip_address?: string | null; fees?: number | null;
  customer?: { email?: string; customer_code?: string } | null;
  authorization?: { authorization_code?: string; bin?: string; last4?: string; exp_month?: string; exp_year?: string; card_type?: string; bank?: string;
    country_code?: string; brand?: string; channel?: string; reusable?: boolean; signature?: string; account_name?: string | null } | null;
}

/** What we store: never the reusable authorization code (it can charge the card again) or Paystack's card signature. */
export function gatewayRecord(tx: PaystackTx) {
  const a = tx.authorization ?? {};
  const cardFp = a.bin && a.last4 ? createHash('sha256').update([a.bin, a.last4, a.exp_month, a.exp_year, a.bank].join('|')).digest('hex').slice(0, 32) : null;
  return {
    paystackId: tx.id ?? null, gatewayResponse: tx.gateway_response ?? null, paidAt: tx.paid_at ?? null, ip: tx.ip_address ?? null,
    customerEmail: tx.customer?.email ?? null, channel: tx.channel ?? a.channel ?? null, currency: tx.currency ?? null,
    cardType: a.card_type?.trim() ?? null, brand: a.brand ?? null, bank: a.bank ?? null, country: a.country_code ?? null,
    bin: a.bin ?? null, last4: a.last4 ?? null, expiry: a.exp_month && a.exp_year ? `${a.exp_month}/${a.exp_year}` : null, accountName: a.account_name ?? null, cardFp,
  };
}

export interface RiskInput {
  amountKobo: number; gateway: ReturnType<typeof gatewayRecord>; userEmail?: string | null; accountAgeHours: number;
  failedLast24h: number; cardsLast7d: number; accountsOnCard7d: number; paymentsLastHour: number;
}

/** Pure scoring, so it can be tested. Each flag says in plain words why the payment looks unusual. */
export function scoreRisk(x: RiskInput): { score: number; flags: string[] } {
  const flags: [string, number][] = [];
  const naira = x.amountKobo / 100;
  if (x.gateway.country && x.gateway.country !== 'NG') flags.push([`card_issued_abroad:${x.gateway.country}`, 30]);
  if (naira >= 20_000_000) flags.push(['very_high_value', 40]); else if (naira >= 5_000_000) flags.push(['high_value', 20]);
  if (x.accountAgeHours < 24 && naira >= 500_000) flags.push(['new_account_high_value', 30]);
  else if (x.accountAgeHours < 1 && naira >= 50_000) flags.push(['brand_new_account', 15]);
  if (x.failedLast24h >= 5) flags.push([`failed_attempts_24h:${x.failedLast24h}`, 25]);
  if (x.cardsLast7d >= 3) flags.push([`cards_used_7d:${x.cardsLast7d}`, 30]);
  if (x.accountsOnCard7d >= 2) flags.push([`card_on_other_accounts:${x.accountsOnCard7d}`, x.accountsOnCard7d >= 3 ? 50 : 30]);
  if (x.paymentsLastHour >= 6) flags.push([`payments_last_hour:${x.paymentsLastHour}`, 20]);
  if (x.gateway.customerEmail && x.userEmail && x.gateway.customerEmail.toLowerCase() !== x.userEmail.toLowerCase()) flags.push(['paystack_email_differs', 15]);
  return { score: Math.min(100, flags.reduce((s, [, n]) => s + n, 0)), flags: flags.map(([f]) => f) };
}

const since = (ms: number) => new Date(Date.now() - ms).toISOString();

/**
 * After a successful payment: store the gateway details, score it, and raise it with staff when it needs review.
 * Never throws and never delays settlement (runs after it). Before migration 066 the update simply fails and is logged.
 */
export async function recordPaymentRisk(payment: { id: string; user_id: string; reference: string; purpose: string; amount_kobo: number | string }, tx: PaystackTx) {
  try {
    const gateway = gatewayRecord(tx);
    const [{ data: user }, failed, recent, mine, onCard] = await Promise.all([
      db.from('profiles').select('email, created_at, first_name, last_name').eq('id', payment.user_id).maybeSingle(),
      db.from('payments').select('id', { count: 'exact', head: true }).eq('user_id', payment.user_id).eq('status', 'failed').gte('created_at', since(864e5)),
      db.from('payments').select('id', { count: 'exact', head: true }).eq('user_id', payment.user_id).gte('created_at', since(36e5)),
      db.from('payments').select('gateway').eq('user_id', payment.user_id).eq('status', 'success').gte('created_at', since(7 * 864e5)).not('gateway', 'is', null).limit(200),
      gateway.cardFp ? db.from('payments').select('user_id').eq('gateway->>cardFp', gateway.cardFp).neq('user_id', payment.user_id).gte('created_at', since(7 * 864e5)).limit(50) : Promise.resolve({ data: [] as any[] }),
    ]);
    const cards = new Set((mine.data ?? []).map((p: any) => p.gateway?.cardFp).filter(Boolean)); if (gateway.cardFp) cards.add(gateway.cardFp);
    const { score, flags } = scoreRisk({
      amountKobo: Number(payment.amount_kobo), gateway, userEmail: user?.email,
      accountAgeHours: user?.created_at ? (Date.now() - Date.parse(user.created_at)) / 36e5 : 9999,
      failedLast24h: failed.count ?? 0, cardsLast7d: cards.size, accountsOnCard7d: new Set((onCard.data ?? []).map((p: any) => p.user_id)).size,
      paymentsLastHour: recent.count ?? 0,
    });
    const { error } = await db.from('payments').update({ gateway, fees_kobo: tx.fees ?? null, risk_score: score, risk_flags: flags }).eq('id', payment.id);
    if (error) { logger.warn({ err: error.message, reference: payment.reference }, 'payment monitoring not stored (run migration 066)'); return { score, flags }; }
    if (score >= REVIEW_AT) {
      recordEvent('payment_risk', { reference: payment.reference });
      const who = [user?.first_name, user?.last_name].filter(Boolean).join(' ') || 'A user';
      const amount = `₦${(Number(payment.amount_kobo) / 100).toLocaleString('en-NG')}`;
      void raise('payment_risk', 'critical', `Payment needs review: ${amount} (${payment.purpose}), risk ${score}`, { reference: payment.reference, flags });
      const { data: open } = await db.from('support_tickets').select('id').eq('category', 'payment_risk').contains('meta', { reference: payment.reference }).limit(1);
      if (!open?.length) await db.from('support_tickets').insert({
        user_id: payment.user_id, kind: 'bug', category: 'payment_risk', severity: 'high', priority: 'high', awaiting: 'staff',
        subject: `Payment to review: ${amount} from ${who}`,
        message: `Payment ${payment.reference} (${payment.purpose}, ${amount}) scored ${score}/100 for fraud risk: ${flags.join(', ')}. Withdrawals from this person's wallet are paused until it is cleared in Admin → Payments → Needs review.`,
        meta: { reference: payment.reference, paymentId: payment.id, score, flags },
      });
    }
    return { score, flags };
  } catch (err) { logger.error({ err, reference: payment.reference }, 'payment risk scoring failed'); return null; }
}

/** Open (unreviewed) risky payments, or ones staff marked as fraud, stop the payer's withdrawals. False before 066. */
export async function withdrawalsOnRiskHold(userId: string) {
  const { data, error } = await db.from('payments').select('id, review_outcome, reviewed_at').eq('user_id', userId).gte('risk_score', REVIEW_AT)
    .gte('created_at', since(90 * 864e5)).limit(20);
  if (error) return false;
  return (data ?? []).some((p: any) => !p.reviewed_at || p.review_outcome === 'fraud');
}

/** Webhook log: every call Paystack (or anyone) makes to the webhook, with the result. Sensitive card fields removed. */
export async function logPaymentEvent(e: { event: string; reference?: string | null; signatureOk: boolean; ip?: string | null; payload?: any; outcome?: string; error?: string }) {
  try {
    let payload = e.payload;
    if (payload?.data?.authorization) {
      const { authorization_code: _a, signature: _s, ...safe } = payload.data.authorization;
      payload = { ...payload, data: { ...payload.data, authorization: safe } };
    }
    if (!e.signatureOk) payload = null; // a forged call: keep that it happened, not what it said
    await db.from('payment_events').insert({ event: String(e.event ?? 'unknown').slice(0, 80), reference: e.reference ? String(e.reference).slice(0, 100) : null,
      signature_ok: e.signatureOk, ip: e.ip ?? null, payload, outcome: e.outcome ?? null, error: e.error?.slice(0, 500) ?? null });
  } catch { /* before 066, or the DB is down: the logger already has it */ }
}
