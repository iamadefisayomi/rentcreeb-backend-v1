/** Fees & commissions rules (offline: no database): npx tsx --test tests/fees.test.ts */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FEE_DEFS, cleanFee, describeFee, feeOn, isFeeKey, readSaved, renderDefaults } from '../src/services/fees';
import { jobFeeOn } from '../src/services/jobFees';
import { feeFor } from '../src/services/utilities';
import { managerMay } from '../src/routes/admin/access';

test('every fee has a default inside its limits, of a type it allows', () => {
  const d = renderDefaults();
  for (const f of FEE_DEFS) {
    const x = d[f.key];
    assert.ok(f.modes.includes(x.mode), f.key);
    assert.ok(x.value >= 0 && x.value <= (x.mode === 'pct' ? f.pctMax : f.flatMaxKobo), `${f.key} default outside its limits`);
  }
  assert.deepEqual(d.rentCollection, { mode: 'pct', value: 0 }, 'rent collection fee starts off');
});

test('a fee is a percentage or a flat amount; flat fees taken from money never exceed it', () => {
  assert.equal(feeOn({ mode: 'pct', value: 10 }, 500_000), 50_000);
  assert.equal(feeOn({ mode: 'flat', value: 200_000 }, 500_000), 200_000);
  assert.equal(feeOn({ mode: 'flat', value: 200_000 }, 150_000), 150_000, 'capped at the amount');
  assert.equal(feeOn({ mode: 'flat', value: 200_000 }, 150_000, false), 200_000, 'add-on fees are not capped');
  assert.equal(describeFee('shortletHost', { mode: 'pct', value: 12 }), '12% of the stay');
  assert.equal(describeFee('shortletHost', { mode: 'flat', value: 500_000 }), '₦5,000 per booking');
});

test('values are checked against limits; SMS can only be flat; old saves still read', () => {
  assert.deepEqual(cleanFee('artisanJob', { mode: 'pct', value: 50 }), { mode: 'pct', value: 30 });
  assert.deepEqual(cleanFee('artisanJob', { mode: 'flat', value: 250_000 }), { mode: 'flat', value: 250_000 });
  assert.equal(cleanFee('smsPrice', { mode: 'pct', value: 5 }), null);
  assert.equal(cleanFee('inspection', 'x'), null);
  assert.equal(isFeeKey('inspection'), true);
  assert.equal(isFeeKey('vat'), false);
  // Saved by the first version of the page: plain numbers under the old names.
  assert.deepEqual(readSaved({ developerPct: 2, utilityFeeKobo: 10_000 }), { developer: { mode: 'pct', value: 2 }, utility: { mode: 'flat', value: 10_000 } });
  assert.deepEqual(readSaved({ developerPct: 2, developer: { mode: 'flat', value: 5000 } }).developer, { mode: 'flat', value: 5000 }, 'a new save wins');
});

test('the fee passed in is the fee charged', () => {
  assert.equal(jobFeeOn(5_000_000, 0, 10), 500_000, '10% of ₦50,000 labour');
  assert.equal(jobFeeOn(6_200_000, 1_200_000, { mode: 'pct', value: 5 }), 250_000, 'materials are never charged');
  assert.equal(jobFeeOn(6_200_000, 1_200_000, { mode: 'flat', value: 300_000 }), 300_000);
  assert.equal(feeFor('electricity', { mode: 'flat', value: 10_000 }, 500_000), 10_000);
  assert.equal(feeFor('electricity', { mode: 'pct', value: 1 }, 500_000), 5_000);
  assert.equal(feeFor('airtime', { mode: 'flat', value: 10_000 }, 500_000), 0, 'airtime is always free');
});

test('fee editing is admin-only', () => {
  assert.equal(managerMay('PUT', '/fees'), false);
  assert.equal(managerMay('GET', '/fees'), false);
});
