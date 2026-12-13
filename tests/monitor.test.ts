/** Monitoring (offline): npx tsx --test tests/monitor.test.ts */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { _resetMonitor, BOUNDS, metricsMiddleware, percentile, raise, recordEvent, routeOf, runJob, snapshot } from '../src/lib/monitor';

beforeEach(() => _resetMonitor());

/** Drives the middleware the way Express would: a request, then the response finishing with a status. */
function hit(method: string, url: string, status: number) {
  const res = Object.assign(new EventEmitter(), { statusCode: status });
  metricsMiddleware({ method, originalUrl: url, path: url.split('?')[0] } as any, res as any, () => {});
  res.emit('finish');
}

test('route keys never contain ids, references, tokens or emails', () => {
  assert.equal(routeOf('GET', '/api/v1/properties/690acb30-28d7-4edc-ab7f-ddfbd5ec2cbc'), 'GET /api/v1/properties/:id');
  assert.equal(routeOf('GET', '/api/v1/payments/verify/RC_INSPECTION_0a1b2c3d4e5f6a7b8c'), 'GET /api/v1/payments/verify/:key');
  assert.equal(routeOf('GET', '/mail/u/3f9a0c1d2e3f4a5b6c7d8e9f0a1b2c3d/one-click'), 'GET /mail/u/:key/one-click');
  assert.equal(routeOf('GET', '/api/v1/web/check?email=a@b.com'), 'GET /api/v1/web/check');
  assert.equal(routeOf('GET', '/api/v1/users/someone@example.com'), 'GET /api/v1/users/:key');
  assert.equal(routeOf('GET', '/api/v1/jobs/42/quotes'), 'GET /api/v1/jobs/:n/quotes');
  assert.equal(routeOf('POST', '/api/v1/auth/login'), 'POST /api/v1/auth/login');
});

test('counts requests, status classes and latency', () => {
  for (let i = 0; i < 18; i++) hit('GET', '/api/v1/properties', 200);
  hit('GET', '/api/v1/properties/690acb30-28d7-4edc-ab7f-ddfbd5ec2cbc', 500);
  hit('POST', '/api/v1/auth/login', 401);
  hit('GET', '/health', 200); // probes are not counted
  const s = snapshot();
  assert.equal(s.last5m.requests, 20);
  assert.equal(s.last5m.serverErrors, 1);
  assert.equal(s.last5m.unauthorized, 1);
  assert.equal(s.last5m.errorRatePct, 5);
  assert.ok(s.last5m.p95Ms != null && s.last5m.p95Ms <= 25);
  assert.deepEqual(s.failing.map((r) => r.route), ['GET /api/v1/properties/:id']);
  assert.equal(s.busiest[0].route, 'GET /api/v1/properties');
});

test('records business events', () => {
  recordEvent('sms_fallback_used'); recordEvent('sms_fallback_used'); recordEvent('payment_requery_settled');
  assert.deepEqual(snapshot().last60m.events, { sms_fallback_used: 2, payment_requery_settled: 1 });
});

test('a critical money event raises an alert at once', async () => {
  recordEvent('payment_mismatch', { reference: 'RC_X' });
  await new Promise((r) => setImmediate(r));
  const a = snapshot().alerts;
  assert.equal(a.length, 1);
  assert.equal(a[0].severity, 'critical');
  assert.equal(a[0].rule, 'event:payment_mismatch');
});

test('alerts are not repeated within the cooldown', async () => {
  await raise('demo', 'warning', 'one');
  await raise('demo', 'warning', 'two');
  await raise('other', 'warning', 'three');
  assert.deepEqual(snapshot().alerts.map((a) => a.message), ['three', 'one']);
});

test('jobs are timed, failures recorded, overlapping runs skipped', async () => {
  await runJob('ok', async () => {});
  await runJob('bad', async () => { throw new Error('boom'); });
  let release!: () => void;
  const slow = runJob('slow', () => new Promise<void>((r) => { release = r; }));
  let ranTwice = false;
  await runJob('slow', () => { ranTwice = true; });
  release(); await slow;
  const jobs = Object.fromEntries(snapshot().jobs.map((j) => [j.name, j]));
  assert.equal(jobs.ok.failures, 0);
  assert.equal(jobs.bad.failures, 1);
  assert.equal(jobs.bad.lastError, 'boom');
  assert.equal(jobs.slow.runs, 1);
  assert.equal(ranTwice, false);
  assert.equal(snapshot().last60m.events.job_failed, 1);
});

test('p95 is interpolated, not rounded up to a bucket edge (a 1.3 s p95 must not look like 2.5 s)', () => {
  // The load test's spread: most requests 200–1000 ms, the slowest 5% between 1 and 1.5 s.
  const hist = BOUNDS.map(() => 0);
  const put = (ms: number, n: number) => { hist[BOUNDS.findIndex((b) => ms <= b)] += n; };
  put(150, 300); put(700, 600); put(900, 50); put(1300, 50);
  const p95 = percentile(hist, 0.95)!;
  assert.ok(p95 >= 1000 && p95 <= 1500, `p95 ${p95}`);
  assert.ok(p95 < 2500, 'must stay under the alert threshold');
  assert.equal(percentile(BOUNDS.map(() => 0), 0.95), null);
});
