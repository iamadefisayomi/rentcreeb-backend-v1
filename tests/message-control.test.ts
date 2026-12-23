/** Automatic messages (migration 073): npx tsx --test tests/message-control.test.ts */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CATALOGUE, EMAILS, OPS_RULES, emailGate, fill, messageDef } from '../src/lib/messageControl';

const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : f.endsWith('.ts') ? [join(d, f)] : []));
const src = walk('src').map((f) => readFileSync(f, 'utf8')).join('\n');

test('every catalogue key is unique and valid', () => {
  const keys = CATALOGUE.map((m) => m.key);
  assert.equal(new Set(keys).size, keys.length);
  for (const k of keys) assert.match(k, /^(alert|email|ops)\.[a-z0-9_]+$/);
});

test('every catalogued email is tagged in the code, and every tagged email is catalogued', () => {
  const tagged = new Set([...src.matchAll(/key: 'email\.([a-z0-9_]+)'/g)].map((m) => m[1]));
  assert.deepEqual([...tagged].sort(), EMAILS.map((e) => e.key.slice(6)).sort());
});

test('every staff alert rule raised in monitor.ts is in the catalogue', () => {
  const mon = readFileSync('src/lib/monitor.ts', 'utf8');
  const rules = new Set([...mon.matchAll(/raise\('([a-z0-9_]+)'/g)].map((m) => m[1]));
  for (const ev of ['payment_settlement_failed', 'payment_mismatch']) rules.add(ev);
  for (const r of [...src.matchAll(/raise\('([a-z0-9_]+)'/g)].map((m) => m[1])) rules.add(r);
  const ops = new Set(OPS_RULES.map((o) => o.key.slice(4)));
  for (const r of rules) assert.ok(ops.has(r), `ops.${r} missing from the catalogue`);
});

test('placeholders fill and unknown ones disappear', () => {
  assert.equal(fill('Hi {{ title }} – {{body}}{{nope}}', { title: 'A', body: 'B' }), 'Hi A – B');
});

test('sign-in and security messages can never be switched off', async () => {
  for (const k of ['email.verify', 'email.password_reset', 'email.code_2fa', 'email.change_email', 'email.data_export', 'alert.security_alert'])
    assert.equal((await emailGate(k, 'x')).send, true, k);
  assert.ok(messageDef('alert.security_alert')?.required);
});
