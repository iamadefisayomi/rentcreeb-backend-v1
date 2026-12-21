/** Which payments staff can refund, and how (offline): npx tsx --test tests/payment-actions.test.ts */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refundRoute } from '../src/routes/admin/paymentActions';
import { managerMay } from '../src/routes/admin/access';

test('money RentCreeb keeps goes back to the card or the wallet', () => {
  for (const purpose of ['subscription', 'nin_verification', 'promotion'])
    for (const to of ['card', 'wallet'] as const) assert.deepEqual(refundRoute(purpose, to, null), { ok: true, via: 'direct' });
});

test('a wallet top-up only goes back to the card (after leaving the wallet)', () => {
  assert.deepEqual(refundRoute('wallet_topup', 'card', null), { ok: true, via: 'topup' });
  assert.equal(refundRoute('wallet_topup', 'wallet', null).ok, false);
});

test('escrowed money is refunded only while it is still held', () => {
  assert.deepEqual(refundRoute('inspection', 'card', 'held'), { ok: true, via: 'escrow' });
  assert.deepEqual(refundRoute('job_escrow', 'wallet', 'held'), { ok: true, via: 'escrow' });
  for (const s of ['released', 'refunded', null]) assert.equal(refundRoute('inspection', 'card', s).ok, false, String(s));
});

test('money passed on to someone else is refunded from its own page', () => {
  for (const purpose of ['rent', 'rentsave', 'shortlet', 'utility', 'bill', 'commission', 'dev_reservation', 'dev_installment', 'cotenancy', 'job_topup'])
    assert.equal(refundRoute(purpose, 'card', null).ok, false, purpose);
});

test('admin managers cannot refund or invalidate', () => {
  const id = '3f2b1c9e-0000-4000-8000-000000000001';
  assert.equal(managerMay('POST', `/payments/${id}/refund`), false);
  assert.equal(managerMay('POST', `/payments/${id}/invalidate`), false);
});
