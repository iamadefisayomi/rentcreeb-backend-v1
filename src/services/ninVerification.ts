import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import { uploadToBunny } from '../lib/bunny';
import { getReviewSelfie, getSession, type NinjaSession } from '../lib/ninja';
import { getLivenessSession, ninFaceMatch, openNin, splitImages, type NimcImage } from '../lib/bytid';
import { scoreIdentity, toIsoDate } from '../lib/identityMatch';
import { env } from '../config/env';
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
  FACE_BORDERLINE: 'Your face was a close match. Our team will check it and confirm by email, usually within 24 hours.',
  PROVIDER_UNAVAILABLE: 'We could not finish the automatic check. Our team will review it and confirm by email.',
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

  return finishCheck(row, patch, decided, { outcome, provider: 'ninja' });
}

/**
 * Save a decided check (compare-and-set on 'pending', so it is applied once) and tell the person. A NIN already verified
 * on another account (unique index) sends it to a person instead. Returns the new status, or null if already done.
 */
export async function finishCheck(row: CheckRow, patch: Record<string, unknown>, decided: { status: 'success' | 'failed' | 'manual_review'; reason?: string },
  log: Record<string, unknown> = {}): Promise<string | null> {
  const cas = async (p: Record<string, unknown>) => db.from('verifications').update(p).eq('id', row.id).eq('status', 'pending').select('id').maybeSingle();
  let { data: won, error } = await cas(patch);
  if (error && /one_nin_one_account|duplicate key/i.test(error.message)) {
    // Someone else verified this NIN in the meantime: a person decides.
    ({ data: won, error } = await cas({ ...patch, status: 'manual_review', failure_reason: 'NIN_IN_USE' }));
    if (won) { decided.status = 'manual_review'; }
  }
  if (error && /nimc_files|nimc_record|selfie_path|column/i.test(error.message)) {
    // Older schema (013/017 missing): save the decision without the evidence rather than lose it.
    logger.error({ err: error.message }, 'NIN check evidence NOT saved: run migrations 013 and 017');
    const { nimc_files: _f, nimc_record: _r, selfie_path: _s, ...rest } = patch;
    ({ data: won, error } = await cas(rest));
  }
  if (error) { logger.error({ err: error.message, id: row.id }, 'could not save the NIN check result'); throw error; }
  if (!won) return null; // the other path (webhook/poll) got there first

  if (decided.status === 'success') {
    await releaseOtherClaims(row.nin_hash, row.user_id).catch((err) => logger.warn({ err }, 'could not override other claims on the NIN'));
    // The date of birth NIMC just confirmed fills an empty profile field (never overwrites one the person set).
    const dob = (patch.metadata as any)?.nimc_dob ?? row.metadata?.typed_dob;
    await db.from('profiles').update({ nin_verified: true, updated_at: new Date().toISOString() }).eq('id', row.user_id);
    if (dob) await db.from('profiles').update({ date_of_birth: dob }).eq('id', row.user_id).is('date_of_birth', null).then(() => null, () => null);
    await notify(row.user_id, 'verified', 'Identity verified ✅', 'You now have full access to RentCreeb.').catch(() => {});
  } else if (decided.status === 'manual_review') {
    await notify(row.user_id, 'verification', 'Verification in review', 'Our team is checking your NIN verification and will confirm by email, usually within 24 hours.').catch(() => {});
  } else {
    await notify(row.user_id, 'verification', 'Verification not completed', FAILURE_TEXT[decided.reason!] ?? 'Your NIN check did not pass.').catch(() => {});
  }
  logger.info({ id: row.id, ...log, status: decided.status, reason: decided.reason }, 'NIN check finished');
  return decided.status;
}

// ───────── Bytid: liveness inside the app, then a NIN face match ─────────
const sniffImage = (b: Buffer) => b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg' : b[0] === 0x89 && b[1] === 0x50 ? 'image/png' : b.subarray(8, 12).toString() === 'WEBP' ? 'image/webp' : null;
/** Store pictures privately (verification/<user>/…). Never blocks the check. */
async function keepImages(userId: string, checkId: string, prefix: string, images: NimcImage[]) {
  const out: { field: string; path: string; type: string }[] = [];
  for (const [i, img] of images.slice(0, 4).entries()) {
    try {
      let buf: Buffer | null = null;
      if (img.base64) buf = Buffer.from(img.base64, 'base64');
      else if (img.url) { const r = await fetch(img.url, { signal: AbortSignal.timeout(15_000) }); if (r.ok) buf = Buffer.from(await r.arrayBuffer()); }
      const type = buf ? sniffImage(buf) : null;
      if (!buf || !type || buf.length > 8 * 1024 * 1024) continue;
      const { path } = await uploadToBunny(buf, `verification/${userId}`, `${prefix}-${checkId.slice(0, 8)}-${i}.${type.split('/')[1].replace('jpeg', 'jpg')}`, true, type);
      out.push({ field: img.field, path, type });
    } catch (err) { logger.warn({ err, field: img.field }, 'could not store a verification picture'); }
  }
  return out;
}

/**
 * Bring a Bytid check forward: once the liveness check has passed, run the NIN face match and decide. Liveness still
 * running → nothing. Liveness failed → failed. Session expired unused → closed and the paid check given back.
 * A Bytid outage leaves it pending to retry (the liveness pass is usable for an hour); after that a person reviews it.
 */
const settling = new Map<string, Promise<CheckRow>>();
/** One settle per check at a time (app poll + status page + sweep can overlap; a face match is charged and single-use). */
function settleBytid(row: CheckRow): Promise<CheckRow> {
  const running = settling.get(row.id);
  if (running) return running;
  const p = settleBytidOnce(row).finally(() => settling.delete(row.id));
  settling.set(row.id, p);
  return p;
}
async function settleBytidOnce(row: CheckRow): Promise<CheckRow> {
  const m = row.metadata ?? {};
  const live = await getLivenessSession(m.liveness_id);
  if (live.status === 'pending') {
    return live.expiresAt && Date.now() > Date.parse(live.expiresAt) + 5 * 60_000 ? expire(row) : row;
  }
  if (live.status === 'expired') return expire(row);
  const base = { ...m, link_url: undefined, nin_enc: undefined, liveness_status: live.status, liveness_score: live.score, liveness_reasons: live.reasons, liveness_attempts: live.attempts, decided_by: 'bytid' };
  if (live.status !== 'passed') {
    await finishCheck(row, { status: 'failed', failure_reason: 'LIVENESS_FAILED', metadata: base }, { status: 'failed', reason: 'LIVENESS_FAILED' }, { provider: 'bytid', liveness: live.status });
    return (await loadCheck(row.id)) ?? row;
  }

  // Any picture Bytid keeps from the liveness check (the person's live face) is stored with the check.
  const liveImages = splitImages(live.raw).images;
  const nin = openNin(m.nin_enc);
  if (!nin) {
    await finishCheck(row, { status: 'manual_review', failure_reason: 'PROVIDER_UNAVAILABLE', metadata: base }, { status: 'manual_review', reason: 'PROVIDER_UNAVAILABLE' }, { provider: 'bytid', why: 'nin missing' });
    return (await loadCheck(row.id)) ?? row;
  }
  const first = m.typed_first ?? String(m.typed_name ?? '').split(' ')[0];
  let r;
  try {
    r = await ninFaceMatch({ nin, firstName: first || undefined, lastName: m.typed_last, dob: m.typed_dob, livenessSessionId: live.id, reference: row.id });
  } catch (err: any) {
    // A pass can be used for an hour: until then try again later; after that a person decides.
    const passedAt = live.completedAt ? Date.parse(live.completedAt) : Date.parse(row.created_at);
    if (Date.now() - passedAt < 55 * 60_000) { logger.warn({ id: row.id, status: err?.providerStatus }, 'Bytid face match failed: will retry'); return row; }
    await finishCheck(row, { status: 'manual_review', failure_reason: 'PROVIDER_UNAVAILABLE', metadata: base }, { status: 'manual_review', reason: 'PROVIDER_UNAVAILABLE' }, { provider: 'bytid', why: 'face match kept failing' });
    return (await loadCheck(row.id)) ?? row;
  }

  const typed = { firstName: first, lastName: m.typed_last, middleName: m.typed_middle, dateOfBirth: m.typed_dob };
  const identity = scoreIdentity(r.face.score, typed, r.record);
  const [nimcFiles, selfieFiles] = await Promise.all([keepImages(row.user_id, row.id, 'nimc', r.images), keepImages(row.user_id, row.id, 'selfie', liveImages)]);
  const meta = { ...base, face_match: r.face.status, face_liveness: r.face.liveness, request_id: r.requestId,
    nimc_name: [r.record.firstName, r.record.middleName, r.record.lastName].filter(Boolean).join(' ') || undefined,
    nimc_gender: r.record.gender, nimc_dob: toIsoDate(r.record.dateOfBirth) ?? undefined,
    identity_score: identity.score, identity_breakdown: identity, completed_at: new Date().toISOString() };
  const evidence: Record<string, unknown> = { nimc_record: r.response, nimc_files: nimcFiles, confidence: r.face.score };
  if (selfieFiles[0]) evidence.selfie_path = selfieFiles[0].path;

  let decided: { status: 'success' | 'failed' | 'manual_review'; reason?: string };
  if (r.status === 'not_found') decided = { status: 'failed', reason: 'NIN_NOT_FOUND' };
  else if (r.status !== 'verified' || r.face.status === 'unavailable') decided = { status: 'manual_review', reason: 'PROVIDER_UNAVAILABLE' };
  else {
    const faceOk = r.face.status === 'matched' && r.face.score >= env.BYTID_MIN_CONFIDENCE;
    if (faceOk || identity.score >= env.NIN_AUTO_APPROVE_SCORE) decided = { status: 'success' };
    else if (r.face.score >= env.BYTID_REVIEW_SCORE || identity.score >= env.BYTID_REVIEW_SCORE) decided = { status: 'manual_review', reason: 'FACE_BORDERLINE' };
    else decided = { status: 'failed', reason: 'FACE_MISMATCH' };
  }
  await finishCheck(row, { status: decided.status, failure_reason: decided.reason ?? null, metadata: { ...meta, approved_by: decided.status === 'success' ? 'bytid' : undefined }, ...evidence },
    decided, { provider: 'bytid', face: r.face.status, score: r.face.score, identity: identity.score });
  return (await loadCheck(row.id)) ?? row;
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
  if (row.metadata?.provider === 'bytid') {
    if (!row.metadata?.liveness_id) return expire(row);
    try { return await settleBytid(row); } catch (err) { logger.warn({ err, id: row.id }, 'Bytid check poll failed'); return row; }
  }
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
    metadata: { ...(row.metadata ?? {}), link_url: undefined, nin_enc: undefined } }).eq('id', row.id).eq('status', 'pending').select(SELECT).maybeSingle();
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
