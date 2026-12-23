import { db } from '../../lib/supabase';
import type { Condition, ConditionGroup } from './schema';

/** What conditions are checked against. Counts are looked up only when a condition needs them. */
export const PROFILE_COLS = 'id, email, phone, first_name, last_name, role, nin_verified, phone_verified, created_at, last_active_at, privacy_prefs, notification_prefs, expo_push_token, is_suspended, deleted_at';
export type Person = {
  id: string; email: string | null; phone: string | null; first_name: string | null; last_name: string | null; role: string;
  nin_verified: boolean; phone_verified: boolean; created_at: string; last_active_at?: string | null; privacy_prefs: any; notification_prefs: any;
  expo_push_token: string | null; is_suspended: boolean; deleted_at: string | null;
};
export type RunCtx = { event?: Record<string, unknown>; eventName?: string; startedAt?: string };

const days = (iso: string | null | undefined) => (iso ? (Date.now() - Date.parse(iso)) / 864e5 : Infinity);
const exists = async (q: PromiseLike<{ count: number | null }>) => ((await q).count ?? 0) > 0;

export async function loadPerson(userId: string): Promise<Person | null> {
  const { data, error } = await db.from('profiles').select(PROFILE_COLS).eq('id', userId).maybeSingle();
  if (error && /last_active_at/.test(error.message)) {
    const r = await db.from('profiles').select(PROFILE_COLS.replace(', last_active_at', '')).eq('id', userId).maybeSingle();
    return (r.data as any) ?? null;
  }
  return (data as any) ?? null;
}

/** Deleted, suspended and staff accounts never get flow messages. */
export const reachable = (p: Person | null): p is Person => !!p && !p.deleted_at && !p.is_suspended && !['admin', 'admin_manager'].includes(p.role);

function detail(ctx: RunCtx, key: string) {
  return key.split('.').reduce<any>((o, k) => (o == null ? undefined : o[k]), ctx.event ?? {});
}

export async function check(c: Condition, p: Person, ctx: RunCtx): Promise<boolean> {
  const v = c.value;
  switch (c.field) {
    case 'role': return c.op === 'in' ? (v as string[]).includes(p.role) : !(v as string[]).includes(p.role);
    case 'nin_verified': return !!p.nin_verified === v;
    case 'phone_verified': return !!p.phone_verified === v;
    case 'has_email': return !!p.email === v;
    case 'marketing_consent': return (p.privacy_prefs?.marketing === true) === v;
    case 'push_enabled': return !!p.expo_push_token === v;
    case 'signed_up_days': return c.op === 'gte' ? days(p.created_at) >= (v as number) : days(p.created_at) <= (v as number);
    case 'inactive_days': {
      const d = days(p.last_active_at ?? p.created_at);
      return c.op === 'gte' ? d >= (v as number) : d <= (v as number);
    }
    case 'has_listing': return (await exists(db.from('properties').select('id', { count: 'exact', head: true }).eq('owner_id', p.id).in('status', ['pending', 'approved', 'rented']))) === v;
    case 'has_active_tenancy': return (await exists(db.from('tenancies').select('id', { count: 'exact', head: true }).or(`tenant_id.eq.${p.id},landlord_id.eq.${p.id}`).eq('status', 'active'))) === v;
    case 'has_subscription': return (await exists(db.from('subscriptions').select('id', { count: 'exact', head: true }).eq('agent_id', p.id).eq('status', 'active'))) === v;
    case 'had_event': {
      // Alerts are recorded as notifications; user.* lifecycle events are checked from the profile.
      const key = c.key ?? '';
      if (key === 'user.signed_up') return c.op === 'never' ? false : true;
      const type = key.replace(/^alert\./, '');
      let q = db.from('notifications').select('id', { count: 'exact', head: true }).eq('user_id', p.id).eq('type', type);
      if (c.op === 'since_start' && ctx.startedAt) q = q.gte('created_at', ctx.startedAt);
      if (c.op === 'within_days') q = q.gte('created_at', new Date(Date.now() - (v as number) * 864e5).toISOString());
      const had = await exists(q);
      return c.op === 'never' ? !had : had;
    }
    case 'event_field': {
      const d = detail(ctx, c.key ?? '');
      if (c.op === 'exists') return d !== undefined && d !== null && d !== '';
      const s = String(d ?? '').toLowerCase(), t = String(v ?? '').toLowerCase();
      if (c.op === 'eq') return s === t;
      if (c.op === 'neq') return s !== t;
      if (c.op === 'contains') return s.includes(t);
      const n = Number(d), m = Number(v);
      return Number.isFinite(n) && Number.isFinite(m) && (c.op === 'gte' ? n >= m : n <= m);
    }
  }
  return false;
}

export async function matches(g: ConditionGroup | null | undefined, p: Person, ctx: RunCtx = {}) {
  if (!g || !g.conditions.length) return true;
  if (g.match === 'any') {
    for (const c of g.conditions) if (await check(c, p, ctx)) return true;
    return false;
  }
  for (const c of g.conditions) if (!(await check(c, p, ctx))) return false;
  return true;
}

/**
 * Everyone who matches the audience now (segment, date and manual triggers). Simple profile conditions are pushed
 * into the query; the rest are checked person by person. Returns at most `limit` people.
 */
export async function audienceNow(g: ConditionGroup, limit: number) {
  const out: Person[] = [];
  let scanned = 0;
  const all = g.match !== 'any';
  for (let from = 0; out.length < limit && from < 200_000; from += 1000) {
    let q = db.from('profiles').select(PROFILE_COLS).is('deleted_at', null).eq('is_suspended', false).not('role', 'in', '(admin,admin_manager)').order('created_at').range(from, from + 999);
    if (all) for (const c of g.conditions) {
      if (c.field === 'role') q = c.op === 'in' ? q.in('role', c.value as string[]) : q.not('role', 'in', `(${(c.value as string[]).join(',')})`);
      if (c.field === 'nin_verified' || c.field === 'phone_verified') q = q.eq(c.field, c.value as boolean);
      if (c.field === 'has_email') q = c.value ? q.not('email', 'is', null) : q.is('email', null);
      if (c.field === 'signed_up_days') {
        const at = new Date(Date.now() - (c.value as number) * 864e5).toISOString();
        q = c.op === 'gte' ? q.lte('created_at', at) : q.gte('created_at', at);
      }
    }
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    for (const p of (data ?? []) as unknown as Person[]) {
      scanned++;
      if (await matches(g, p)) out.push(p);
      if (out.length >= limit) break;
    }
    if ((data ?? []).length < 1000) break;
  }
  return { people: out, scanned };
}
