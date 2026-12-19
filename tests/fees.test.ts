/** Fees & commissions rules (offline: no database): npx tsx --test tests/fees.test.ts */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FEE_DEFS, cleanFee, isFeeKey, renderDefaults } from '../src/services/fees';
import { jobFeeOn } from '../src/services/jobFees';
import { feeFor } from '../src/services/utilities';
import { managerMay } from '../src/routes/admin/access';

test('every fee has a Render default inside its limits', () => {
  const d = renderDefaults();
  for (const f of FEE_DEFS) {
    assert.ok(Number.isFinite(d[f.key]), f.key);
    assert.ok(d[f.key] >= 0 && d[f.key] <= f.max, `${f.key} default ${d[f.key]} outside 0..${f.max}`);
  }
  assert.equal(d.rentCollectionPct, 0, 'rent collection fee starts off');
});

test('values are clamped to each fee’s limits and unknown keys are refused', () => {
  assert.equal(cleanFee('artisanJobPct', 50), 30);
  assert.equal(cleanFee('artisanJobPct', -1), 0);
  assert.equal(cleanFee('artisanJobPct', 7.456), 7.46);
  assert.equal(cleanFee('smsPriceKobo', 450.6), 451);
  assert.equal(cleanFee('inspectionPct', 'x'), null);
  assert.equal(isFeeKey('inspectionPct'), true);
  assert.equal(isFeeKey('vatPct'), false);
});

test('the rate passed in is the rate charged', () => {
  assert.equal(jobFeeOn(5_000_000, 0, 10), 500_000, '10% of ₦50,000 labour');
  assert.equal(jobFeeOn(6_200_000, 1_200_000, 5), 250_000, 'materials are never charged');
  assert.equal(feeFor('electricity', 10_000), 10_000);
  assert.equal(feeFor('airtime', 10_000), 0, 'airtime is always free');
});

test('fee editing is admin-only', () => {
  assert.equal(managerMay('PUT', '/fees'), false);
  assert.equal(managerMay('GET', '/fees'), false);
});
