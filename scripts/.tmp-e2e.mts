// Temporary end-to-end check against the live database (deleted after use). Read-only except one temporary
// unpaid promotion it creates and removes. No payments, emails or Paystack calls.
//  1) Sweep: every parameter-free GET route, as every demo role and signed out → no 5xx.
//  2) Feature checks for plans, promotions, trust, roles, teams, referrals, partners, shortlets and access rules.
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createClient } from '@supabase/supabase-js';
import { createApp } from '../src/app.ts';
import { env } from '../src/config/env.ts';
import { db } from '../src/lib/supabase.ts';

const server = createApp().listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
const sb = createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, { auth: { persistSession: false } });
const ROLES = ['tenant', 'landlord', 'agent', 'manager', 'artisan', 'developer', 'investor', 'landlord2'];
const tok: Record<string, string> = {}; const uid: Record<string, string> = {};
for (const who of ROLES) {
  const { data, error } = await sb.auth.signInWithPassword({ email: `${who}@rentcreeb.test`, password: 'RentcreebDemo123!' });
  if (error) throw new Error(who + ': ' + error.message); tok[who] = data.session!.access_token; uid[who] = data.user!.id;
}
const call = async (method: string, p: string, who?: string, body?: unknown): Promise<{ status: number; body: any }> => {
  for (let i = 0; i < 15; i++) {
    const r = await fetch(base + p, { method, headers: { ...(who ? { authorization: `Bearer ${tok[who]}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    if (r.status === 429) { await new Promise((res) => setTimeout(res, (Number(r.headers.get('ratelimit-reset')) || 20) * 1000 + 500)); continue; }
    const text = await r.text(); let j: any = text; try { j = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, body: j };
  }
  return { status: 429, body: null };
};
const get = (p: string, who?: string) => call('GET', p, who);
let pass = 0, fail = 0; const fails: string[] = [];
const check = (n: string, ok: boolean, extra = '') => { if (ok) pass++; else { fail++; fails.push(`${n} ${extra}`); } console.log(`${ok ? 'PASS' : 'FAIL'}  ${n} ${extra}`); };

// ── 1. Sweep ──
const appSrc = fs.readFileSync('src/app.ts', 'utf8');
const imports = new Map<string, string>();
for (const m of appSrc.matchAll(/import\s+(?:(\w+)|\{([^}]+)\})\s+from\s+'(\.\/routes\/[^']+)'/g)) {
  const names = m[1] ? [m[1]] : m[2].split(',').map((x) => x.trim().split(/\s+as\s+/).pop()!);
  for (const n of names) imports.set(n, m[3]);
}
const SKIP = /^\/(admin|web|auth|utilities|assistant|calls|cron)/;
const routes = new Set<string>();
for (const m of appSrc.matchAll(/v1\.use\('([^']+)'(?:,\s*\w+)*,\s*(\w+)\)/g)) {
  const [, prefix, name] = m; if (SKIP.test(prefix)) continue;
  const file = imports.get(name); if (!file) continue;
  const fp = path.resolve('src', file.replace('./', '') + '.ts'); if (!fs.existsSync(fp)) continue;
  for (const g of fs.readFileSync(fp, 'utf8').matchAll(/\b\w+\.get\(\s*'([^']*)'/g)) if (!g[1].includes(':')) routes.add(prefix + (g[1] === '/' ? '' : g[1]));
}
const list = process.env.NOSWEEP ? [] : [...routes].sort();
console.log(`Sweep: ${list.length} GET routes × ${ROLES.length + 1} callers`);
const errors: string[] = [];
const jobs: [string, string | undefined][] = list.flatMap((p) => [undefined, ...ROLES].map((w) => [p, w] as [string, string | undefined]));
let ix = 0;
await Promise.all(Array.from({ length: 6 }, async () => { while (ix < jobs.length) { const [p, w] = jobs[ix++]; const r = await get(p, w); if (r.status >= 500) errors.push(`${r.status} GET ${p} as ${w ?? 'guest'}: ${JSON.stringify(r.body).slice(0, 140)}`); } }));
check(`sweep: no server errors on ${jobs.length} requests`, errors.length === 0, errors.slice(0, 15).join('\n      '));

// ── 2. Feature checks ──
const L = uid.landlord;
// Plans
for (const [who, aud, plan] of [['landlord', 'landlord', 'Professional'], ['landlord', 'host', 'Host Plus'], ['agent', 'host', 'Host Pro'], ['manager', 'manager', 'Starter'], ['developer', 'developer', 'Growth'], ['investor', 'investor', 'Pro']] as const) {
  const r = await get(`/subscriptions/current?audience=${aud}`, who); check(`${who} ${aud} plan = ${plan}`, r.status === 200 && r.body.active === true && String(r.body.entitlements?.plan?.name ?? '').includes(plan), r.body.entitlements?.plan?.name);
}
for (const aud of ['agent', 'landlord', 'manager', 'developer', 'investor', 'host', 'artisan']) { const r = await get(`/subscriptions/plans?audience=${aud}`); check(`plans listed for ${aud}`, r.status === 200 && r.body.plans?.length >= 1, r.body.plans?.map((p: any) => p.code).join(',')); }
// Promotions
const pm = await get('/promotions/mine', 'agent');
check('agent promotions have results data', pm.status === 200 && pm.body.promotions.some((p: any) => typeof p.views === 'number' && 'listedIn' in p), JSON.stringify(pm.body.promotions?.[0] ?? {}).slice(0, 160));
check('promotion products', (await get('/promotions/products?target=listing')).body.products?.length >= 5);
const search = await get('/properties?limit=10');
check('search shows Sponsored listings first', search.body.properties?.[0]?.sponsored === true && search.body.properties.filter((p: any) => p.sponsored).length <= 3);
const live = pm.body.promotions.find((p: any) => p.status === 'active');
{ const r = await call('POST', `/promotions/${live.id}/pay`, 'agent', {}); check('pay on a live promotion is refused', r.body?.error?.code === 'BAD_STATE', JSON.stringify(r.body).slice(0, 160)); }
check('someone else cannot pay it', (await call('POST', `/promotions/${live.id}/pay`, 'landlord', {})).status === 404);
check('a live promotion cannot be removed', (await call('DELETE', `/promotions/${live.id}`, 'agent')).status === 400);
const { data: prod } = await db.from('promotion_products').select('id').eq('code', 'featured_7').single();
const { data: tmp } = await db.from('promotions').insert({ user_id: uid.agent, product_id: prod!.id, target: 'listing', target_id: live.target_id, paid_with: 'card', price_kobo: 100 }).select('id').single();
try {
  check('unpaid promotion listed as pending', (await get('/promotions/mine', 'agent')).body.promotions.some((p: any) => p.id === tmp!.id && p.status === 'pending'));
  check('another user cannot remove it', (await call('DELETE', `/promotions/${tmp!.id}`, 'landlord')).status === 404);
  check('owner removes the unpaid promotion', (await call('DELETE', `/promotions/${tmp!.id}`, 'agent')).status === 200);
  const { data: after } = await db.from('promotions').select('status').eq('id', tmp!.id).single();
  check('removed promotion is cancelled and hidden', after!.status === 'cancelled' && !(await get('/promotions/mine', 'agent')).body.promotions.some((p: any) => p.id === tmp!.id));
} finally { await db.from('promotions').delete().eq('id', tmp!.id); }
// Trust
const tr = await get(`/trust/users/${uid.agent}`);
check('agent trust: business verified', tr.body.levels?.some((l: any) => l.key === 'business' && l.achieved) ?? false, JSON.stringify(tr.body.levels?.map((l: any) => l.key + ':' + l.achieved)));
// Roles
const me = await get('/users/me', 'landlord'); check('landlord holds landlord + tenant roles', [...me.body.profile.roles].sort().join() === 'landlord,tenant', `active: ${me.body.profile.role}`);
check('cannot switch to a role not held', (await call('POST', '/users/me/role', 'landlord', { role: 'developer' })).body?.error?.code === 'ROLE_NOT_HELD');
// Teams
const t = await get('/teams/mine', 'landlord'); check('landlord team: 4 of 5 seats', t.body.seats?.used === 4 && t.body.seats?.limit === 5);
check('agent sees landlord team listings', (await get(`/teams/${L}/listings`, 'agent')).body.properties?.length > 0);
check('landlord2 (no listings permission) cannot', (await get(`/teams/${L}/listings`, 'landlord2')).status === 403);
check('landlord2 lists team tenancies', (await get(`/tenancies?owner=${L}`, 'landlord2')).body.tenancies?.length > 0);
check('agent lists team inspection bookings', (await get(`/bookings?host=${L}`, 'agent')).status === 200);
check('tenant cannot see team tenancies', (await get(`/tenancies?owner=${L}`, 'tenant')).status === 403);
check('non-member cannot invite to a team', (await call('POST', '/teams/members', 'tenant', { email: 'x@rentcreeb.test', permissions: ['listings'] })).status >= 400);
// Referrals & partners
const rf = await get('/referrals/mine', 'landlord'); check('landlord referrals: 2 joined, 2 credits', rf.body.joined === 2 && rf.body.creditsEarned === 2, `${rf.body.joined}/${rf.body.creditsEarned}`);
check('own referral code refused', (await call('POST', '/referrals/claim', 'landlord', { code: rf.body.code })).status >= 400);
const pa = await get('/partners'); check('8 partners, filter works', pa.body.partners?.length === 8 && (await get('/partners?category=moving')).body.partners?.length === 1);
check('partner enquiry needs sign-in', (await call('POST', `/partners/${pa.body.partners[0].id}/enquire`, undefined, {})).status === 401);
// Shortlets
const st = await get('/shortlets?limit=5'); check('short lets search', st.status === 200 && (st.body.shortlets ?? []).length > 0);
check('host summary has commission from plan', (await get('/shortlets/host/summary', 'agent')).body.commissionPct === 5, JSON.stringify((await get('/shortlets/host/summary', 'agent')).body).slice(0, 120));
// Capacity rules
const cap = await get('/subscriptions/current?audience=landlord', 'landlord2');
check('landlord2 on free plan has limits', cap.status === 200 && typeof cap.body.entitlements?.limits?.properties === 'number');
// Admin-only
check('KPI dashboard refused to non-admins', (await get('/admin/kpis', 'landlord')).status === 403);

console.log(`\n${pass} passed, ${fail} failed`); if (fails.length) console.log('FAILED:\n  ' + fails.join('\n  '));
server.close(); process.exit(fail ? 1 : 0);
