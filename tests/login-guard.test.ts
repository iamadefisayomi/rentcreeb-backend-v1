import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertLoginAllowed, recordLoginFailure, recordLoginSuccess } from '../src/lib/loginGuard';

test('ten wrong passwords pause sign-in for that account only', () => {
  const who = `guard-${Date.now()}@example.com`;
  for (let i = 0; i < 9; i++) { assertLoginAllowed(who); recordLoginFailure(who); }
  assert.doesNotThrow(() => assertLoginAllowed(who)); // 9 failures: still allowed
  recordLoginFailure(who);
  assert.throws(() => assertLoginAllowed(who), (e: any) => e.status === 429 && e.code === 'LOGIN_LOCKED');
  assert.throws(() => assertLoginAllowed(who.toUpperCase()), (e: any) => e.code === 'LOGIN_LOCKED'); // case doesn't matter
  assert.doesNotThrow(() => assertLoginAllowed(`other-${who}`)); // other accounts unaffected
});

test('a correct password clears earlier failures', () => {
  const who = `guard-ok-${Date.now()}@example.com`;
  for (let i = 0; i < 9; i++) recordLoginFailure(who);
  recordLoginSuccess(who);
  recordLoginFailure(who);
  assert.doesNotThrow(() => assertLoginAllowed(who));
});
