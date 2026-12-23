import { db } from '../lib/supabase';
import { emitAppEvent } from '../lib/events';

/**
 * profiles.last_active_at (migration 074): at most one write per person per hour, from the profile already loaded
 * for the request. Coming back after 14+ days away emits `user.returned` for flows.
 */
const HOUR = 3600_000;
const RETURN_AFTER = 14 * 864e5;
const recent = new Map<string, number>();

export function recordActive(profile: { id: string; last_active_at?: string | null }) {
  if (!('last_active_at' in profile)) return; // before migration 074
  const now = Date.now();
  if ((recent.get(profile.id) ?? 0) > now - HOUR) return;
  const last = profile.last_active_at ? Date.parse(profile.last_active_at) : 0;
  if (last > now - HOUR) { recent.set(profile.id, last); return; }
  recent.set(profile.id, now);
  if (recent.size > 100_000) recent.clear();
  void db.from('profiles').update({ last_active_at: new Date(now).toISOString() }).eq('id', profile.id).then(() => undefined, () => undefined);
  if (last && now - last > RETURN_AFTER) emitAppEvent('user.returned', profile.id, { daysAway: Math.floor((now - last) / 864e5) });
}
