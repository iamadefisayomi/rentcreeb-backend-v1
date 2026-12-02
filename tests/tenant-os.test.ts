// Tenant OS rules (services/tenantOS.ts, migration 053): pure functions, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { affordability, leaseReminderDue, moveInCost, profileCompleteness, recommendScore, reconcile, tenantLevel } from '../src/services/tenantOS.ts';

test('move-in cost: the spec example adds up to ₦2.7m and keeps every fee separate', () => {
  const c = moveInCost({ price_kobo: 200_000_000, price_period: 'year', agency_fee_kobo: 20_000_000, legal_fee_kobo: 10_000_000, caution_fee_kobo: 15_000_000, service_charge_kobo: 25_000_000 });
  assert.equal(c.totalKobo, 270_000_000);
  assert.deepEqual(c.lines.map((l) => l.key), ['rent', 'agency', 'legal', 'caution', 'service']);
  assert.equal(c.unknown.length, 0);
  assert.equal(c.lines.find((l) => l.key === 'caution')!.refundable, true);
});
test('move-in cost: unstated fees are flagged, not assumed to be zero', () => {
  const c = moveInCost({ price_kobo: 100_000_000, agency_fee_kobo: 0 });
  assert.equal(c.totalKobo, 100_000_000);
  assert.deepEqual(c.unknown, ['Legal fee', 'Caution deposit', 'Service charge']);
  assert.match(c.note, /Ask before you pay/);
});
test('verification levels: identity ≠ reliability; trusted needs a real record', () => {
  const base = { phoneOrEmail: true, identity: false, profileComplete: true, verifiedTenancy: true, onTimePayments: 12, latePayments: 0, unpaidKobo: 0, monthsRented: 24, openUpheldIssues: 0 };
  assert.equal(tenantLevel(base), 'basic', 'no identity → basic, whatever the history');
  assert.equal(tenantLevel({ ...base, identity: true, verifiedTenancy: false, profileComplete: false }), 'identity');
  assert.equal(tenantLevel({ ...base, identity: true, verifiedTenancy: false }), 'profile');
  assert.equal(tenantLevel({ ...base, identity: true, onTimePayments: 2, monthsRented: 3 }), 'rental');
  assert.equal(tenantLevel({ ...base, identity: true }), 'trusted');
  assert.equal(tenantLevel({ ...base, identity: true, unpaidKobo: 1 }), 'rental', 'an unpaid balance blocks trusted');
  assert.equal(tenantLevel({ ...base, identity: true, latePayments: 1 }), 'trusted', 'one late payment in 12 does not');
  assert.equal(tenantLevel({ ...base, identity: true, latePayments: 5 }), 'rental');
});
test('profile completeness lists what is missing', () => {
  const p = profileCompleteness({ occupation: 'Engineer', employment_type: 'employed' }, { first_name: 'Ada', last_name: 'Obi', phone: '+234' });
  assert.equal(p.complete, false);
  assert.ok(p.missing.includes('Household size') && p.missing.includes('Emergency contact'));
  const full = profileCompleteness({ occupation: 'x', employment_type: 'employed', household_size: 2, move_in_date: '2027-01-01', current_address: 'x', emergency_name: 'x', emergency_phone: 'x' }, { first_name: 'A', last_name: 'B', phone: '1' });
  assert.equal(full.percent, 100);
});
test('lease reminders: each mark once; a late start sends only the nearest mark', () => {
  const t = (end: number, sent: number[] = []) => ({ lease_end: new Date(Date.UTC(2027, 0, 1) + end * 864e5).toISOString().slice(0, 10), lease_reminders_sent: sent, status: 'active' });
  const today = new Date(Date.UTC(2027, 0, 1));
  assert.equal(leaseReminderDue(t(120), today), null);
  assert.equal(leaseReminderDue(t(90), today), 90);
  assert.equal(leaseReminderDue(t(85, [90]), today), null);
  assert.equal(leaseReminderDue(t(60, [90]), today), 60);
  assert.equal(leaseReminderDue(t(10), today), 14, 'joined late: one reminder, not five');
  assert.equal(leaseReminderDue(t(-1), today), null);
  assert.equal(leaseReminderDue({ ...t(30), status: 'ended' }, today), null);
  assert.equal(leaseReminderDue({ ...t(45), lease_reminder_days: [45, 10] }, today), 45, 'custom schedule');
});
test('deposit reconciliation: reasons and amounts required; never more than the deposit', () => {
  assert.deepEqual(reconcile(150_000_00, [{ reason: 'Broken window', amountKobo: 30_000_00 }]), { deductionsKobo: 30_000_00, refundKobo: 120_000_00 });
  assert.throws(() => reconcile(100, [{ reason: 'x', amountKobo: 10 }]), /reason/);
  assert.throws(() => reconcile(100, [{ reason: 'Paint', amountKobo: 0 }]), /amount/);
  assert.throws(() => reconcile(100, [{ reason: 'Paint', amountKobo: 101 }]), /more than the deposit/);
  assert.deepEqual(reconcile(100, []), { deductionsKobo: 0, refundKobo: 100 });
});
test('affordability: plain arithmetic with a disclaimer', () => {
  const a = affordability({ monthlyIncomeKobo: 1_000_000_00, annualRentKobo: 2_400_000_00, moveInTotalKobo: 2_700_000_00, savedKobo: 300_000_00, monthsUntilDue: 12 });
  assert.equal(a.rentShareOfIncomePct, 20);
  assert.equal(a.comfortable, true);
  assert.equal(a.shortfallKobo, 2_400_000_00);
  assert.equal(a.monthlySavingNeededKobo, 200_000_00);
  assert.match(a.note, /isn’t financial advice/);
});
test('recommendations respect budget, areas and dismissed listings', () => {
  const prefs = { budgetMaxKobo: 300_000_000, areas: ['Lekki'], bedrooms: 2, rejected: ['x'] };
  const fit = recommendScore({ id: 'a', price_kobo: 280_000_000, area: 'Lekki Phase 1', bedrooms: 2 }, prefs);
  const far = recommendScore({ id: 'b', price_kobo: 280_000_000, area: 'Ikeja', bedrooms: 2 }, prefs);
  assert.ok(fit > far);
  assert.equal(recommendScore({ id: 'c', price_kobo: 500_000_000, area: 'Lekki' }, prefs), -1, 'over budget');
  assert.equal(recommendScore({ id: 'x', price_kobo: 1, area: 'Lekki' }, prefs), -1, 'dismissed');
});
