// Agent OS rules (services/agentOS.ts, migration 052): pure functions, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentGate, authorityValid, availability, commissionTotal, computeAgentLevel, duplicateScore, listingQuality, requirementScore, splitAmounts } from '../src/services/agentOS.ts';

const DAY = 864e5;
test('availability: fresh → due soon → overdue at 30 days → pause due at 44', () => {
  const at = (d: number) => ({ last_confirmed_at: new Date(Date.now() - d * DAY).toISOString() });
  assert.equal(availability(at(5)).state, 'fresh');
  assert.equal(availability(at(28)).state, 'due_soon');
  assert.equal(availability(at(31)).state, 'overdue');
  assert.equal(availability(at(45)).state, 'pause_due');
  assert.equal(availability({ ...at(1), availability_paused_at: new Date().toISOString() }).state, 'paused');
});
test('authority: identity is not authority; expired authority is invalid', () => {
  assert.equal(authorityValid({ authority_status: 'none' }), false);
  assert.equal(authorityValid({ authority_status: 'rejected' }), false);
  assert.equal(authorityValid({ authority_status: 'reviewed' }), true);
  assert.equal(authorityValid({ authority_status: 'reviewed', authority_expires_on: '2000-01-01' }), false);
});
test('permission gate: suspended, under review, identity', () => {
  assert.equal(agentGate({ nin_verified: true }, { account_status: 'active' }, { identity: true }).ok, true);
  assert.equal((agentGate({ nin_verified: true }, { account_status: 'suspended' }) as any).code, 'ACCOUNT_SUSPENDED');
  assert.equal((agentGate({ nin_verified: false }, null, { identity: true }) as any).code, 'VERIFICATION_REQUIRED');
});
test('commission: 10% of ₦5m rent = ₦500k split 70/20/10 exactly', () => {
  const total = commissionTotal('pct_rent', 500_000_000, 10);
  assert.equal(total, 50_000_000);
  const s = splitAmounts(total, [{ beneficiaryId: 'a', role: 'lead_agent', pct: 70 }, { beneficiaryId: 'b', role: 'co_agent', pct: 20 }, { beneficiaryId: 'c', role: 'agency', pct: 10 }]);
  assert.deepEqual(s.map((x) => x.amountKobo), [35_000_000, 10_000_000, 5_000_000]);
  // Rounding: parts always add up to the whole.
  const odd = splitAmounts(100_001, [{ beneficiaryId: 'a', role: 'lead_agent', pct: 33.33 }, { beneficiaryId: 'b', role: 'co_agent', pct: 33.33 }, { beneficiaryId: 'c', role: 'agency', pct: 33.34 }]);
  assert.equal(odd.reduce((t, x) => t + x.amountKobo, 0), 100_001);
  assert.throws(() => splitAmounts(1000, [{ beneficiaryId: 'a', role: 'lead_agent', pct: 90 }]));
  assert.equal(commissionTotal('fixed', 500_000_000, null, 25_000_000), 25_000_000);
});
test('levels are earned: verification first, few reviews can’t beat a record', () => {
  const s = { verified: true, completedDeals: 0, ratingAvg: 0, ratingCount: 0, disputes: 0, attendanceRate: null, confirmRate: null, responseMinutes: null, professional: false };
  assert.equal(computeAgentLevel({ ...s, verified: false, completedDeals: 50, ratingAvg: 5, ratingCount: 50 }), 'none');
  assert.equal(computeAgentLevel(s), 'bronze');
  assert.equal(computeAgentLevel({ ...s, ratingCount: 3, ratingAvg: 4.2 }), 'silver');
  assert.equal(computeAgentLevel({ ...s, completedDeals: 2, ratingCount: 2, ratingAvg: 5 }), 'bronze');
  assert.equal(computeAgentLevel({ ...s, completedDeals: 12, ratingCount: 12, ratingAvg: 4.6, attendanceRate: 0.95, confirmRate: 0.9 }), 'gold');
  assert.equal(computeAgentLevel({ ...s, completedDeals: 12, ratingCount: 12, ratingAvg: 4.6, attendanceRate: 0.7, confirmRate: 0.9 }), 'silver', 'missed inspections block gold');
  assert.equal(computeAgentLevel({ ...s, completedDeals: 40, ratingCount: 40, ratingAvg: 4.8, attendanceRate: 0.95, confirmRate: 0.9, responseMinutes: 30, professional: true }), 'elite');
});
test('duplicates: same address + location + landlord flags high; different place does not', () => {
  const a = { address: '12 Admiralty Way, Lekki Phase 1', lat: 6.4474, lng: 3.4729, owner_phone: '+2348031112222', property_type: 'apartment', bedrooms: 3, listed_in: 'for-rent', description: 'Lovely 3 bedroom flat' };
  assert.ok(duplicateScore(a, { ...a, owner_phone: '08031112222' }).score >= 80);
  assert.ok(duplicateScore(a, { ...a, address: '4 Herbert Macaulay Way, Yaba', lat: 6.5, lng: 3.38, owner_phone: '0809', description: 'Office' }).score < 60);
});
test('requirement matching: hard filters exclude, good fits score higher', () => {
  const r = { listed_in: 'for-rent', areas: ['Lekki Phase 1'], min_bedrooms: 3, max_price_kobo: 800_000_000, must_have: ['parking'] };
  const p = { listed_in: 'for-rent', area: 'Lekki Phase 1', bedrooms: 3, price_kobo: 750_000_000, parking: true, amenities: [] };
  assert.ok((requirementScore(r, p) ?? 0) >= 90);
  assert.equal(requirementScore(r, { ...p, area: 'Ikeja' }), null);
  assert.equal(requirementScore(r, { ...p, bedrooms: 2 }), null);
  assert.equal(requirementScore(r, { ...p, price_kobo: 1_000_000_000 }), null);
  assert.ok((requirementScore(r, { ...p, parking: false })! ) < requirementScore(r, p)!);
});
test('listing quality explains what is missing', () => {
  const q = listingQuality({ price_kobo: 0, description: 'short', authority_status: 'none' }, 1);
  assert.ok(q.score < 40 && q.tips.some((t) => /price/i.test(t)) && q.tips.some((t) => /authority/i.test(t)));
  const good = listingQuality({ price_kobo: 1, description: 'x'.repeat(150), lat: 6, lng: 3, agency_fee_kobo: 1, authority_status: 'reviewed', last_confirmed_at: new Date().toISOString(), video_urls: ['v'], available_from: '2026-12-10' }, 6);
  assert.equal(good.score, 100);
});
