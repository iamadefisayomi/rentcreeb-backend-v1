/**
 * Bounded load test of the API's public read paths. Runs the app in-process (no scheduler, so no jobs, emails or
 * SMS) on a random local port; every request is a GET, so nothing is written. Reads do reach the configured
 * Supabase project, which is why the defaults are modest and every stage has a fixed duration.
 *
 *   npx tsx scripts/load-test.mts                       # default stages 5 → 20 → 50 concurrent users, 30 s each
 *   LOAD_STAGES=10,40 LOAD_SECONDS=20 npx tsx scripts/load-test.mts out.json
 *   LOAD_TARGET=https://staging.example.com npx tsx scripts/load-test.mts   # an external target you are allowed to load
 *
 * Each virtual user has its own client IP (X-Forwarded-For, honoured because the app trusts one proxy hop), as
 * real visitors do; otherwise the per-IP limiter would turn the test into a rate-limit test.
 * Results: per stage throughput, p50/p95/p99 latency, status counts, errors; then the app's own monitoring snapshot.
 */
import 'dotenv/config';
import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const STAGES = (process.env.LOAD_STAGES ?? '5,20,50').split(',').map(Number).filter((n) => n > 0 && n <= 200);
const SECONDS = Math.min(Number(process.env.LOAD_SECONDS ?? 30), 120);
const OUT = process.argv[2];

// A realistic mix for anonymous visitors (weights roughly follow the website's own calls).
const MIX: [number, string][] = [
  [3, '/api/v1/properties?page=1&limit=20'],
  [2, '/api/v1/properties?listedIn=for-rent&state=Lagos&limit=20'],
  [1, '/api/v1/properties/areas'],
  [2, '/api/v1/shortlets'],
  [1, '/api/v1/reviews/featured'],
  [2, '/api/v1/config'],
  [1, '/api/v1/locations/nigeria'],
  [1, '/api/v1/promotions/spotlight'],
  [1, '/health'],
];
const BAG = MIX.flatMap(([w, p]) => Array(w).fill(p) as string[]);

let base = process.env.LOAD_TARGET?.replace(/\/$/, '');
let close = async () => {};
let snapshot: (() => unknown) | null = null;
if (!base) {
  const { createApp } = await import('../src/app');
  const mon = await import('../src/lib/monitor');
  snapshot = mon.snapshot;
  const server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => new Promise((r) => server.close(() => r()));
}

const pct = (a: number[], p: number) => (a.length ? a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))] : 0);
const loop = monitorEventLoopDelay({ resolution: 10 });

async function stage(users: number) {
  const lat: number[] = [];
  const status: Record<string, number> = {};
  const perRoute: Record<string, number[]> = {};
  const errors: Record<string, number> = {};
  const end = Date.now() + SECONDS * 1000;
  loop.reset(); loop.enable();
  const mem0 = process.memoryUsage().rss;
  let memPeak = mem0;
  const memTimer = setInterval(() => { memPeak = Math.max(memPeak, process.memoryUsage().rss); }, 500);
  const user = async (id: number) => {
    const ip = `100.64.${(id >> 8) & 255}.${id & 255}`;
    while (Date.now() < end) {
      const path = BAG[Math.floor(Math.random() * BAG.length)];
      const t = performance.now();
      try {
        const r = await fetch(base + path, { headers: { 'X-Forwarded-For': ip, 'User-Agent': 'rentcreeb-load-test' }, signal: AbortSignal.timeout(30_000) });
        await r.arrayBuffer();
        status[r.status] = (status[r.status] ?? 0) + 1;
      } catch (e) {
        const k = String((e as Error).name || e).slice(0, 40);
        errors[k] = (errors[k] ?? 0) + 1;
        status.error = (status.error ?? 0) + 1;
      }
      const ms = performance.now() - t;
      lat.push(ms);
      (perRoute[path.split('?')[0]] ??= []).push(ms);
      await new Promise((r) => setTimeout(r, 200 + Math.random() * 300)); // think time between a visitor's clicks
    }
  };
  const started = Date.now();
  await Promise.all(Array.from({ length: users }, (_, i) => user(i + users * 1000)));
  clearInterval(memTimer); loop.disable();
  const secs = (Date.now() - started) / 1000;
  lat.sort((a, b) => a - b);
  const ok = Object.entries(status).filter(([k]) => /^2|^3/.test(k)).reduce((n, [, v]) => n + v, 0);
  const routes = Object.fromEntries(Object.entries(perRoute).map(([k, v]) => { v.sort((a, b) => a - b); return [k, { n: v.length, p50: Math.round(pct(v, 50)), p95: Math.round(pct(v, 95)) }]; }));
  return {
    users, seconds: Math.round(secs), requests: lat.length, rps: +(lat.length / secs).toFixed(1),
    okRate: +((ok / Math.max(1, lat.length)) * 100).toFixed(2),
    p50: Math.round(pct(lat, 50)), p95: Math.round(pct(lat, 95)), p99: Math.round(pct(lat, 99)), max: Math.round(lat.at(-1) ?? 0),
    status, errors, routes,
    ...(snapshot ? { eventLoopP99ms: Math.round(loop.percentile(99) / 1e6), rssStartMB: Math.round(mem0 / 1048576), rssPeakMB: Math.round(memPeak / 1048576) } : {}),
  };
}

const results = [];
console.log(`target ${process.env.LOAD_TARGET ? base : 'in-process API'} · stages ${STAGES.join(' → ')} users · ${SECONDS}s each`);
for (const u of STAGES) {
  const r = await stage(u);
  results.push(r);
  console.log(`${String(u).padStart(3)} users  ${String(r.rps).padStart(6)} req/s  ok ${r.okRate}%  p50 ${r.p50}  p95 ${r.p95}  p99 ${r.p99}  max ${r.max} ms  ${JSON.stringify(r.status)}${r.rssPeakMB ? `  rss ${r.rssPeakMB} MB  loop p99 ${r.eventLoopP99ms} ms` : ''}`);
}
const report = { at: new Date().toISOString(), target: process.env.LOAD_TARGET ? base : 'in-process', stages: results, monitor: snapshot?.() ?? null };
if (OUT) writeFileSync(OUT, JSON.stringify(report, null, 2));
await close();
process.exit(0);
