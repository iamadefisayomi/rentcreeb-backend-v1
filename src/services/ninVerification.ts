import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import { uploadToBunny } from '../lib/bunny';
import { getReviewSelfie, getSession, type NinjaSession } from '../lib/ninja';
import { notify } from './notify';
import { releaseOtherClaims } from './ninClaim';

/**
 * Turns a ninja.ng Hosted KYC result into our verification record (migration 062: a check is 'pending' while the person
 * is on Ninja's page). Called by the webhook and by status polls; idempotent: only a row still 'pending' is changed, with
 * a compare-and-set, so a webhook and a poll arriving together can never apply a result twice.
 */
export type CheckRow = { id: string; user_id: string; status: string; nin_hash: string; nin_last3: string; payment_id?: string | null; metadata: any; created_at: string };

/** Outcome → what happens to the check. `attempt` = counts toward the free-check limit (a paid check is used either way). */
const OUTCOMES: Record<string, { status: 'success' | 'failed' | 'manual_review'; reason?: string; attempt?: boolean }> = {
  verified: { status: 'success' },
  review: { status: 'manual_review', reason: 'PROVIDER_REVIEW' },
  mismatch: { status: 'failed', reason: 'DETAILS_MISMATCH', attempt: true },
  not_found: { status: 'failed', reason: 'NIN_NOT_FOUND', attempt: true },
  suspended: { status: 'failed', reason: 'NIN_SUSPENDED', attempt: true },
  underage: { status: 'failed', reason: 'UNDERAGE', attempt: true },
  face_mismatch: { status: 'failed', reason: 'FACE_MISMATCH', attempt: true },
  liveness_failed: { status: 'failed', reason: 'LIVENESS_FAILED', attempt: true },
};

export const FAILURE_TEXT: Record<string, string> = {
  DETAILS_MISMATCH: 'The name or date of birth you gave does not match your NIN record. Enter them exactly as on your NIN slip.',
  NIN_NOT_FOUND: 'No record was found for that NIN. Check the 11 digits and try again.',
  NIN_SUSPENDED: 'NIMC reports this NIN as suspended. Contact NIMC, or ask our team for a manual review.',
  UNDERAGE: 'You must be 18 or older to verify on RentCreeb.',
  FACE_MISMATCH: 'Your selfie did not match the photo on your NIN record. Try again in good, even light.',
  LIVENESS_FAILED: 'The liveness check did not pass. Try again in good light, facing the camera.',
  LINK_EXPIRED: 'The verification link expired before it was finished. Start a new check: it costs nothing extra.',
  NIN_IN_USE: 'This NIN is linked to another verified account. Our team will look into it.',
  POSSIBLE_DUPLICATE: 'Another account is already verified with these details. Our team will check and confirm by email.',
};

/** Keep the selfie Ninja holds for a "review" outcome (7 days only), privately, for our admin reviewer. */
async function keepReviewSelfie(userId: string, sessionId: string) {
  const s = await getReviewSelfie(sessionId);
  if (!s) return null;
  try { return (await uploadToBunny(s.buf, `verification/${userId}`, `selfie-${sessionId}.${s.type.split('/')[1] || 'jpg'}`, true, s.type)).path; }
  catch (err) { logger.warn({ err }, 'could not keep the Ninja review selfie'); return null; }
}

/** Apply a finished session. Returns the row's new status, or null when nothing changed (still running, or already done). */
export async function applySession(row: CheckRow, s: NinjaSession): Promise<string | null> {
  if (row.status !== 'pending') return null;
  const outcome = String(s.outcome ?? '').toLowerCase();
  const rule = OUTCOMES[outcome];
  if (!rule) {
    // A finished session with an outcome we don't know goes to a person rather than being lost.
    if (s.status !== 'completed' && s.status !== 'failed') return null;
    logger.warn({ outcome, status: s.status, id: s.id }, 'Ninja: unknown outcome, sent to manual review');
  }
  const decided: { status: 'success' | 'failed' | 'manual_review'; reason?: string; attempt?: boolean } = rule ? { ...rule } : { status: 'manual_review', reason: 'PROVIDER_UNKNOWN_OUTCOME' };
  // Verified, but another account is already verified as the same person (same NIMC-matched name and date of birth):
  // a person decides (two accounts for one person, or two people who share a name and birthday).
  const key = row.metadata?.identity_key;
  if (decided.status === 'success' && key) {
    const { data: twin } = await db.from('verifications').select('id').eq('status', 'success').neq('user_id', row.user_id).eq('metadata->>identity_key', key).limit(1).maybeSingle();
    if (twin) { decided.status = 'manual_review'; decided.reason = 'POSSIBLE_DUPLICATE'; }
  }
  const meta = { ...(row.metadata ?? {}), link_url: undefined, outcome: outcome || s.status, score: s.score, face_score: s.faceScore,
    sandbox: s.sandbox || undefined, completed_at: s.completedAt ?? new Date().toISOString(), decided_by: 'ninja' };
  const record = { provider: 'ninja', session_id: s.id, status: s.status, outcome, score: s.score, face_score: s.faceScore, fields: s.fields, completed_at: s.completedAt };
  const patch: Record<string, unknown> = {
    status: decided.status, failure_reason: decided.reason ?? null, confidence: s.faceScore ?? null, metadata: meta, nimc_record: record,
  };
  if (decided.status === 'failed' && !decided.attempt) patch.counts_as_attempt = false;
  if (decided.status === 'manual_review') { const p = await keepReviewSelfie(row.user_id, s.id); if (p) patch.selfie_path = p; }

  const cas = async (p: Record<string, unknown>) => db.from('verifications').update(p).eq('id', row.id).eq('status', 'pending').select('id').maybeSingle();
  let { data: won, error } = await cas(patch);
  if (error && /one_nin_one_account|duplicate key/i.test(error.message)) {
    // Someone else verified this NIN in the meantime: a person decides.
    ({ data: won, error } = await cas({ ...patch, status: 'manual_review', failure_reason: 'NIN_IN_USE' }));
    if (won) { decided.status = 'manual_review'; }
  }
  if (error) { logger.error({ err: error.message, id: row.id }, 'could not save the Ninja result'); throw error; }
  if (!won) return null; // the other path (webhook/poll) got there first

  if (decided.status === 'success') {
    await releaseOtherClaims(row.nin_hash, row.user_id).catch((err) => logger.warn({ err }, 'could not override other claims on the NIN'));
    // The date of birth NIMC just confirmed fills an empty profile field (never overwrites one the person set).
    const dob = row.metadata?.typed_dob;
    await db.from('profiles').update({ nin_verified: true, updated_at: new Date().toISOString() }).eq('id', row.user_id);
    if (dob) await db.from('profiles').update({ date_of_birth: dob }).eq('id', row.user_id).is('date_of_birth', null).then(() => null, () => null);
    await notify(row.user_id, 'verified', 'Identity verified ✅', 'You now have full access to RentCreeb.').catch(() => {});
  } else if (decided.status === 'manual_review') {
    await notify(row.user_id, 'verification', 'Verification in review', 'Our team is checking your NIN verification and will confirm by email, usually within 24 hours.').catch(() => {});
  } else {
    await notify(row.user_id, 'verification', 'Verification not completed', FAILURE_TEXT[decided.reason!] ?? 'Your NIN check did not pass.').catch(() => {});
  }
  logger.info({ id: row.id, outcome, status: decided.status }, 'NIN check finished');
  return decided.status;
}

const SELECT = 'id, user_id, status, nin_hash, nin_last3, payment_id, metadata, created_at';
export async function loadCheck(id: string): Promise<CheckRow | null> {
  const r = await db.from('verifications').select(SELECT).eq('id', id).maybeSingle();
  if (r.error && /payment_id/.test(r.error.message)) {
    const r2 = await db.from('verifications').select('id, user_id, status, nin_hash, nin_last3, metadata, created_at').eq('id', id).maybeSingle();
    return (r2.data as CheckRow) ?? null;
  }
  return (r.data as CheckRow) ?? null;
}

/** Give a paid check back (link expired unused: Ninja bills only when an ID is submitted). */
export const releaseCreditFor = (paymentId?: string | null) =>
  paymentId ? db.from('payments').update({ used_at: null }).eq('id', paymentId).then(({ error }) => { if (error) logger.error({ err: error.message, paymentId }, 'could not give a NIN check credit back'); }) : Promise.resolve();

/**
 * Bring a pending check up to date: ask Ninja for the session (when the webhook is late or missed) and close the
 * check when its link has expired unused. Never throws: a Ninja outage leaves it pending.
 */
export async function refreshCheck(row: CheckRow): Promise<CheckRow> {
  if (row.status !== 'pending') return row;
  const sid = row.metadata?.session_id;
  try {
    if (sid) {
      const s = await getSession(sid);
      const done = await applySession(row, s);
      if (done) return (await loadCheck(row.id)) ?? row;
      if (['expired', 'cancelled', 'canceled'].includes(s.status)) return expire(row);
    }
  } catch (err) { logger.warn({ err, id: row.id }, 'Ninja session poll failed'); }
  const exp = row.metadata?.expires_at ? Date.parse(row.metadata.expires_at) : NaN;
  // An hour of grace after expiry for a result still on its way.
  if (Number.isFinite(exp) && Date.now() > exp + 3600_000) return expire(row);
  return row;
}

async function expire(row: CheckRow): Promise<CheckRow> {
  const { data } = await db.from('verifications').update({ status: 'failed', failure_reason: 'LINK_EXPIRED', counts_as_attempt: false,
    metadata: { ...(row.metadata ?? {}), link_url: undefined } }).eq('id', row.id).eq('status', 'pending').select(SELECT).maybeSingle();
  if (data) await releaseCreditFor(row.payment_id);
  return (data as CheckRow) ?? (await loadCheck(row.id)) ?? row;
}

/** Scheduler hook: settle pending checks older than 15 minutes (webhook missed). */
export async function sweepPendingChecks(limit = 50) {
  const { data, error } = await db.from('verifications').select(SELECT).eq('status', 'pending')
    .lt('created_at', new Date(Date.now() - 15 * 60_000).toISOString()).order('created_at').limit(limit);
  if (error) return; // migration 062 not applied: nothing can be pending
  for (const row of (data ?? []) as CheckRow[]) await refreshCheck(row);
}
