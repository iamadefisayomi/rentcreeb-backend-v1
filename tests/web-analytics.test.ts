// Website analytics (services/webAnalytics.ts, migration 056): pure functions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BATCH, BOT, channelOf, cleanPath, hostOf, parseUA, searchProps } from '../src/services/webAnalytics.ts';

test('user agents: device, browser, OS; bots dropped', () => {
  assert.deepEqual(parseUA('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1'), { device: 'mobile', browser: 'Safari', os: 'iOS' });
  assert.deepEqual(parseUA('Mozilla/5.0 (Linux; Android 13; SM-A145F) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36'), { device: 'mobile', browser: 'Chrome', os: 'Android' });
  assert.deepEqual(parseUA('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36 Edg/120.0'), { device: 'desktop', browser: 'Edge', os: 'Windows' });
  assert.equal(parseUA('Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X) Safari').device, 'tablet');
  for (const b of ['Googlebot/2.1', 'facebookexternalhit/1.1', 'WhatsApp/2.23', 'HeadlessChrome/120', 'curl/8.0', 'GPTBot/1.0', 'Chrome-Lighthouse'])
    assert.ok(BOT.test(b), b);
  assert.ok(!BOT.test('Mozilla/5.0 (Linux; Android 13) Chrome/120 Mobile Safari/537.36'));
});
test('channels: UTM medium first, then referrer', () => {
  assert.equal(channelOf(null), 'Direct');
  assert.equal(channelOf('google.com'), 'Organic search');
  assert.equal(channelOf('l.facebook.com'), 'Social');
  assert.equal(channelOf('nairaland.com'), 'Social');
  assert.equal(channelOf('mail.google.com'), 'Email');
  assert.equal(channelOf('propertypro.ng'), 'Referral');
  assert.equal(channelOf('google.com', 'google', 'cpc'), 'Paid');
  assert.equal(channelOf(null, 'newsletter', 'email'), 'Email');
  assert.equal(channelOf(null, 'instagram', null), 'Social');
  assert.equal(channelOf(null, 'flyer', null), 'Campaign');
});
test('referrers: own site and bad URLs ignored', () => {
  assert.equal(hostOf('https://www.google.com/search?q=flat'), 'google.com');
  assert.equal(hostOf('https://www.rentcreeb.com/for-rent'), null);
  assert.equal(hostOf('https://app.rentcreeb.com/x'), null);
  assert.equal(hostOf('not a url'), null);
});
test('paths: no tokens, emails or query strings', () => {
  assert.equal(cleanPath('/property/3-bed-lekki?ref=x#photos'), '/property/3-bed-lekki');
  assert.equal(cleanPath('/reset/password/new/eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9abc123'), '/reset/password/new/:token');
  assert.equal(cleanPath('/o/AbCdEfGhIjKlMnOpQrStUv1234567890'), '/o/:token');
  assert.equal(cleanPath('/agents/ada%40mail.com'), '/agents/:email');
  assert.equal(cleanPath('/developments/'), '/developments');
  assert.equal(cleanPath('/stays/3b8e7a1c-1d2e-4f5a-9b8c-7d6e5f4a3b2c'), '/stays/3b8e7a1c-1d2e-4f5a-9b8c-7d6e5f4a3b2c', 'record ids are fine (not personal)');
  assert.equal(cleanPath(''), '/');
});
test('search terms only, from a whitelist', () => {
  assert.deepEqual(searchProps({ q: ' Lekki ', token: 'secret', email: 'a@b.c', beds: '3' }), { q: 'Lekki', beds: '3' });
  assert.equal(searchProps({ token: 'x' }), null);
});
test('batches are bounded and typed', () => {
  const ok = { vid: crypto.randomUUID(), sid: crypto.randomUUID(), events: [{ type: 'pageview', path: '/' }] };
  assert.ok(BATCH.safeParse(ok).success);
  assert.ok(!BATCH.safeParse({ ...ok, events: [] }).success, 'empty batch');
  assert.ok(!BATCH.safeParse({ ...ok, events: Array(51).fill({ type: 'pageview', path: '/' }) }).success, 'too many');
  assert.ok(!BATCH.safeParse({ ...ok, events: [{ type: 'sql', path: '/' }] }).success, 'unknown type');
  assert.ok(!BATCH.safeParse({ ...ok, vid: 'not-uuid' }).success);
});
