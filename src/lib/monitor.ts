import { randomUUID } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env';
import { logger } from './logger';
import { sendEmail } from './email';
import { cachedOpsCooldown, globalSetting, setting } from './messageControl';

/**
 * In-process monitoring: request metrics, business events, scheduled-job runs and alerting.
 *
 * Kept in memory in one-minute buckets for the last hour. That fits the deployment (a single API instance); the
 * numbers reset on restart and are per instance. Alerts go to the logs (`alert: true`), to ALERT_EMAILS and to
 * ALERT_WEBHOOK_URL (Slack/Discord-compatible), at most once per rule per cooldown so they stay actionable.
 */

const MINUTES = 60;
/** Latency buckets in ms (upper bounds); the last one catches everything slower. */
// Bucket edges are fine around the alert threshold (2.5 s) so a 1.3 s p95 can't be reported as 2.5 s.
export const BOUNDS = [25, 50, 100, 200, 300, 500, 750, 1000, 1500, 2000, 2500, 3000, 5000, 10000, Infinity];

type Bucket = {
  minute: number; requests: number; s2: number; s3: number; s4: number; s5: number;
  s401: number; s403: number; s429: number; hist: number[]; routes: Map<string, { n: number; errors: number; totalMs: number; maxMs: number }>;
  events: Map<string, number>;
};
const buckets: Bucket[] = [];
const nowMinute = () => Math.floor(Date.now() / 60_000);
function bucket(): Bucket {
  const m = nowMinute();
  let b = buckets[buckets.length - 1];
  if (!b || b.minute !== m) {
    b = { minute: m, requests: 0, s2: 0, s3: 0, s4: 0, s5: 0, s401: 0, s403: 0, s429: 0, hist: BOUNDS.map(() => 0), routes: new Map(), events: new Map() };
    buckets.push(b);
    while (buckets.length && buckets[0].minute <= m - MINUTES) buckets.shift();
  }
  return b;
}
const recent = (minutes: number) => { const from = nowMinute() - minutes + 1; return buckets.filter((b) => b.minute >= from); };

// ── request ids + metrics ─────────────────────────────────────────────────────────────────────────────────────────
const REQ_ID = /^[\w.-]{8,64}$/;
/** Correlation id: reuses a sane incoming X-Request-Id (from the website or a proxy) or makes one; echoed back. */
export function requestId(req: Request, res: Response) {
  const got = req.get('x-request-id');
  const id = got && REQ_ID.test(got) ? got : randomUUID();
  res.setHeader('X-Request-Id', id);
  return id;
}

/**
 * A route-shaped key (/api/v1/properties/:id), never the raw URL: ids, references and tokens are replaced, so the
 * table stays small and no personal data or secrets end up in metrics.
 */
export function routeOf(method: string, url: string) {
  const path = url.split('?')[0]
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, '/:id')
    .replace(/\/\d+(?=\/|$)/g, '/:n')
    .replace(/\/(RC_[A-Z_]+_[0-9a-f]+|[A-Za-z0-9_-]{20,}|[^/]*[@.][^/]*)(?=\/|$)/g, (m, seg: string) => /^\/(v\d|api)$/.test(m) ? m : seg.includes('.') && /\.(js|css|png|svg|ico)$/.test(seg) ? m : '/:key')
    .slice(0, 120);
  return `${method} ${path || '/'}`;
}

export function metricsMiddleware(req: Request, res: Response, next: NextFunction) {
  if (req.path === '/health' || req.path === '/admin' || req.path.startsWith('/admin/')) return next(); // probes, dashboard files
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    const b = bucket(); const s = res.statusCode;
    b.requests++;
    if (s >= 500) b.s5++; else if (s >= 400) b.s4++; else if (s >= 300) b.s3++; else b.s2++;
    if (s === 401) b.s401++; if (s === 403) b.s403++; if (s === 429) b.s429++;
    b.hist[BOUNDS.findIndex((x) => ms <= x)]++;
    const key = routeOf(req.method, req.originalUrl);
    const r = b.routes.get(key) ?? { n: 0, errors: 0, totalMs: 0, maxMs: 0 };
    r.n++; r.totalMs += ms; r.maxMs = Math.max(r.maxMs, ms); if (s >= 500) r.errors++;
    b.routes.set(key, r);
  });
  next();
}

// ── business events ───────────────────────────────────────────────────────────────────────────────────────────────
export type EventKind =
  | 'payment_settlement_failed' | 'payment_mismatch' | 'payment_late_credited' | 'payment_requery_settled'
  | 'webhook_bad_signature' | 'payment_risk' | 'sms_failed' | 'sms_fallback_used' | 'job_failed' | 'unhandled_error';

const CRITICAL: EventKind[] = ['payment_settlement_failed', 'payment_mismatch'];
export function recordEvent(kind: EventKind, detail: Record<string, unknown> = {}) {
  const b = bucket();
  b.events.set(kind, (b.events.get(kind) ?? 0) + 1);
  if (CRITICAL.includes(kind)) void raise(`event:${kind}`, 'critical', `${kind.replace(/_/g, ' ')}`, detail);
}

// ── scheduled jobs ────────────────────────────────────────────────────────────────────────────────────────────────
type JobStat = { runs: number; failures: number; lastStartedAt: string | null; lastFinishedAt: string | null; lastMs: number | null; lastError: string | null; running: boolean };
const jobs = new Map<string, JobStat>();
/** Runs a scheduled job: times it, records failures and skips a run while the previous one is still going. */
export async function runJob(name: string, fn: () => unknown) {
  const s = jobs.get(name) ?? { runs: 0, failures: 0, lastStartedAt: null, lastFinishedAt: null, lastMs: null, lastError: null, running: false };
  jobs.set(name, s);
  if (s.running) return; // overlapping run: the last one is still busy
  s.running = true; s.lastStartedAt = new Date().toISOString();
  const t = Date.now();
  try { await fn(); } catch (err) {
    s.failures++; s.lastError = String((err as Error)?.message ?? err).slice(0, 300);
    logger.error({ err, job: name }, 'scheduled job failed');
    recordEvent('job_failed', { job: name });
  } finally {
    s.runs++; s.running = false; s.lastMs = Date.now() - t; s.lastFinishedAt = new Date().toISOString();
  }
}

// ── runtime ───────────────────────────────────────────────────────────────────────────────────────────────────────
const loop = monitorEventLoopDelay({ resolution: 20 });
loop.enable();

// ── snapshot ──────────────────────────────────────────────────────────────────────────────────────────────────────
export function percentile(hist: number[], p: number) {
  const total = hist.reduce((a, b) => a + b, 0);
  if (!total) return null;
  // Linear interpolation inside the bucket that holds the p-th request (a bucket's upper edge overstates it).
  const target = p * total;
  let seen = 0;
  for (let i = 0; i < hist.length; i++) {
    if (hist[i] && seen + hist[i] >= target) {
      const lo = i === 0 ? 0 : BOUNDS[i - 1];
      const hi = BOUNDS[i] === Infinity ? lo * 2 : BOUNDS[i];
      return Math.round(lo + (hi - lo) * ((target - seen) / hist[i]));
    }
    seen += hist[i];
  }
  return null;
}
function summarise(list: Bucket[]) {
  const hist = BOUNDS.map((_, i) => list.reduce((a, b) => a + b.hist[i], 0));
  const sum = (k: 'requests' | 's2' | 's3' | 's4' | 's5' | 's401' | 's403' | 's429') => list.reduce((a, b) => a + b[k], 0);
  const requests = sum('requests');
  const events: Record<string, number> = {};
  for (const b of list) for (const [k, v] of b.events) events[k] = (events[k] ?? 0) + v;
  return {
    requests, ok: sum('s2') + sum('s3'), clientErrors: sum('s4'), serverErrors: sum('s5'),
    unauthorized: sum('s401'), forbidden: sum('s403'), rateLimited: sum('s429'),
    errorRatePct: requests ? Math.round((sum('s5') / requests) * 1000) / 10 : 0,
    p50Ms: percentile(hist, 0.5), p95Ms: percentile(hist, 0.95), p99Ms: percentile(hist, 0.99), events,
  };
}

export function snapshot() {
  const hour = recent(MINUTES);
  const routes = new Map<string, { n: number; errors: number; totalMs: number; maxMs: number }>();
  for (const b of hour) for (const [k, r] of b.routes) {
    const t = routes.get(k) ?? { n: 0, errors: 0, totalMs: 0, maxMs: 0 };
    t.n += r.n; t.errors += r.errors; t.totalMs += r.totalMs; t.maxMs = Math.max(t.maxMs, r.maxMs);
    routes.set(k, t);
  }
  const rows = [...routes].map(([route, r]) => ({ route, requests: r.n, errors: r.errors, avgMs: Math.round(r.totalMs / r.n), maxMs: Math.round(r.maxMs) }));
  const mem = process.memoryUsage();
  return {
    instance: { startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(), uptimeSec: Math.round(process.uptime()), node: process.version,
      memoryMb: Math.round(mem.rss / 1048576), heapMb: Math.round(mem.heapUsed / 1048576),
      eventLoopP99Ms: Math.round(loop.percentile(99) / 1e6), eventLoopMaxMs: Math.round(loop.max / 1e6) },
    last5m: summarise(recent(5)), last60m: summarise(hour),
    perMinute: hour.map((b) => ({ minute: new Date(b.minute * 60_000).toISOString(), requests: b.requests, serverErrors: b.s5, p95Ms: percentile(b.hist, 0.95) })),
    slowest: [...rows].sort((a, b) => b.avgMs - a.avgMs).slice(0, 15),
    busiest: [...rows].sort((a, b) => b.requests - a.requests).slice(0, 15),
    failing: rows.filter((r) => r.errors > 0).sort((a, b) => b.errors - a.errors).slice(0, 15),
    jobs: [...jobs].map(([name, s]) => ({ name, ...s })).sort((a, b) => b.failures - a.failures || a.name.localeCompare(b.name)),
    alerts: alertLog.slice(-50).reverse(),
    alerting: { emails: alertEmails().length, webhook: !!env.ALERT_WEBHOOK_URL, cooldownMin: COOLDOWN_MIN },
  };
}

// ── alerting ──────────────────────────────────────────────────────────────────────────────────────────────────────
type Severity = 'critical' | 'warning';
type AlertRecord = { at: string; rule: string; severity: Severity; message: string; detail: Record<string, unknown>; delivered: string[] };
const alertLog: AlertRecord[] = [];
const lastSent = new Map<string, number>();
const COOLDOWN_MIN = 30;
const alertEmails = () => (env.ALERT_EMAILS ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/** Logs the alert and, outside the rule's cooldown, emails it and posts it to the webhook. Never throws. */
export async function raise(rule: string, severity: Severity, message: string, detail: Record<string, unknown> = {}) {
  const now = Date.now();
  // Console → Automatic messages → Staff alerts: recipients, quiet period, and each rule on/off (off = log only).
  const opsKey = `ops.${rule.replace(/^event:/, '')}`;
  if ((lastSent.get(rule) ?? 0) > now - (cachedOpsCooldown() ?? COOLDOWN_MIN) * 60_000) return;
  lastSent.set(rule, now);
  const rec: AlertRecord = { at: new Date(now).toISOString(), rule, severity, message, detail, delivered: ['log'] };
  alertLog.push(rec); if (alertLog.length > 200) alertLog.shift();
  logger.error({ alert: true, rule, severity, detail }, `ALERT: ${message}`);
  const text = `[RentCreeb ${env.NODE_ENV}] ${severity.toUpperCase()}: ${message}`;
  try {
    const [g, own] = await Promise.all([globalSetting().catch(() => null), setting(opsKey).catch(() => undefined)]);
    if (own?.enabled === false) { rec.delivered.push('muted by admin'); return; }
    if (env.ALERT_WEBHOOK_URL) {
      const r = await fetch(env.ALERT_WEBHOOK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: `${text}\n${JSON.stringify(detail)}`, content: `${text}\n${JSON.stringify(detail)}`.slice(0, 1900) }), signal: AbortSignal.timeout(8000) });
      if (r.ok) rec.delivered.push('webhook');
    }
    const to = g?.alertEmails?.length ? g.alertEmails : alertEmails();
    if (to.length) {
      const html = `<p><b>${esc(text)}</b></p><pre style="font-size:12px">${esc(JSON.stringify(detail, null, 2))}</pre><p>See admin → Monitoring.</p>`;
      const sent = await Promise.all(to.map((e) => sendEmail(e, text.slice(0, 140), html, { key: opsKey }).catch(() => false)));
      if (sent.some(Boolean)) rec.delivered.push('email');
    }
  } catch (err) { logger.warn({ err, rule }, 'alert delivery failed'); }
}
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

/** Threshold rules, checked every minute. Each needs enough traffic to mean something, so quiet periods don't page. */
export function evaluateAlerts() {
  const m5 = summarise(recent(5));
  const m10 = summarise(recent(10));
  if (m5.requests >= 20 && m5.errorRatePct >= 5)
    void raise('http_5xx_rate', 'critical', `Server errors at ${m5.errorRatePct}% over 5 minutes`, { requests: m5.requests, serverErrors: m5.serverErrors, failing: snapshot().failing.slice(0, 5) });
  if (m5.requests >= 20 && (m5.p95Ms ?? 0) >= 2500)
    void raise('http_latency_p95', 'warning', `Slow responses: p95 ≥ ${m5.p95Ms} ms over 5 minutes`, { requests: m5.requests, slowest: snapshot().slowest.slice(0, 5) });
  if (m5.unauthorized >= 150)
    void raise('auth_failures', 'warning', `${m5.unauthorized} rejected sign-ins / tokens in 5 minutes (possible credential stuffing)`, {});
  if (m5.rateLimited >= 300)
    void raise('rate_limited', 'warning', `${m5.rateLimited} requests rate-limited in 5 minutes`, {});
  if ((m10.events.sms_failed ?? 0) >= 3)
    void raise('sms_failed', 'critical', `${m10.events.sms_failed} SMS failed on every provider in 10 minutes (sign-in codes not arriving)`, {});
  if ((m10.events.webhook_bad_signature ?? 0) >= 5)
    void raise('webhook_bad_signature', 'warning', `${m10.events.webhook_bad_signature} Paystack webhooks with a bad signature in 10 minutes`, {});
  const failed = [...jobs].filter(([, s]) => s.lastError && s.lastFinishedAt && Date.parse(s.lastFinishedAt) > Date.now() - 10 * 60_000);
  if (failed.length || (m10.events.job_failed ?? 0) > 0)
    void raise('jobs_failing', 'warning', `Scheduled jobs failing: ${failed.map(([n]) => n).join(', ') || `${m10.events.job_failed} step(s) failed`}`,
      { ...Object.fromEntries(failed.map(([n, s]) => [n, s.lastError])), failedSteps10m: m10.events.job_failed ?? 0 });
  const stuck = [...jobs].filter(([, s]) => s.running && s.lastStartedAt && Date.parse(s.lastStartedAt) < Date.now() - 30 * 60_000);
  if (stuck.length) void raise('jobs_stuck', 'warning', `Scheduled jobs running for over 30 minutes: ${stuck.map(([n]) => n).join(', ')}`, {});
  const rss = process.memoryUsage().rss / 1048576;
  if (rss >= env.ALERT_MEMORY_MB) void raise('memory', 'warning', `Memory at ${Math.round(rss)} MB (limit set to ${env.ALERT_MEMORY_MB} MB)`, {});
  const lag = loop.percentile(99) / 1e6;
  if (lag >= 500) void raise('event_loop_lag', 'warning', `Event loop p99 delay ${Math.round(lag)} ms (CPU-bound work is blocking requests)`, {});
  loop.reset();
}

let timer: NodeJS.Timeout | null = null;
export function startMonitoring() {
  if (timer) return;
  timer = setInterval(evaluateAlerts, 60_000);
  timer.unref();
  if (!alertEmails().length && !env.ALERT_WEBHOOK_URL) logger.warn('No ALERT_EMAILS or ALERT_WEBHOOK_URL set: alerts only go to the logs');
}

/** For tests. */
export function _resetMonitor() { buckets.length = 0; jobs.clear(); alertLog.length = 0; lastSent.clear(); }
