import { randomBytes } from 'node:crypto';
import { db } from '../lib/supabase';
import { badRequest, notFound } from '../lib/errors';
import { logger } from '../lib/logger';
import { notify } from './notify';

/**
 * Referral credits (migration 050, master plan §19): credit-first, capped, verified.
 * - Everyone gets a code. A new account can enter one within 14 days of signing up (once, never their own).
 * - When the referred person makes their first real payment (not a wallet top-up or ID check) and is identity-verified,
 *   the referrer earns REWARD_CREDITS boost credits (usable on listings), up to MONTHLY_CAP rewarded referrals a month.
 */
export const REWARD_CREDITS = 2;
export const MONTHLY_CAP = 20;
const CLAIM_DAYS = 14;
const QUALIFYING = new Set(['inspection', 'subscription', 'rent', 'rentsave', 'job_escrow', 'bill', 'utility', 'shortlet', 'promotion']);

export async function codeFor(userId: string): Promise<string> {
  const { data: p } = await db.from('profiles').select('referral_code, first_name').eq('id', userId).maybeSingle();
  if (p?.referral_code) return p.referral_code;
  for (let i = 0; i < 5; i++) {
    const code = `${String(p?.first_name ?? 'RC').replace(/[^a-z]/gi, '').slice(0, 5).toUpperCase() || 'RC'}${randomBytes(3).toString('hex').toUpperCase().slice(0, 4)}`;
    const { error } = await db.from('profiles').update({ referral_code: code }).eq('id', userId).is('referral_code', null);
    if (!error) return (await db.from('profiles').select('referral_code').eq('id', userId).single()).data?.referral_code ?? code;
  }
  throw badRequest('Could not create your code. Please try again.');
}

export async function claim(user: { id: string; created_at?: string }, code: string) {
  if (user.created_at && Date.now() - Date.parse(user.created_at) > CLAIM_DAYS * 864e5) throw badRequest(`Referral codes can be added within ${CLAIM_DAYS} days of signing up`, 'TOO_LATE');
  const { data: ref } = await db.from('profiles').select('id, first_name').ilike('referral_code', code.trim()).maybeSingle();
  if (!ref) throw notFound('That code doesn’t exist');
  if (ref.id === user.id) throw badRequest('You can’t use your own code', 'SELF_REFERRAL');
  const { error } = await db.from('referrals').insert({ referrer_id: ref.id, referee_id: user.id });
  if (error?.code === '23505') throw badRequest('You have already used a referral code', 'ALREADY_REFERRED');
  if (error) throw badRequest('Could not add the code');
  return { referrerName: ref.first_name ?? 'your friend' };
}

/** Called after every successful payment: rewards the referrer on the referee's first qualifying payment. Best effort. */
export async function onPaymentForReferral(userId: string, purpose: string) {
  try {
    if (!QUALIFYING.has(purpose)) return;
    const { data: r } = await db.from('referrals').select('id, referrer_id').eq('referee_id', userId).eq('status', 'pending').maybeSingle();
    if (!r) return;
    const { data: me } = await db.from('profiles').select('nin_verified').eq('id', userId).maybeSingle();
    if (!me?.nin_verified) return; // rewarded later, on a payment after they verify
    const since = new Date(Date.now() - 30 * 864e5).toISOString();
    const { count } = await db.from('referrals').select('id', { count: 'exact', head: true }).eq('referrer_id', r.referrer_id).eq('status', 'rewarded').gte('qualified_at', since);
    const capped = (count ?? 0) >= MONTHLY_CAP;
    const { data: claimed } = await db.from('referrals').update({ status: capped ? 'capped' : 'rewarded', reward_credits: capped ? 0 : REWARD_CREDITS, qualified_at: new Date().toISOString() })
      .eq('id', r.id).eq('status', 'pending').select('id').maybeSingle();
    if (!claimed || capped) return;
    await db.from('promo_credit_ledger').insert({ user_id: r.referrer_id, delta: REWARD_CREDITS, reason: 'Referral reward', ref: `referral:${r.id}` });
    void notify(r.referrer_id, 'announcement', 'You earned referral credits 🎉', `Someone you referred made their first payment. ${REWARD_CREDITS} boost credits were added to your account.`);
  } catch (err) { logger.warn({ err }, 'referral reward skipped'); }
}
