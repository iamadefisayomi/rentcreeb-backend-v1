/** Zoho Meeting helpers (offline): npx tsx --test tests/zoho-meeting.test.ts */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkState, seal, unseal, zohoTime } from '../src/lib/zohoMeeting';
import { managerMay } from '../src/routes/admin/access';

test('start time is sent in Lagos time, in the format Zoho documents', () => {
  assert.equal(zohoTime('2026-06-19T18:00:00Z'), 'Jun 19, 2026 07:00 PM'); // Lagos is UTC+1
  assert.equal(zohoTime('2026-01-05T08:30:00Z'), 'Jan 05, 2026 09:30 AM');
});

test('the stored Zoho refresh token is encrypted and tamper-evident', () => {
  const s = seal('1000.refresh-token');
  assert.ok(!s.includes('refresh-token'));
  assert.equal(unseal(s), '1000.refresh-token');
  const parts = s.split('.');
  parts[2] = Buffer.from('forged').toString('base64url');
  assert.throws(() => unseal(parts.join('.')));
});

test('a connection state only works for the admin who started it', () => {
  assert.throws(() => checkState('nonsense', 'admin-1'));
  assert.throws(() => checkState(`admin-1.${Date.now()}.x.fakesig`, 'admin-1'));
});

test('managers can see whether Zoho Meeting is connected, but not connect or disconnect it', () => {
  assert.equal(managerMay('GET', '/integrations/zoho-meeting'), true);
  assert.equal(managerMay('POST', '/integrations/zoho-meeting/start'), false);
  assert.equal(managerMay('POST', '/integrations/zoho-meeting/finish'), false);
  assert.equal(managerMay('DELETE', '/integrations/zoho-meeting'), false);
});
