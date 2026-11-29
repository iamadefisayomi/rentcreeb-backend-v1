import fs from 'node:fs';
import { env } from '../src/config/env.ts';
const p = 'supabase/migrations/'; const tables = new Set<string>();
for (const f of fs.readdirSync(p).filter((x) => x.endsWith('.sql'))) for (const m of fs.readFileSync(p + f, 'utf8').replace(/--[^\n]*/g, '').matchAll(/create table (?:if not exists )?(?:public\.)?(\w+)/gi)) tables.add(m[1]);
const login = await fetch(`${env.SUPABASE_URL}/auth/v1/token?grant_type=password`, { method: 'POST', headers: { apikey: env.SUPABASE_ANON_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'tenant@rentcreeb.test', password: 'RentcreebDemo123!' }) });
const jwt = (await login.json() as any).access_token as string; const me = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()).sub;
const leaks: string[] = []; const own: string[] = [];
for (const t of [...tables].sort()) {
  for (const [who, auth] of [['anon', env.SUPABASE_ANON_KEY], ['tenant', jwt]] as const) {
    const r = await fetch(`${env.SUPABASE_URL}/rest/v1/${t}?select=*&limit=5`, { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${auth}` } });
    if (!r.ok) continue; const rows = (await r.json()) as any[]; if (!rows.length) continue;
    const mine = rows.every((x) => [x.user_id, x.id, x.tenant_id, x.payer_id, x.owner_id, x.participant_a, x.participant_b, x.agent_id].includes(me));
    (mine ? own : leaks).push(`${t} (${who}, ${rows.length} rows, cols: ${Object.keys(rows[0]).slice(0, 8).join(',')})`);
  }
}
console.log('tables checked:', tables.size);
console.log('READABLE BY OTHERS:', leaks.length ? '\n  ' + leaks.join('\n  ') : 'none');
console.log('only own rows readable:', own.join(' | ') || 'none');
// Writes: try to give myself money / verification directly (should be refused by RLS).
const tries: [string, string, any][] = [['profiles', `id=eq.${me}`, { nin_verified: true }], ['wallets', `user_id=eq.${me}`, { available_kobo: 999999999 }], ['payments', `user_id=eq.${me}`, { status: 'success' }]];
for (const [t, f, body] of tries) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/${t}?${f}`, { method: 'PATCH', headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json', Prefer: 'return=representation' }, body: JSON.stringify(body) });
  const rows = r.ok ? ((await r.json()) as any[]) : []; console.log(`direct write ${t}:`, r.status, rows.length ? 'CHANGED ROWS!' : 'no rows changed');
}
for (const fn of ['wallet_credit', 'wallet_debit', 'rentsave_add', 'rentsave_withdraw', 'ai_usage_take', 'chat_inbox', 'admin_overview', 'admin_delete_user']) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${fn}`, { method: 'POST', headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' }, body: '{}' });
  console.log(`rpc ${fn}:`, r.status, r.status === 404 ? '(not found / not exposed)' : r.status === 401 || r.status === 403 ? '(refused)' : (await r.text()).slice(0, 90));
}
process.exit(0);
