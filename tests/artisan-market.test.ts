// Artisan marketplace rules (services/artisanMarket.ts, migration 051): pure functions, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canQuote, computeLevel, isHighRisk, matchScore, resolveCategory, type Category } from '../src/services/artisanMarket.ts';
import { lineTotal } from '../src/services/artisanDocs.ts';
import { jobFeeOn } from '../src/services/jobFees.ts';

const C = (code: string, name: string, high = false, parent: string | null = null): Category => ({ code, parent_code: parent, name, high_risk: high, sort_order: 0, active: true });
const rows: Category[] = [
  C('plumbing', 'Plumbing'), C('plumbing.leaks', 'Leak detection', false, 'plumbing'),
  C('electrical', 'Electrical', true), C('electrical.wiring', 'Wiring', true, 'electrical'), C('electrical.sockets', 'Sockets and switches', false, 'electrical'),
  C('cleaning', 'Cleaning'),
];
const user = { id: 'a1', nin_verified: true };
const ap = { review_status: 'approved', account_status: 'active', professional_status: 'none', professional_categories: [] as string[], restricted_categories: [] as string[] };
const job = (x: any = {}) => ({ status: 'open', category: 'Plumbing', service_code: 'plumbing.leaks', ...x });

test('taxonomy: codes and free text resolve; high-risk follows the service', () => {
  assert.equal(resolveCategory(rows, 'Plumbing')?.code, 'plumbing');
  assert.equal(resolveCategory(rows, 'electrical.wiring')?.code, 'electrical.wiring');
  assert.equal(isHighRisk(rows, 'electrical.wiring'), true);
  assert.equal(isHighRisk(rows, 'electrical.sockets'), false, 'socket work is everyday work');
  assert.equal(isHighRisk(rows, null, 'Cleaning'), false);
});

test('permission: every condition must pass, in order', () => {
  assert.equal(canQuote(user, ap, job(), rows).ok, true);
  assert.equal((canQuote({ ...user, nin_verified: false }, ap, job(), rows) as any).code, 'VERIFICATION_REQUIRED');
  assert.equal((canQuote(user, { ...ap, account_status: 'suspended' }, job(), rows) as any).code, 'ACCOUNT_SUSPENDED');
  assert.equal((canQuote(user, { ...ap, review_status: 'pending' }, job(), rows) as any).code, 'ARTISAN_NOT_APPROVED');
  assert.equal((canQuote(user, { ...ap, restricted_categories: ['plumbing'] }, job(), rows) as any).code, 'CATEGORY_RESTRICTED');
  assert.equal((canQuote(user, ap, job({ status: 'assigned' }), rows) as any).code, 'BAD_STATE');
  assert.equal((canQuote(user, ap, job({ invited_artisan_id: 'someone-else' }), rows) as any).code, 'NOT_INVITED');
  assert.equal(canQuote(user, ap, job({ invited_artisan_id: 'a1' }), rows).ok, true);
});

test('high-risk work needs professional verification for that service; a paid plan never bypasses it', () => {
  const wiring = job({ category: 'Electrical', service_code: 'electrical.wiring' });
  assert.equal((canQuote(user, ap, wiring, rows) as any).code, 'PROFESSIONAL_VERIFICATION_REQUIRED');
  assert.equal((canQuote(user, { ...ap, professional_status: 'verified', professional_categories: ['plumbing'] }, wiring, rows) as any).code, 'PROFESSIONAL_VERIFICATION_REQUIRED', 'cleared for another trade only');
  assert.equal(canQuote(user, { ...ap, professional_status: 'verified', professional_categories: ['electrical'] }, wiring, rows).ok, true, 'main category clears its services');
  assert.equal(canQuote(user, ap, job({ category: 'Electrical', service_code: 'electrical.sockets' }), rows).ok, true, 'everyday electrical work stays open');
});

test('levels are earned, and a few great reviews never beat a long record', () => {
  const base = { completed: 0, ratingAvg: 0, ratingCount: 0, disputes: 0, cancellations: 0, responseMinutes: 30, professional: false };
  assert.equal(computeLevel(base), 'none');
  assert.equal(computeLevel({ ...base, completed: 2, ratingAvg: 5, ratingCount: 2 }), 'bronze', 'two 5★ reviews = still bronze');
  assert.equal(computeLevel({ ...base, completed: 12, ratingAvg: 4.2, ratingCount: 8 }), 'silver');
  assert.equal(computeLevel({ ...base, completed: 45, ratingAvg: 4.6, ratingCount: 25, disputes: 1 }), 'gold');
  assert.equal(computeLevel({ ...base, completed: 45, ratingAvg: 4.6, ratingCount: 25, disputes: 5 }), 'silver', 'too many disputes for gold');
  assert.equal(computeLevel({ ...base, completed: 150, ratingAvg: 4.8, ratingCount: 60, disputes: 1 }), 'gold', 'elite needs professional verification');
  assert.equal(computeLevel({ ...base, completed: 150, ratingAvg: 4.8, ratingCount: 60, disputes: 1, professional: true }), 'elite');
});

test('matching: wrong trade, out of area, unavailable and uncleared high-risk are excluded; better fit scores higher', () => {
  const pro = { user_id: 'p', review_status: 'approved', account_status: 'active', categories: ['plumbing'], service_areas: ['Yaba'], available: true, level: 'silver', avg_response_minutes: 30 };
  const j = { category: 'Plumbing', service_code: 'plumbing.leaks', title: 'Leaking sink', area: 'Yaba' };
  const s = matchScore(pro, j, rows);
  assert.ok(s != null && s > 50, `good fit scores well (${s})`);
  assert.equal(matchScore({ ...pro, categories: ['cleaning'], skill_category: 'Cleaning' }, j, rows), null, 'wrong trade');
  assert.equal(matchScore({ ...pro, service_areas: ['Ikoyi'] }, j, rows), null, 'outside coverage');
  assert.ok(matchScore({ ...pro, service_areas: ['Ikoyi'], travel_outside: true }, j, rows) != null, 'willing to travel');
  assert.equal(matchScore({ ...pro, available: false }, j, rows), null, 'unavailable');
  assert.equal(matchScore({ ...pro, categories: ['electrical'] }, { ...j, category: 'Electrical', service_code: 'electrical.wiring' }, rows), null, 'not cleared for wiring');
  const slow = matchScore({ ...pro, level: 'none', avg_response_minutes: 3000 }, j, rows)!;
  assert.ok(s! > slow, 'record and response speed count');
  assert.ok(matchScore(pro, j, rows, { activeJobs: 0 })! > matchScore(pro, j, rows, { activeJobs: 4 })!, 'lighter workload ranks higher');
  // Distance with coordinates
  const near = matchScore({ ...pro, base_lat: 6.5, base_lng: 3.37, max_travel_km: 15 }, { ...j, lat: 6.51, lng: 3.38 }, rows);
  const far = matchScore({ ...pro, base_lat: 6.5, base_lng: 3.37, max_travel_km: 15 }, { ...j, lat: 6.9, lng: 3.9 }, rows);
  assert.ok(near != null && far == null, 'beyond max travel distance is excluded');
});

test('quotes: discounts subtract; commission skips materials and equipment', () => {
  const lines = [{ item: 'Labour', amountKobo: 2500000, kind: 'labour' }, { item: 'Pipes', amountKobo: 1200000, kind: 'materials' }, { item: 'Transport', amountKobo: 300000, kind: 'transport' }, { item: 'Loyalty', amountKobo: 200000, kind: 'discount' }];
  assert.equal(lineTotal(lines), 3800000);
  // ₦50,000 labour job → ₦4,000 (8%); materials never charged.
  assert.equal(jobFeeOn(5000000, 0), 400000);
  assert.equal(jobFeeOn(6200000, 1200000), 400000);
});
