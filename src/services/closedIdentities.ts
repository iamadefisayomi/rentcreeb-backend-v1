import { createHash } from 'crypto';
import { env } from '../config/env';
import { db } from '../lib/supabase';
import { HttpError } from '../lib/errors';
import { logger } from '../lib/logger';
import { normalizePhone } from '../lib/common';

/**
 * After someone deletes their account, its email, phone number and NIN can't be used to open a new account (or be
 * verified on another one) for BLOCK_DAYS (migration 068). Only one-way fingerprints are stored: the same sha256 +
 * pepper the NIN check already uses, so nothing readable is kept after the erasure. Rows are purged when the block
 * ends. If the migration has not been run, nothing is blocked (logged), so sign-ups keep working.
 */
export const BLOCK_DAYS = 90;
export type IdentityKind = 'email' | 'phone' | 'nin';

/**
 * The stored form of each value before hashing. Gmail ignores dots and anything after "+", so a.b+x@gmail.com is
 * the same inbox as ab@gmail.com: compared as one, or the block could be dodged.
 */
export function canonical(kind: Exclude<IdentityKind, 'nin'>, raw: string) {
  const v = raw.trim();
  if (kind === 'phone') return normalizePhone(v);
  const [local, domain] = v.toLowerCase().split(/@(?=[^@]*$)/);
  if (domain === 'gmail.com' || domain === 'googlemail.com') return `${local.split('+')[0].replace(/\./g, '')}@gmail.com`;
  return v.toLowerCase();
}
/** Email and phone fingerprints. A NIN's fingerprint is verifications.nin_hash (sha256(nin + pepper)). */
export const identityHash = (kind: Exclude<IdentityKind, 'nin'>, raw: string) =>
  createHash('sha256').update(`${kind}:${canonical(kind, raw)}${env.OTP_PEPPER}`).digest('hex');

/** A NIN fingerprint that came from a real NIN (not an admin/manual placeholder or an erased one). */
export const isRealNinHash = (h: unknown) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h);

const WHAT: Record<IdentityKind, string> = { email: 'email address', phone: 'phone number', nin: 'NIN' };
const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos' });

/** Called while the account is closed, before its details are erased. Never throws: closing must not fail on this. */
export async function recordClosedIdentities(userId: string, ids: { emails?: (string | null | undefined)[]; phones?: (string | null | undefined)[]; ninHashes?: unknown[] }) {
  const until = new Date(Date.now() + BLOCK_DAYS * 86400_000).toISOString();
  const rows = [
    ...[...new Set((ids.emails ?? []).filter((e): e is string => !!e && !/@users\.invalid$/i.test(e)).map((e) => identityHash('email', e)))].map((h) => ({ kind: 'email', value_hash: h })),
    ...[...new Set((ids.phones ?? []).filter((p): p is string => !!p).map((p) => identityHash('phone', p)))].map((h) => ({ kind: 'phone', value_hash: h })),
    ...[...new Set((ids.ninHashes ?? []).filter(isRealNinHash))].map((h) => ({ kind: 'nin', value_hash: h as string })),
  ].map((r) => ({ ...r, closed_user_id: userId, blocked_until: until }));
  if (!rows.length) return 0;
  const { error } = await db.from('closed_identities').insert(rows);
  if (error) { logger.error({ err: error.message, userId }, 'closed account: could not record the rejoin block (run migration 068)'); return 0; }
  return rows.length;
}

/** The block on this fingerprint, if one is active. */
async function activeBlock(kind: IdentityKind, hash: string) {
  const { data, error } = await db.from('closed_identities').select('blocked_until').eq('kind', kind).eq('value_hash', hash)
    .is('lifted_at', null).gt('blocked_until', new Date().toISOString()).order('blocked_until', { ascending: false }).limit(1).maybeSingle();
  if (error) { logger.warn({ err: error.message }, 'rejoin block check skipped (run migration 068)'); return null; }
  return data?.blocked_until ?? null;
}

/**
 * Throws 403 RECENTLY_DELETED when any given value belonged to an account deleted in the last BLOCK_DAYS days.
 * `nin` is a NIN fingerprint (nin_hash).
 */
export async function assertNotRecentlyClosed(v: { email?: string | null; phone?: string | null; ninHash?: string | null }) {
  const checks: [IdentityKind, string][] = [];
  if (v.email) checks.push(['email', identityHash('email', v.email)]);
  if (v.phone) checks.push(['phone', identityHash('phone', v.phone)]);
  if (v.ninHash && isRealNinHash(v.ninHash)) checks.push(['nin', v.ninHash]);
  for (const [kind, hash] of checks) {
    const until = await activeBlock(kind, hash);
    if (until)
      throw new HttpError(403, `This ${WHAT[kind]} belonged to a RentCreeb account that was deleted recently. It can be used again from ${day(until)}. If you think this is a mistake, contact RentCreeb Support.`, 'RECENTLY_DELETED', { field: kind, until });
  }
}

/** Housekeeping: rows whose block has ended are deleted (nothing is kept longer than needed). */
export async function purgeEndedBlocks() {
  const { error, count } = await db.from('closed_identities').delete({ count: 'exact' }).lt('blocked_until', new Date().toISOString());
  if (error) return 0;
  return count ?? 0;
}
