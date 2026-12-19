import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import { notify } from './notify';
import { refundEscrow } from './escrow';
import { commissionFeePct } from './agentOS';

/**
 * Commission collection and settlement (migration 052; user decision: RentCreeb collects and splits).
 *   payer pays (purpose 'commission') → escrow kind 'commission' held, agreement 'funded', entries 'approved'
 *   deal completed and confirmed      → each split credited to its beneficiary's wallet (ref commission:<agreement>:<split>,
 *                                        so a retry never pays twice), escrow released, entries 'paid'
 *   cancelled / dispute lost          → escrow refunded to the payer, entries 'reversed'
 * RentCreeb's fee (agent deal commission, Admin → Fees & commissions; default 0) comes off each share pro rata.
 */
export async function onCommissionPaid(p: { id: string; user_id: string; amount_kobo: number; commission_agreement_id?: string | null }) {
  if (!p.commission_agreement_id) { logger.error({ payment: p.id }, 'COMMISSION PAYMENT WITHOUT AGREEMENT'); return; }
  const { data: ag } = await db.from('commission_agreements').select('*, property_transactions(id, agent_id, property_id)').eq('id', p.commission_agreement_id).maybeSingle();
  if (!ag) return;
  if (ag.escrow_id) return; // already funded (duplicate webhook)
  const fee = Math.round((Number(p.amount_kobo) * (await commissionFeePct())) / 100);
  const { data: e } = await db.from('escrows').insert({ kind: 'commission', payment_id: p.id, payer_id: p.user_id, payee_id: (ag as any).property_transactions.agent_id,
    amount_kobo: p.amount_kobo, fee_kobo: fee, commission_agreement_id: ag.id }).select('id').single();
  await db.from('commission_agreements').update({ status: 'funded', escrow_id: e?.id ?? null }).eq('id', ag.id).is('escrow_id', null);
  await db.from('commission_entries').update({ status: 'approved', settled_via: 'rentcreeb', updated_at: new Date().toISOString() }).eq('agreement_id', ag.id).in('status', ['estimated', 'pending_approval']);
  const { data: splits } = await db.from('commission_splits').select('beneficiary_id').eq('agreement_id', ag.id);
  for (const s of splits ?? []) void notify(s.beneficiary_id, 'payment_success', 'Commission paid into RentCreeb', 'It is held safely and paid to your wallet when the deal is completed.', { transactionId: ag.transaction_id });
}

/** Pay every beneficiary their share. Idempotent per split. */
export async function releaseCommission(agreementId: string) {
  const { data: ag } = await db.from('commission_agreements').select('*').eq('id', agreementId).maybeSingle();
  if (!ag || ag.status !== 'funded' || !ag.escrow_id) return { released: false };
  const { data: e } = await db.from('escrows').select('*').eq('id', ag.escrow_id).maybeSingle();
  if (!e || e.status !== 'held') return { released: false };
  const { data: splits } = await db.from('commission_splits').select('*').eq('agreement_id', ag.id);
  const feePct = Number(e.fee_kobo) / Math.max(1, Number(e.amount_kobo));
  let paidAll = true;
  for (const s of splits ?? []) {
    const net = Number(s.amount_kobo) - Math.round(Number(s.amount_kobo) * feePct);
    if (net <= 0) continue;
    const { error } = await db.rpc('wallet_credit', { p_user: s.beneficiary_id, p_amount: net, p_kind: 'escrow_release', p_desc: 'Commission paid', p_ref: `commission:${ag.id}:${s.id}` });
    // A duplicate reference means this share was already paid on an earlier attempt.
    if (error && !/duplicate|unique/i.test(error.message)) { paidAll = false; logger.error({ err: error.message, agreementId, split: s.id }, 'COMMISSION CREDIT FAILED'); continue; }
    await db.from('commission_entries').update({ status: 'paid', settled_via: 'rentcreeb', paid_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('split_id', s.id).neq('status', 'paid');
    void notify(s.beneficiary_id, 'payment_released', 'Commission paid 🎉', `₦${(net / 100).toLocaleString('en-NG')} was added to your wallet.`, { transactionId: ag.transaction_id });
  }
  if (!paidAll) return { released: false, partial: true };
  await db.from('escrows').update({ status: 'released', released_at: new Date().toISOString() }).eq('id', e.id).eq('status', 'held');
  await db.from('commission_agreements').update({ status: 'settled' }).eq('id', ag.id);
  return { released: true };
}

/** Refund the held commission to whoever paid it and reverse every entry. */
export async function refundCommission(agreementId: string, reason: string, refundKobo?: number) {
  const { data: ag } = await db.from('commission_agreements').select('*').eq('id', agreementId).maybeSingle();
  if (!ag) return null;
  let refunded = 0;
  if (ag.escrow_id) { const r = await refundEscrow(ag.escrow_id, refundKobo); refunded = r?.refunded ?? 0; }
  await db.from('commission_entries').update({ status: 'reversed', note: reason, updated_at: new Date().toISOString() }).eq('agreement_id', ag.id).neq('status', 'paid');
  await db.from('commission_agreements').update({ status: 'cancelled' }).eq('id', ag.id);
  return { refunded };
}
