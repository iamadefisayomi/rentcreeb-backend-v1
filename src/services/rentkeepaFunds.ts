import { randomUUID } from 'crypto';
import { db } from '../lib/supabase';

/**
 * Return a cancelled RentKeepa goal's whole balance to the tenant's RentCreeb wallet in one database transaction
 * (rentkeepa_cancel_return). On failure the goal stays "cancellation pending" with the error kept, so it can be retried
 * by the tenant or by an admin. Never changes a balance any other way.
 */
export async function returnRentKeepaFunds(planId: string, userId: string) {
  const ref = `rk-cancel:${planId}:${randomUUID()}`;
  const { data, error } = await db.rpc('rentkeepa_cancel_return', { p_plan: planId, p_user: userId, p_ref: ref });
  if (error) {
    await db.from('rentsave_plans').update({ funds_return_status: 'failed', funds_return_error: error.message.slice(0, 300), updated_at: new Date().toISOString() }).eq('id', planId);
    return { ok: false as const };
  }
  // Nothing was left to move (e.g. already withdrawn): the return is done, not stuck at "pending".
  if (!Number(data ?? 0)) await db.from('rentsave_plans').update({ funds_return_status: 'successful', updated_at: new Date().toISOString() }).eq('id', planId).eq('funds_return_status', 'pending').eq('saved_kobo', 0);
  return { ok: true as const, amount: Number(data ?? 0) };
}
