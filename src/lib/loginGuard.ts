import { createHash } from 'node:crypto';
import { HttpError } from './errors';
import { logger } from './logger';

/**
 * Per-account protection against password guessing. The per-IP limiter (app.ts `strict`) stops one machine; this stops
 * many machines guessing one account's password: after MAX_FAILS wrong passwords for the same account within WINDOW,
 * password sign-in for that account pauses for LOCK. The answer is the same whether or not the account exists, and a
 * correct password clears the count. In memory: per instance, and reset on restart (an attacker gains nothing from that).
 */
const MAX_FAILS = 10;
const WINDOW = 15 * 60_000;
const LOCK = 15 * 60_000;
type Entry = { fails: number; first: number; lockedUntil: number };
const seen = new Map<string, Entry>();
const keyOf = (identifier: string) => createHash('sha256').update(identifier.trim().toLowerCase()).digest('base64url');

/** Throws 429 while this account's password sign-in is paused. */
export function assertLoginAllowed(identifier: string) {
  const e = seen.get(keyOf(identifier));
  if (e && e.lockedUntil > Date.now()) {
    const min = Math.ceil((e.lockedUntil - Date.now()) / 60_000);
    throw new HttpError(429, `Too many failed sign-in attempts. Try again in ${min} minute${min === 1 ? '' : 's'}, or reset your password.`, 'LOGIN_LOCKED');
  }
}

export function recordLoginFailure(identifier: string) {
  const k = keyOf(identifier); const now = Date.now();
  let e = seen.get(k);
  if (!e || now - e.first > WINDOW) e = { fails: 0, first: now, lockedUntil: 0 };
  e.fails += 1;
  if (e.fails >= MAX_FAILS) { e.lockedUntil = now + LOCK; e.fails = 0; e.first = now; logger.warn({ account: k.slice(0, 10) }, 'password sign-in paused after repeated failures'); }
  seen.set(k, e);
  if (seen.size > 20_000) for (const [key, x] of seen) if (x.lockedUntil < now && now - x.first > WINDOW) seen.delete(key);
}

export function recordLoginSuccess(identifier: string) { seen.delete(keyOf(identifier)); }
