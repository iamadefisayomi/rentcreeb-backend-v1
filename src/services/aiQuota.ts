import { db } from '../lib/supabase';
import { logger } from '../lib/logger';

/**
 * Per-user daily limits for AI features, counted in the database (migration 041) so they survive restarts.
 * Days follow Lagos time. Until 041 is applied the count is kept in memory, so the limit still holds
 * (it then resets when the server restarts).
 */
const lagosDay = () => new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10); // UTC+1, no DST
const memory = new Map<string, number>();
const MISSING = (e: any) => e && (e.code === 'PGRST202' || e.code === '42883' || e.code === 'PGRST205' || e.code === '42P01');

/** Count one use if the user is under the limit. false = limit reached for today. */
export async function takeAiQuota(userId: string, feature: string, limit: number): Promise<boolean> {
  const day = lagosDay();
  const { data, error } = await db.rpc('ai_usage_take', { p_user: userId, p_feature: feature, p_day: day, p_limit: limit });
  if (!error) return data === true;
  if (!MISSING(error)) logger.warn({ err: error, feature }, 'ai quota: database check failed, using memory');
  const key = `${userId}:${feature}:${day}`;
  if (memory.size > 20_000) for (const k of memory.keys()) if (!k.endsWith(day)) memory.delete(k);
  const used = memory.get(key) ?? 0;
  if (used >= limit) return false;
  memory.set(key, used + 1);
  return true;
}

/** Return a use when the AI call didn't produce anything (the user shouldn't pay for our failure). */
export async function giveBackAiQuota(userId: string, feature: string) {
  const day = lagosDay();
  const key = `${userId}:${feature}:${day}`;
  // A use counted in memory (database unavailable at the time) is given back in memory.
  const used = memory.get(key);
  if (used) { memory.set(key, used - 1); return; }
  await db.rpc('ai_usage_give_back', { p_user: userId, p_feature: feature, p_day: day });
}
