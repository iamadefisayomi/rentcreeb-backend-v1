/** Control centre feature switches (offline): npx tsx --test tests/controls.test.ts */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FEATURES, gateFor, hiddenSitePages, offMessage } from '../src/services/controls';
import { managerMay } from '../src/routes/admin/access';

const off = (k: string) => ({ [k]: { state: 'off' as const } });
const paused = (k: string) => ({ [k]: { state: 'paused' as const } });

test('everything passes when all switches are on', () => {
  for (const [m, p] of [['GET', '/shortlets'], ['POST', '/payments/x'], ['POST', '/auth/register'], ['POST', '/wallet/withdraw']]) assert.equal(gateFor({}, m, p), null);
});
test('off closes the whole area, reads included', () => {
  assert.deepEqual(gateFor(off('shortlets'), 'GET', '/shortlets/search'), { key: 'shortlets', state: 'off' });
  assert.deepEqual(gateFor(off('rentkeepa'), 'GET', '/rentkeepa'), { key: 'rentkeepa', state: 'off' });
  assert.deepEqual(gateFor(off('rentkeepa'), 'POST', '/rentsave/plans'), { key: 'rentkeepa', state: 'off' });
  assert.equal(gateFor(off('shortlets'), 'GET', '/shortletsX'), null); // prefix must end at a path boundary
});
test('paused keeps reads, refuses writes', () => {
  assert.equal(gateFor(paused('cotenancy'), 'GET', '/cotenancy/listings'), null);
  assert.ok(gateFor(paused('cotenancy'), 'POST', '/cotenancy/listings'));
  assert.equal(gateFor(paused('chat'), 'GET', '/conversations'), null);
  assert.ok(gateFor(paused('chat'), 'POST', '/conversations/abc/messages'));
});
test('kill switches only hit their own routes', () => {
  assert.ok(gateFor(off('signups'), 'POST', '/auth/register'));
  assert.ok(gateFor(off('signups'), 'POST', '/web/auth/register'));
  assert.equal(gateFor(off('signups'), 'POST', '/auth/login'), null);
  assert.ok(gateFor(off('withdrawals'), 'POST', '/wallet/withdraw'));
  assert.equal(gateFor(off('withdrawals'), 'GET', '/wallet'), null);
  assert.ok(gateFor(off('new_listings'), 'POST', '/properties'));
  assert.equal(gateFor(off('new_listings'), 'PATCH', '/properties/abc'), null);
});
test('admin, config and cron are never gated', () => {
  const all = Object.fromEntries(FEATURES.map((f) => [f.key, { state: 'off' as const }]));
  for (const p of ['/admin/controls', '/admin/users', '/config', '/cron/ping']) assert.equal(gateFor(all, 'POST', p), null, p);
});
test('website pages follow their feature', () => {
  const site = { announcement: null, waitlistPopup: true, hiddenPages: ['/careers'], contact: { email: null, phone: null, address: null }, socials: {} };
  assert.deepEqual(hiddenSitePages(off('shortlets'), site).sort(), ['/careers', '/stays']);
  assert.deepEqual(hiddenSitePages(paused('shortlets'), site), ['/careers']);
});
test('messages', () => {
  assert.match(offMessage('shortlets', 'off'), /Short stays is switched off/);
  assert.match(offMessage('shortlets', 'paused'), /paused/);
  assert.equal(offMessage('shortlets', 'off', ' Back at 6pm '), 'Back at 6pm');
});
test('the Control centre is full-admin only', () => {
  for (const [m, p] of [['GET', '/controls'], ['PUT', '/controls/features'], ['PUT', '/controls/app'], ['PUT', '/controls/website']]) assert.ok(!managerMay(m, p), `${m} ${p}`);
});
