// Property OS + Developer OS money rules (services/propertyOS.ts, services/devOS.ts, migration 054): pure functions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { managementFee, noi, statementTotals } from '../src/services/propertyOS.ts';
import { planFromPercents, validatePlan } from '../src/services/devOS.ts';

test('management fee structures', () => {
  assert.equal(managementFee({ fee_type: 'pct_collected', fee_value: 5 }, { collectedKobo: 500_000_000 }), 25_000_000, '5% of ₦5m collected = ₦250k');
  assert.equal(managementFee({ fee_type: 'pct_due', fee_value: 5 }, { collectedKobo: 100, dueKobo: 400_000_000 }), 20_000_000, 'on rent due, not collected');
  assert.equal(managementFee({ fee_type: 'fixed_monthly', fee_value: 2_500_000 }, { collectedKobo: 0, months: 3 }), 7_500_000);
  assert.equal(managementFee({ fee_type: 'per_unit', fee_value: 500_000 }, { collectedKobo: 0, occupiedUnits: 4 }), 2_000_000, '₦5k × 4 occupied units');
  assert.equal(managementFee({ fee_type: 'none', fee_value: 9 }, { collectedKobo: 1_000 }), 0);
  assert.equal(managementFee(null, { collectedKobo: 1_000 }), 0);
});
test('owner statement: the spec example nets ₦4.4m and never counts unpaid rent as income', () => {
  const t = statementTotals({ rentDueKobo: 600_000_000, rentCollectedKobo: 500_000_000, otherIncomeKobo: 0, operatingExpensesKobo: 25_000_000 + 10_000_000, otherExpensesKobo: 0, managementFeeKobo: 25_000_000, agentCommissionKobo: 0 });
  assert.equal(t.netPayableKobo, 440_000_000);
  assert.equal(t.outstandingKobo, 100_000_000);
  assert.match(t.note, /not counted as income/);
});
test('NOI keeps capital, financing and tax out of operating expenses', () => {
  const x = noi({ income: 1_000, operating: 300, capital: 200, financing: 100, tax: 50 });
  assert.equal(x.noiKobo, 700);
  assert.equal(x.cashFlowKobo, 350);
});
test('payment plans must add up to the contract exactly', () => {
  assert.throws(() => validatePlan(1_000, [{ label: 'A', dueOn: '2027-01-01', amountKobo: 900 }]), /adds up/);
  assert.throws(() => validatePlan(1_000, []), /at least one/);
  const ok = validatePlan(1_000, [{ label: 'B', dueOn: '2027-02-01', amountKobo: 400 }, { label: 'A', dueOn: '2027-01-01', amountKobo: 600 }]);
  assert.equal(ok[0].label, 'A', 'sorted by due date');
});
test('plan template: ₦60m with 30% deposit, 6 instalments, 10% final', () => {
  const p = planFromPercents(6_000_000_000, { depositPct: 30, finalPct: 10, instalments: 6, firstDue: '2027-01-01', everyMonths: 1 });
  assert.equal(p[0].amountKobo, 1_800_000_000);
  assert.equal(p[p.length - 1].amountKobo, 600_000_000);
  assert.equal(p.length, 8);
  assert.equal(p.reduce((s, x) => s + x.amountKobo, 0), 6_000_000_000, 'rounding never loses a kobo');
  assert.doesNotThrow(() => validatePlan(6_000_000_000, p));
  const odd = planFromPercents(1_000_001, { depositPct: 33, finalPct: 0, instalments: 7, firstDue: '2027-01-01', everyMonths: 2 });
  assert.equal(odd.reduce((s, x) => s + x.amountKobo, 0), 1_000_001);
});
