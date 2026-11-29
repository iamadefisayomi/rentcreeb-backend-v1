import { env } from '../src/config/env.ts';
const login = await fetch(`${env.SUPABASE_URL}/auth/v1/token?grant_type=password`, { method: 'POST', headers: { apikey: env.SUPABASE_ANON_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'tenant@rentcreeb.test', password: 'RentcreebDemo123!' }) });
const jwt = (await login.json() as any).access_token as string;
const ghost = '00000000-0000-4000-8000-00000000dead'; // no such user or plan: nothing can be credited
const calls: [string, any][] = [
  ['wallet_credit', { p_user: ghost, p_amount: 1, p_kind: 'test', p_desc: 'security probe', p_ref: 'probe' }],
  ['wallet_debit', { p_user: ghost, p_amount: 1, p_kind: 'test', p_desc: 'security probe', p_ref: 'probe' }],
  ['rentsave_add', { p_plan: ghost, p_amount: 1 }], ['rentsave_debit', { p_plan: ghost, p_amount: 1 }],
  ['rentsave_record', { p_plan: ghost, p_user: ghost, p_kind: 'deposit', p_amount: 1, p_ref: 'probe', p_note: 'probe' }],
  ['rentsave_withdraw', { p_plan: ghost, p_user: ghost, p_amount: 1, p_ref: 'probe' }],
  ['refresh_rating', { p_user: ghost }], ['admin_delete_user', { p_user: ghost }],
  ['ai_usage_take', { p_user: ghost, p_feature: 'x', p_day: '2026-01-01', p_limit: 3 }], ['chat_inbox', { p_user: ghost }],
];
for (const [fn, body] of calls) for (const [who, auth] of [['anon', env.SUPABASE_ANON_KEY], ['tenant', jwt]] as const) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${fn}`, { method: 'POST', headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const t = await r.text(); const denied = /permission denied/i.test(t);
  console.log(`${fn.padEnd(18)} ${who.padEnd(6)} ${r.status} ${denied ? 'LOCKED (permission denied)' : r.status === 404 ? 'not found: ' + t.slice(0, 70) : 'RAN → ' + t.slice(0, 90)}`);
}
process.exit(0);
