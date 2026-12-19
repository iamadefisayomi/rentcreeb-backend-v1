/** Payment attack tests (offline: no Paystack, no database): npx tsx --test tests/payments.test.ts */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import './helpers/fake-paystack-key';
import { paystack } from '../src/lib/paystack';
import { gatewayRecord, scoreRisk, REVIEW_AT } from '../src/services/paymentRisk';
import { isWebUrl } from '../src/lib/webAuth';

const sign = (body: string, key = process.env.PAYSTACK_SECRET_KEY!) => createHmac('sha512', key).update(body).digest('hex');
const body = JSON.stringify({ event: 'charge.success', data: { reference: 'RC_RENT_abc', amount: 5_000_000 } });

test('webhook: only Paystack (holding the secret key) can sign a call', () => {
  assert.equal(paystack.validWebhook(Buffer.from(body), sign(body)), true);
  assert.equal(paystack.validWebhook(Buffer.from(body), sign(body, 'sk_live_attacker_guess')), false, 'signed with another key');
  assert.equal(paystack.validWebhook(Buffer.from(body), undefined), false, 'no signature');
  assert.equal(paystack.validWebhook(undefined, sign(body)), false, 'no body');
  assert.equal(paystack.validWebhook(Buffer.from(body), ''), false, 'empty signature');
  assert.equal(paystack.validWebhook(Buffer.from(body), sign(body).slice(0, 64)), false, 'truncated signature');
  assert.equal(paystack.validWebhook(Buffer.from(body), sign(body).toUpperCase()), false, 'case-changed signature');
});
test('webhook: a signed call cannot be edited (amount raised, reference swapped, whitespace added)', () => {
  const sig = sign(body);
  for (const forged of [body.replace('5000000', '500000000'), body.replace('RC_RENT_abc', 'RC_RENT_xyz'), body + ' ', ` ${body}`]) {
    assert.equal(paystack.validWebhook(Buffer.from(forged), sig), false, forged);
  }
});

test('stored card details never include the reusable authorization code or Paystack signature', () => {
  const g = gatewayRecord({ status: 'success', amount: 1, reference: 'r', channel: 'card', currency: 'NGN', ip_address: '102.89.1.1', fees: 150,
    authorization: { authorization_code: 'AUTH_secret', signature: 'SIG_secret', bin: '408408', last4: '4081', exp_month: '12', exp_year: '2030', card_type: 'visa ', bank: 'TEST BANK', country_code: 'NG' },
    customer: { email: 'a@b.co' } });
  const text = JSON.stringify(g);
  assert.ok(!text.includes('AUTH_secret') && !text.includes('SIG_secret'));
  assert.equal(g.last4, '4081'); assert.equal(g.cardType, 'visa'); assert.equal(g.ip, '102.89.1.1');
  assert.match(String(g.cardFp), /^[0-9a-f]{32}$/);
  assert.ok(!text.includes('4084084081'), 'no reconstructable card number');
});

const base = { amountKobo: 50_000_00, gateway: gatewayRecord({ status: 'success', amount: 1, reference: 'r', channel: 'card', currency: 'NGN', authorization: { country_code: 'NG', bin: '1', last4: '2' } }),
  userEmail: 'a@b.co', accountAgeHours: 24 * 90, failedLast24h: 0, cardsLast7d: 1, accountsOnCard7d: 0, paymentsLastHour: 1 };

test('an ordinary rent payment is not flagged', () => {
  assert.deepEqual(scoreRisk(base), { score: 0, flags: [] });
});
test('stolen-card patterns are flagged for review', () => {
  // card testing: many failures, then several cards
  assert.ok(scoreRisk({ ...base, failedLast24h: 8, cardsLast7d: 4 }).score >= REVIEW_AT);
  // one card behind several accounts (mule ring)
  assert.ok(scoreRisk({ ...base, accountsOnCard7d: 3 }).score >= REVIEW_AT);
  // brand-new account paying a large amount with a foreign card
  const r = scoreRisk({ ...base, amountKobo: 900_000_00, accountAgeHours: 2, gateway: { ...base.gateway, country: 'US' } });
  assert.ok(r.score >= REVIEW_AT); assert.ok(r.flags.includes('card_issued_abroad:US') && r.flags.includes('new_account_high_value'));
});
test('single mild signals are watched, not escalated', () => {
  assert.ok(scoreRisk({ ...base, gateway: { ...base.gateway, country: 'GH' } }).score < REVIEW_AT);
  assert.ok(scoreRisk({ ...base, amountKobo: 6_000_000_00 }).score < REVIEW_AT);
  assert.ok(scoreRisk({ ...base, gateway: { ...base.gateway, customerEmail: 'other@x.co' } }).score < REVIEW_AT);
});
test('scores are capped at 100', () => {
  assert.equal(scoreRisk({ ...base, amountKobo: 30_000_000_00, accountAgeHours: 0.1, failedLast24h: 9, cardsLast7d: 9, accountsOnCard7d: 9, paymentsLastHour: 20, gateway: { ...base.gateway, country: 'RU', customerEmail: 'x@y.z' } }).score, 100);
});

test('Paystack can only send payers back to our own website (no phishing redirects)', () => {
  for (const bad of ['https://evil.example/pay', 'https://rentcreeb.com.evil.example/x', 'javascript:alert(1)', 'http://www.rentcreeb.com@evil.example/', 'not a url', 'rentcreeb://x'])
    assert.equal(isWebUrl(bad), false, bad);
  assert.equal(isWebUrl('https://www.rentcreeb.com/payment/complete'), true);
});
