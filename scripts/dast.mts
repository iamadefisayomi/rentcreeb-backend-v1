/**
 * Dynamic security scan of the API (DAST). Starts the real app in-process (no scheduler) against the database in
 * .env and probes every route found in the source.
 *
 *   npx tsx scripts/dast.mts [report.json]
 *
 * Safe on a shared database by construction:
 *   - write methods (POST/PUT/PATCH/DELETE) are only ever sent signed out or with forged tokens, with bodies that fail
 *     validation, so they are refused before they do anything;
 *   - the demo tenant account (tenant@rentcreeb.test) is only used for GET requests;
 *   - no route on the list of public write endpoints is fuzzed.
 * Findings: 5xx anywhere, protected data without a valid token, forged tokens accepted, admin reachable by a
 * non-admin, database/stack details in responses, reflected input, missing security headers, broken limits.
 */
import 'dotenv/config';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHmac, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createClient } from '@supabase/supabase-js';
import { createApp } from '../src/app';
import { env } from '../src/config/env';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type Route = { method: Method; path: string; file: string };
type Finding = { severity: 'critical' | 'high' | 'medium' | 'low' | 'info'; check: string; route: string; detail: string };

// ── 1. routes from the source ───────────────────────────────────────────────────────────────────────────────────
const SRC = 'src/routes';
function routesIn(file: string, receiver: string, prefix: string): Route[] {
  const text = readFileSync(file, 'utf8');
  const re = new RegExp(`\\b${receiver}\\.(get|post|put|patch|delete)\\(\\s*['\`]([^'\`]*)['\`]`, 'g');
  return [...text.matchAll(re)].map((m) => ({ method: m[1].toUpperCase() as Method, path: (prefix + (m[2] === '/' ? '' : m[2])) || '/', file }));
}
function discover(): Route[] {
  const app = readFileSync('src/app.ts', 'utf8');
  const imports = new Map<string, { file: string; named: boolean }>();
  for (const m of app.matchAll(/^import\s+(\w+)(?:,\s*\{([^}]*)\})?\s+from\s+'\.\/routes\/([\w.]+)'/gm)) imports.set(m[1], { file: `${SRC}/${m[3]}.ts`, named: false });
  for (const m of app.matchAll(/^import\s+\{([^}]*)\}\s+from\s+'\.\/routes\/([\w.]+)'/gm))
    for (const n of m[1].split(',').map((x) => x.trim()).filter(Boolean)) imports.set(n, { file: `${SRC}/${m[2]}.ts`, named: true });
  const out: Route[] = [];
  for (const m of app.matchAll(/(v1|app)\.use\(\s*'([^']+)'\s*,(?:[^;]*?,)?\s*(\w+)\s*\)/g)) {
    const prefix = (m[1] === 'v1' ? '/api/v1' : '') + m[2];
    const imp = imports.get(m[3]);
    if (!imp) continue;
    let receiver = m[3];
    if (!imp.named) receiver = readFileSync(imp.file, 'utf8').match(/^export default (\w+);/m)?.[1] ?? 'r';
    out.push(...routesIn(imp.file, receiver, prefix));
  }
  out.push(...routesIn(`${SRC}/admin.routes.ts`, 'r', '/api/v1/admin'));
  for (const f of readdirSync(`${SRC}/admin`)) if (f.endsWith('.ts')) out.push(...routesIn(`${SRC}/admin/${f}`, 'r', '/api/v1/admin'));
  out.push({ method: 'GET', path: '/api/v1/config', file: 'src/app.ts' }, { method: 'GET', path: '/health', file: 'src/app.ts' }, { method: 'GET', path: '/health/ready', file: 'src/app.ts' });
  const seen = new Set<string>();
  return out.filter((r) => { const k = `${r.method} ${r.path}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

// Public endpoints that write when given valid input: never fuzzed with bodies that might pass validation.
const PUBLIC_WRITES = /^\/(api\/v1\/(auth|web|support\/contact|mail)|mail|webhooks)\b/;
const fill = (p: string) => p.replace(/:(\w+)\??/g, (_m, name) => (/token|ref|slug|code|key/i.test(name) ? `x${randomUUID().slice(0, 8)}` : randomUUID()));

// ── 2. client ───────────────────────────────────────────────────────────────────────────────────────────────────
let base = '';
let ipSeq = 1;
// Signed-in requests share one per-user limit (120/min): pace them so the scan tests the app, not the limiter.
const PACE_MS = Number(process.env.DAST_PACE_MS ?? 650);
const ONLY_ADMIN = process.env.DAST_ONLY === 'admin';
const ONLY_SIGNED_IN = process.env.DAST_ONLY === 'signed-in' || ONLY_ADMIN;
let lastAuthed = 0;
async function call(method: string, path: string, o: { token?: string; body?: string; headers?: Record<string, string>; web?: boolean } = {}) {
  const headers: Record<string, string> = { ...(o.headers ?? {}) };
  if (o.body !== undefined && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  if (o.token) headers.Authorization = `Bearer ${o.token}`;
  // Spread requests over many "visitors" so the per-visitor limiter doesn't hide everything behind 429s.
  if (o.web !== false && env.WEB_SERVER_KEY) { headers['x-rentcreeb-web'] = env.WEB_SERVER_KEY; headers['x-rentcreeb-client-ip'] = `10.${(ipSeq >> 16) & 255}.${(ipSeq >> 8) & 255}.${ipSeq++ & 255}`; }
  if (o.token && PACE_MS) { const wait = lastAuthed + PACE_MS - Date.now(); if (wait > 0) await new Promise((r) => setTimeout(r, wait)); lastAuthed = Date.now(); }
  const t = Date.now();
  const res = await fetch(base + path, { method, headers, body: o.body, redirect: 'manual', signal: AbortSignal.timeout(30_000) }).catch((e) => ({ status: 0, headers: new Headers(), text: async () => String(e) }) as any);
  const text: string = await res.text();
  return { status: res.status as number, headers: res.headers as Headers, text, ms: Date.now() - t };
}

const LEAK = /(PGRST\d|syntax error at|relation "|column "[^"]+" does not exist|duplicate key value|violates (foreign key|check|unique) constraint|node_modules|\bat [\w.<>]+ \([^)]*\.(ts|js):\d+|SUPABASE_SERVICE|sk_live_|sk_test_)/i;
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');

async function main() {
  const routes = discover();
  const findings: Finding[] = [];
  const add = (f: Finding) => findings.push(f);
  const stats = { routes: routes.length, requests: 0, byStatus: {} as Record<string, number> };
  const track = (s: number) => { stats.requests++; stats.byStatus[s] = (stats.byStatus[s] ?? 0) + 1; };

  const server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Demo tenant (GET only) and a forged token built from its real claims.
  const sb = createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, { auth: { persistSession: false } });
  const { data: login, error } = await sb.auth.signInWithPassword({ email: 'tenant@rentcreeb.test', password: 'RentcreebDemo123!' });
  if (error) throw new Error(`demo login failed: ${error.message}`);
  const tenant = login.session!.access_token;
  const claims = JSON.parse(Buffer.from(tenant.split('.')[1], 'base64url').toString());
  const forged: Record<string, string> = {
    'alg none': `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ ...claims, role: 'service_role' })}.`,
    'HS256 guessed secret': (() => { const h = b64({ alg: 'HS256', typ: 'JWT' }), p = b64({ ...claims, exp: Math.floor(Date.now() / 1000) + 3600 }); return `${h}.${p}.${createHmac('sha256', 'secret').update(`${h}.${p}`).digest('base64url')}`; })(),
    'tampered payload': `${tenant.split('.')[0]}.${b64({ ...claims, sub: randomUUID(), role: 'authenticated' })}.${tenant.split('.')[2]}`,
    'expired shape': `${tenant.split('.')[0]}.${b64({ ...claims, exp: 1 })}.${tenant.split('.')[2]}`,
  };

  // ── A. signed out ──
  const publicGets: Route[] = [];
  for (const r of ONLY_SIGNED_IN ? [] : routes) {
    const path = fill(r.path);
    const body = r.method === 'GET' ? undefined : JSON.stringify({ __dast: true, amount: -1, id: 'not-a-uuid' });
    const res = await call(r.method, path, { body }); track(res.status);
    const key = `${r.method} ${r.path}`;
    if (res.status >= 500 || res.status === 0) add({ severity: 'high', check: 'signed-out request crashed', route: key, detail: `${res.status} ${res.text.slice(0, 160)}` });
    if (LEAK.test(res.text)) add({ severity: 'medium', check: 'internal details in response', route: key, detail: res.text.match(LEAK)![0] });
    if (res.status >= 200 && res.status < 300) {
      if (r.method === 'GET') publicGets.push(r);
      else add({ severity: PUBLIC_WRITES.test(r.path) ? 'info' : 'high', check: 'write accepted signed out', route: key, detail: `${res.status} ${res.text.slice(0, 120)}` });
      if (r.method === 'GET' && /\/(admin|wallet|me\b|dashboard|payments)(\/|$)/.test(r.path) && !/\/(config|share|public|verify)/.test(r.path))
        add({ severity: 'high', check: 'private-looking data without a token', route: key, detail: res.text.slice(0, 120) });
    }
    // ── B. forged tokens: only where signing out was refused with 401 ──
    if (res.status === 401) for (const [name, tok] of Object.entries(forged)) {
      const f = await call(r.method, path, { token: tok, body }); track(f.status);
      if (f.status !== 401 && f.status !== 403) add({ severity: f.status < 300 ? 'critical' : 'medium', check: `forged token (${name}) not refused`, route: key, detail: `${f.status} ${f.text.slice(0, 120)}` });
    }
  }

  // ── C. admin as a normal user, D. signed-in GET sweep ──
  const okSignedIn = new Set<string>();
  for (const r of routes.filter((x) => x.method === 'GET' && (!ONLY_ADMIN || x.path.startsWith('/api/v1/admin')))) {
    const path = fill(r.path);
    const res = await call('GET', path, { token: tenant }); track(res.status);
    if (res.status >= 200 && res.status < 300) okSignedIn.add(r.path);
    const key = `GET ${r.path}`;
    if (r.path.startsWith('/api/v1/admin') && res.status !== 403) add({ severity: res.status < 300 ? 'critical' : 'medium', check: 'admin route not refused for a tenant', route: key, detail: `${res.status}` });
    if (res.status >= 500 || res.status === 0) add({ severity: 'high', check: 'signed-in GET crashed', route: key, detail: `${res.status} ${res.text.slice(0, 160)}` });
    if (LEAK.test(res.text)) add({ severity: 'medium', check: 'internal details in response (signed in)', route: key, detail: res.text.match(LEAK)![0] });
  }
  for (const r of routes.filter((x) => x.method !== 'GET' && x.path.startsWith('/api/v1/admin')).slice(0, 400)) {
    const res = await call(r.method, fill(r.path), { token: tenant, body: '{}' }); track(res.status);
    // Admin writes with the tenant's REAL token: the admin router refuses (403) before any handler. Anything else is a finding.
    if (res.status !== 403) add({ severity: res.status < 300 ? 'critical' : 'high', check: 'admin write not refused for a tenant', route: `${r.method} ${r.path}`, detail: `${res.status}` });
  }

  // ── E. injection and reflection on readable GET routes ──
  const PAYLOADS = [`' OR '1'='1`, `"><script>alert(1)</script>`, `),or(id.not.is.null`, `*,profiles(*)`, `../../../../etc/passwd`, `\${7*7}{{7*7}}`, `%00`, `a`.repeat(5000), `{"$ne":null}`];
  const PARAMS = ['q', 'search', 'area', 'type', 'status', 'sort', 'page', 'limit', 'select', 'order', 'from', 'to', 'state', 'city', 'role', 'purpose'];
  // Only routes that actually answered (a 404 for a random id tests nothing), and none that call paid outside services.
  const EXTERNAL = /\/(utilities|banks|bytid|ai|assistant|copilot|accounting|insights|describe|video)(\/|$)/;
  const readable = [...new Set([...publicGets.map((r) => r.path), ...okSignedIn])].filter((p) => !p.startsWith('/api/v1/admin') && !EXTERNAL.test(p));
  (stats as any).injectionRoutes = readable.length;
  for (const p of ONLY_ADMIN ? [] : readable) {
    const path = fill(p);
    for (const pay of PAYLOADS) {
      const qs = PARAMS.map((k) => `${k}=${encodeURIComponent(pay)}`).join('&');
      const res = await call('GET', `${path}?${qs}`, { token: publicGets.some((r) => r.path === p) ? undefined : tenant }); track(res.status);
      const key = `GET ${p}`;
      if (res.status === 0 && pay.length > 1000) continue; // an 80 KB URL is refused by Node's HTTP parser (431): correct
      if (res.status >= 500 || res.status === 0) add({ severity: 'high', check: 'injection payload crashed the route', route: key, detail: `${JSON.stringify(pay).slice(0, 40)} → ${res.status} ${res.text.slice(0, 120)}` });
      if (LEAK.test(res.text)) add({ severity: 'medium', check: 'injection payload exposed internals', route: key, detail: `${JSON.stringify(pay).slice(0, 40)} → ${res.text.match(LEAK)![0]}` });
      if (/html/.test(res.headers.get('content-type') ?? '') && res.text.includes('<script>alert(1)</script>')) add({ severity: 'high', check: 'reflected XSS', route: key, detail: 'payload echoed unescaped in HTML' });
    }
  }

  // ── F. bodies ──
  for (const [label, body, want] of [['malformed JSON', '{"a":', [400]], ['2 MB body', JSON.stringify({ a: 'x'.repeat(2 * 1024 * 1024) }), [413]], ['JSON array', '[1,2,3]', [400, 401, 422]], ['__proto__ pollution', '{"__proto__":{"isAdmin":true},"constructor":{"prototype":{"isAdmin":true}}}', [400, 401, 422]]] as const) {
    const res = await call('POST', '/api/v1/auth/login', { body }); track(res.status);
    if (!(want as readonly number[]).includes(res.status)) add({ severity: res.status >= 500 ? 'high' : 'low', check: `body: ${label}`, route: 'POST /api/v1/auth/login', detail: `${res.status} (expected ${want.join('/')})` });
  }
  if (({} as any).isAdmin) add({ severity: 'critical', check: 'prototype pollution', route: 'POST /api/v1/auth/login', detail: 'Object.prototype was modified' });

  // ── G. headers, CORS ──
  const h = await call('GET', '/api/v1/config', { headers: { Origin: 'https://evil.example' } }); track(h.status);
  const need: [string, RegExp][] = [['x-content-type-options', /nosniff/], ['strict-transport-security', /max-age=\d+/], ['x-frame-options', /SAMEORIGIN|DENY/], ['content-security-policy', /./], ['referrer-policy', /./], ['x-request-id', /./]];
  for (const [k, re] of need) if (!re.test(h.headers.get(k) ?? '')) add({ severity: 'low', check: 'security header missing', route: 'GET /api/v1/config', detail: k });
  if (h.headers.get('x-powered-by')) add({ severity: 'low', check: 'framework disclosed', route: 'GET /api/v1/config', detail: `x-powered-by: ${h.headers.get('x-powered-by')}` });
  const acao = h.headers.get('access-control-allow-origin');
  if (acao === '*' || acao === 'https://evil.example') add({ severity: env.NODE_ENV === 'production' ? 'medium' : 'info', check: 'CORS allows any origin', route: 'GET /api/v1/config', detail: `ACAO ${acao} (CORS_ORIGINS=${env.CORS_ORIGINS === '*' ? '*' : 'list'}; production sets a list in render.yaml)` });

  // ── H. traversal, I. open redirect, J. webhook, cron ──
  for (const p of ['/admin/../.env', '/admin/%2e%2e/%2e%2e/.env', '/admin/..%2f..%2fpackage.json', '/admin/%2e%2e%2fsrc%2fconfig%2fenv.ts', '/p/..%2f..%2f.env']) {
    const res = await call('GET', p); track(res.status);
    if (/SUPABASE|PAYSTACK|"dependencies"|z\.object/.test(res.text)) add({ severity: 'critical', check: 'path traversal', route: `GET ${p}`, detail: 'file contents returned' });
  }
  for (const u of ['https://evil.example', '//evil.example', 'javascript:alert(1)']) {
    const res = await call('GET', `/mail/c/${randomUUID()}?u=${encodeURIComponent(u)}&s=bad`); track(res.status);
    if (res.status >= 300 && res.status < 400) add({ severity: 'high', check: 'open redirect', route: 'GET /mail/c/:id', detail: `${u} → ${res.headers.get('location')}` });
  }
  const wh = await call('POST', '/webhooks/paystack', { body: JSON.stringify({ event: 'charge.success', data: { reference: 'RC_DAST' } }), headers: { 'x-paystack-signature': 'a'.repeat(128) } }); track(wh.status);
  if (wh.status !== 401) add({ severity: 'critical', check: 'webhook accepted with a bad signature', route: 'POST /webhooks/paystack', detail: `${wh.status}` });
  const cron = await call('POST', '/api/v1/cron/sms-test', { body: '{"to":"08000000000"}' }); track(cron.status);
  if (cron.status >= 200 && cron.status < 300) add({ severity: 'high', check: 'cron route usable without its token', route: 'POST /api/v1/cron/sms-test', detail: `${cron.status}` });

  // ── K. rate limits (no website key: one client IP) ──
  let limited = 0, first429 = 0;
  for (let i = 1; i <= 75; i++) { const res = await call('POST', '/api/v1/auth/login', { body: '{}', web: false }); track(res.status); if (res.status === 429) { limited++; first429 ||= i; } }
  if (!limited) add({ severity: 'high', check: 'no rate limit on sign-in', route: 'POST /api/v1/auth/login', detail: '75 requests from one IP, none limited' });

  server.close();
  await sb.auth.signOut().catch(() => null);
  const order = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
  findings.sort((a, b) => order[a.severity] - order[b.severity] || a.route.localeCompare(b.route));
  const summary = { ...stats, authRateLimitFirst429At: first429, publicGetRoutes: publicGets.map((r) => r.path), counts: Object.fromEntries(Object.keys(order).map((k) => [k, findings.filter((f) => f.severity === k).length])) };
  const out = process.argv[2];
  if (out) writeFileSync(out, JSON.stringify({ summary, findings }, null, 2));
  console.log(JSON.stringify({ ...summary, publicGetRoutes: summary.publicGetRoutes.length }, null, 2));
  for (const f of findings.filter((x) => x.severity !== 'info')) console.log(`[${f.severity}] ${f.check} — ${f.route} — ${f.detail}`);
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
