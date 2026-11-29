import { Router } from 'express';
import multer from 'multer';
import { createHash } from 'crypto';
import { z } from 'zod';
import { env } from '../config/env';
import { db } from '../lib/supabase';
import { badRequest, conflict, HttpError } from '../lib/errors';
import { boolish } from '../lib/common';
import { verifyNinWithSelfie, type NimcImage } from '../lib/bytid';
import { uploadToBunny } from '../lib/bunny';
import { logger } from '../lib/logger';
import { authenticate } from '../middleware/auth';
import { notify } from '../services/notify';
import { scoreIdentity } from '../lib/identityMatch';
import { assertNinAvailable, releaseOtherClaims } from '../services/ninClaim';
import { createPayment } from '../services/payments';

const r = Router();
r.use(authenticate);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 12 * 1024 * 1024 } });
const hashNin = (nin: string) => createHash('sha256').update(nin + env.OTP_PEPPER).digest('hex');

// ───────── Paid checks (NIN_VERIFICATION_FEE, migration 035) ─────────
/** Price of one automatic check in kobo; 0 = checks are free (and capped by NIN_MAX_ATTEMPTS instead). */
const feeKobo = () => Math.round(env.NIN_VERIFICATION_FEE * 100);
const paidChecksMissing = () => new HttpError(503, 'Paid verification is not set up yet. Request a manual review instead.', 'VERIFICATION_PROVIDER_ERROR');

/** Paid-for checks the user has not used yet. */
async function unusedCredits(userId: string) {
  const { count, error } = await db.from('payments').select('id', { count: 'exact', head: true })
    .eq('user_id', userId).eq('purpose', 'nin_verification').eq('status', 'success').is('used_at', null);
  if (error) { logger.error({ err: error.message }, 'NIN credits: run backend/supabase/migrations/035_paid_nin_verification.sql'); return 0; }
  return count ?? 0;
}

/** Take one paid check (oldest first). Compare-and-set on used_at, so one payment can never pay for two checks. */
async function claimCredit(userId: string): Promise<string | null> {
  for (let i = 0; i < 3; i++) {
    const { data, error } = await db.from('payments').select('id').eq('user_id', userId).eq('purpose', 'nin_verification')
      .eq('status', 'success').is('used_at', null).order('paid_at', { ascending: true }).limit(1).maybeSingle();
    if (error) { logger.error({ err: error.message }, 'NIN credits: run migration 035'); throw paidChecksMissing(); }
    if (!data) return null;
    const { data: won } = await db.from('payments').update({ used_at: new Date().toISOString() }).eq('id', data.id).is('used_at', null).select('id').maybeSingle();
    if (won) return won.id as string;
  }
  return null;
}
/** Give a paid check back when it didn't run through no fault of the user (provider down, unreadable selfie …). */
const releaseCredit = (paymentId: string | null) =>
  paymentId ? db.from('payments').update({ used_at: null }).eq('id', paymentId).then(({ error }) => { if (error) logger.error({ err: error.message, paymentId }, 'could not give a NIN check credit back'); }) : Promise.resolve();

/** Failed tries that still count toward the limit (an admin can reset them: counts_as_attempt = false, migration 013). */
async function failedAttempts(userId: string) {
  const base = () => db.from('verifications').select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('status', 'failed');
  const r = await base().eq('counts_as_attempt', true);
  if (!r.error) return r.count ?? 0;
  const { count } = await base(); // migration 013 not applied yet
  return count ?? 0;
}

/** Insert a verification row; drops the review-evidence columns if migration 013 hasn't been applied yet. */
async function insertVerification(row: Record<string, unknown>) {
  const { data, error } = await db.from('verifications').insert(row).select('id').single();
  if (!error) return data;
  if (/nimc_record|nimc_files|column/i.test(error.message) && ('nimc_record' in row || 'nimc_files' in row)) {
    // Migration 017 not applied: the NIMC card and NIN response are LOST for this check. Saved anyway without them.
    logger.error({ err: error.message }, 'NIMC card/response NOT saved: run backend/supabase/migrations/017_nimc_response.sql in Supabase');
    const { nimc_record: _r, nimc_files: _f, ...rest } = row;
    return insertVerification(rest);
  }
  if (/payment_id/i.test(error.message) && 'payment_id' in row) {
    logger.error({ err: error.message }, 'verifications.payment_id missing: run backend/supabase/migrations/035_paid_nin_verification.sql');
    const { payment_id: _p, ...rest } = row;
    return insertVerification(rest);
  }
  if (/selfie_path|document_path|document_type|column/i.test(error.message)) {
    const { selfie_path: _s, document_path: _d, document_type: _t, ...rest } = row;
    const retry = await db.from('verifications').insert(rest).select('id').single();
    if (!retry.error) return retry.data;
  }
  throw error;
}

const sniffImage = (b: Buffer) => b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg' : b[0] === 0x89 && b[1] === 0x50 ? 'image/png' : b.slice(8, 12).toString() === 'WEBP' ? 'image/webp' : b[0] === 0x47 && b[1] === 0x49 ? 'image/gif' : null;
/** Store the pictures from the NIN response (the NIMC ID photo …) privately for the admin reviewer. Never blocks the user. */
async function keepNimcImages(userId: string, images: NimcImage[]) {
  const out: { field: string; path: string; type: string }[] = [];
  for (const [i, img] of images.slice(0, 4).entries()) {
    try {
      let buf: Buffer | null = null;
      if (img.base64) buf = Buffer.from(img.base64, 'base64');
      else if (img.url) { const r = await fetch(img.url, { signal: AbortSignal.timeout(15_000) }); if (r.ok) buf = Buffer.from(await r.arrayBuffer()); }
      const type = buf ? sniffImage(buf) : null;
      if (!buf || !type || buf.length > 8 * 1024 * 1024) continue;
      const ext = type.split('/')[1].replace('jpeg', 'jpg');
      const { path } = await uploadToBunny(buf, `verification/${userId}`, `nimc-${i}.${ext}`, true, type);
      out.push({ field: img.field, path, type });
    } catch (err) { logger.warn({ err, field: img.field }, 'could not keep NIMC picture for review'); }
  }
  return out;
}

const IMAGE = /^image\/(jpeg|jpg|png|webp|heic|heif)$/i;
/** Keep a copy for a human reviewer, in the private zone. Deleted after the admin decides, or after 30 days. Never blocks the user. */
async function keepForReview(userId: string, file: Express.Multer.File | undefined, kind: 'selfie' | 'document') {
  if (!file) return null;
  if (kind === 'selfie' && !IMAGE.test(file.mimetype)) return null;
  try { return (await uploadToBunny(file.buffer, `verification/${userId}`, `${kind}-${file.originalname || 'image.jpg'}`, true, file.mimetype)).path; }
  catch (err) { logger.warn({ err, kind }, 'could not keep verification evidence for review'); return null; }
}

r.get('/status', async (req, res) => {
  const fee = feeKobo();
  // Independent reads, side by side.
  const [used, { count: inReview }, paidChecks] = await Promise.all([
    failedAttempts(req.user.id),
    db.from('verifications').select('id', { count: 'exact', head: true }).eq('user_id', req.user.id).eq('status', 'manual_review'),
    fee ? unusedCredits(req.user.id) : Promise.resolve(0),
  ]);
  res.json({
    status: req.user.verification_status,
    inReview: (inReview ?? 0) > 0,
    access: { unverified: 'browse_only', partially_verified: 'limited_actions', verified: 'full_access' }[req.user.verification_status],
    // With a fee, every check is paid for, so there is no attempt cap.
    attemptsUsed: used, attemptsRemaining: fee ? null : Math.max(0, env.NIN_MAX_ATTEMPTS - used),
    // feeKobo 0 = free. paidChecks = checks paid for but not used yet (a check the provider couldn't run is given back).
    fee: { feeKobo: fee, paidChecks },
  });
});

/**
 * Pay for one automatic NIN check (Paystack). Returns { payment } to open in the checkout, or { alreadyPaid: true }
 * when an unused paid check is waiting, so nobody pays twice.
 */
r.post('/nin/pay', async (req, res) => {
  const fee = feeKobo();
  if (!fee) throw badRequest('NIN verification is free', 'NO_FEE');
  if (req.user.nin_verified) throw conflict('Already verified', 'ALREADY_VERIFIED');
  if (await unusedCredits(req.user.id)) return res.json({ alreadyPaid: true });
  // The website passes its own page so Paystack brings the payer back there; the app uses the default.
  const { callbackUrl } = z.object({ callbackUrl: z.string().url().optional() }).parse(req.body ?? {});
  const payment = await createPayment(req.user, 'nin_verification', fee, {}, { callbackUrl });
  res.status(201).json({ payment });
});

/**
 * multipart/form-data: nin, consent, selfie (image), and optionally firstName, middleName, lastName, dateOfBirth
 * (YYYY-MM-DD), gender (male | female).
 * The typed details are compared with the NIMC record and blended with the face score (lib/identityMatch); a combined
 * score of NIN_AUTO_APPROVE_SCORE (65) or more is approved straight away, as is a face match Bytid calls "matched". The selfie is forwarded to Bytid. The selfie, the full response and the
 * NIMC ID photo are kept privately for the admin ID verification page, for every outcome (success, review or failure),
 * and are not cleared by the 30-day clean-up (see purgeVerificationEvidence).
 * With NIN_VERIFICATION_FEE set, each check needs a paid check from POST /nin/pay (402 PAYMENT_REQUIRED otherwise).
 * A completed check (verified, in review, face mismatch, NIN not found) uses it; anything the provider couldn't run gives it back.
 */
r.post('/nin', upload.single('selfie'), async (req, res) => {
  const optText = z.string().trim().max(80).optional().transform((v) => v || undefined);
  const { nin, consent, ...typed } = z.object({
    nin: z.string().regex(/^\d{11}$/, 'NIN must be 11 digits'), consent: boolish,
    firstName: optText, middleName: optText, lastName: optText,
    gender: z.union([z.enum(['male', 'female']), z.literal('')]).optional().transform((v) => v || undefined),
    dateOfBirth: z.union([z.string().date('Date of birth must be YYYY-MM-DD'), z.literal('')]).optional().transform((v) => v || undefined),
  }).parse(req.body);
  if (!consent) throw badRequest('Consent is required', 'CONSENT_REQUIRED');
  if (!req.file) throw badRequest('Selfie image is required', 'SELFIE_REQUIRED');
  if (req.user.nin_verified) throw conflict('Already verified', 'ALREADY_VERIFIED');

  const fee = feeKobo();
  const used = await failedAttempts(req.user.id);
  // Free checks are capped; paid checks are not (each one is paid for).
  if (!fee && used >= env.NIN_MAX_ATTEMPTS)
    throw new HttpError(429, 'Maximum attempts reached', 'VERIFICATION_LOCKED', { suggestions: ['fix_issue', 'contact_support', 'manual_verification'] });

  const ninHash = hashNin(nin);
  // Only a NIN held by another VERIFIED account is refused; unverified claims on it are overridden.
  await assertNinAvailable(ninHash, req.user.id);

  // Paid checks: take one paid-for check now (given back below if the provider can't run it).
  const paymentId = fee ? await claimCredit(req.user.id) : null;
  if (fee && !paymentId)
    throw new HttpError(402, `Pay ₦${(fee / 100).toLocaleString('en-NG')} to run your NIN check`, 'PAYMENT_REQUIRED', { feeKobo: fee });

  const record = { user_id: req.user.id, nin_hash: ninHash, nin_last3: nin.slice(-3), ...(paymentId ? { payment_id: paymentId } : {}) };
  // Attempts left only means something for free checks; with a fee the user can always pay for another.
  const left = () => (fee ? undefined : Math.max(0, env.NIN_MAX_ATTEMPTS - used - 1));
  try {
    const result = await verifyNinWithSelfie(nin, req.file.buffer.toString('base64'));
    // The NIMC name is kept so a reviewer can compare it with the name on the account (no other NIN data is stored).
    const identity = scoreIdentity(result.confidence, typed, result);
    const meta = { face_match: (result.raw as any)?.face_match?.status, request_id: (result.raw as any)?.request_id,
      nimc_name: [result.firstName, result.middleName, result.lastName].filter(Boolean).join(' ') || undefined,
      typed_name: [typed.firstName, typed.middleName, typed.lastName].filter(Boolean).join(' ') || undefined,
      nimc_gender: result.gender, typed_gender: typed.gender,
      identity_score: identity.score, identity_breakdown: identity };
    // Evidence for the admin page: the selfie, the full NIN response and the NIMC ID card/photo, saved on every outcome.
    // Private. The NIMC card and response are kept; only the selfie is cleared later (admin decision / 30 days).
    const [selfie_path, nimc_files] = await Promise.all([keepForReview(req.user.id, req.file, 'selfie'), keepNimcImages(req.user.id, result.images)]);
    const evidence = { selfie_path, nimc_record: result.response, nimc_files };
    const faceOk = result.match && result.confidence >= env.BYTID_MIN_CONFIDENCE;
    if (!faceOk && identity.score < env.NIN_AUTO_APPROVE_SCORE) {
      // Close calls (old NIMC photo, poor light, details that match) go to a person instead of locking the user out.
      if (result.confidence >= env.BYTID_REVIEW_SCORE || identity.score >= env.BYTID_REVIEW_SCORE) {
        await insertVerification({ ...record, status: 'manual_review', confidence: result.confidence, failure_reason: 'FACE_BORDERLINE', metadata: meta, ...evidence });
        return res.status(202).json({ status: 'in_review', message: 'Your selfie was a close match. Our team will review it and confirm by email, usually within 24 hours.' });
      }
      await insertVerification({ ...record, status: 'failed', confidence: result.confidence, failure_reason: 'FACE_MISMATCH', metadata: meta, ...evidence });
      throw new HttpError(422, 'We could not match your selfie to your NIN record', 'FACE_MISMATCH', { attemptsRemaining: left(), feeKobo: fee || undefined });
    }
    await insertVerification({ ...record, status: 'success', confidence: result.confidence, metadata: { ...meta, approved_by: faceOk ? 'face_match' : 'identity_score' }, ...evidence })
      .catch((err) => logger.error({ err }, 'could not save the successful NIN check'));
    await releaseOtherClaims(ninHash, req.user.id).catch((err) => logger.warn({ err }, 'could not override other claims on the NIN'));
    await db.from('profiles').update({ nin_verified: true, updated_at: new Date().toISOString() }).eq('id', req.user.id);
    await notify(req.user.id, 'verified', 'Identity verified ✅', 'You now have full access to RentCreeb.');
    res.json({ status: 'verified', ninLast3: nin.slice(-3) });
  } catch (err) {
    const code = err instanceof HttpError ? err.code : undefined;
    if (code === 'NIN_NOT_FOUND') {
      // A completed check (Bytid ran the lookup): counts as an attempt and uses the paid check. The selfie is kept for the admin page.
      const selfie_path = await keepForReview(req.user.id, req.file, 'selfie');
      await insertVerification({ ...record, status: 'failed', failure_reason: 'NIN_NOT_FOUND', selfie_path, nimc_record: { data: { status: 'not_found' } } })
        .catch((e) => logger.error({ err: e }, 'could not save the NIN-not-found check'));
      if (fee) (err as HttpError).details = { ...(((err as HttpError).details as object) ?? {}), feeKobo: fee };
    } else if (code !== 'FACE_MISMATCH') {
      // Provider outage, timeout, unreadable selfie …: not the user's fault, so the paid check is given back.
      await releaseCredit(paymentId);
    }
    throw err;
  }
});

/**
 * Ask a person to verify you (after failed tries, or when the automatic check is down). Reviewed in /admin.
 * JSON { note } still works; multipart can add: nin, selfie (image), document (photo/PDF of NIN slip, ID card or passport), documentType.
 * One open request per user: a new request updates the evidence on the open one.
 */
const DOC_TYPES = ['nin_slip', 'national_id', 'passport', 'drivers_licence', 'voters_card', 'other'] as const;
r.post('/manual-request', upload.fields([{ name: 'selfie', maxCount: 1 }, { name: 'document', maxCount: 1 }]), async (req, res) => {
  const b = z.object({
    note: z.string().max(500).optional(),
    nin: z.union([z.string().regex(/^\d{11}$/, 'NIN must be 11 digits'), z.literal('')]).optional().transform((v) => v || undefined),
    documentType: z.enum(DOC_TYPES).optional(),
  }).parse(req.body ?? {});
  if (req.user.nin_verified) throw conflict('Already verified', 'ALREADY_VERIFIED');
  const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>;
  const doc = files.document?.[0];
  if (doc && !IMAGE.test(doc.mimetype) && doc.mimetype !== 'application/pdf') throw badRequest('The ID document must be a photo or PDF', 'BAD_FILE');

  if (b.nin) await assertNinAvailable(hashNin(b.nin), req.user.id);
  const [selfie_path, document_path] = await Promise.all([keepForReview(req.user.id, files.selfie?.[0], 'selfie'), keepForReview(req.user.id, doc, 'document')]);
  const metadata = { note: b.note, requested_at: new Date().toISOString() };
  const { data: open } = await db.from('verifications').select('id, metadata').eq('user_id', req.user.id).eq('status', 'manual_review')
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (open) {
    const patch: Record<string, unknown> = { metadata: { ...((open.metadata as object) ?? {}), ...metadata } };
    if (b.nin) { patch.nin_hash = hashNin(b.nin); patch.nin_last3 = b.nin.slice(-3); }
    if (selfie_path) patch.selfie_path = selfie_path;
    if (document_path) { patch.document_path = document_path; patch.document_type = b.documentType ?? 'other'; }
    const { error } = await db.from('verifications').update(patch).eq('id', open.id);
    if (error) await db.from('verifications').update({ metadata: patch.metadata }).eq('id', open.id); // pre-013 schema
  } else {
    await insertVerification({
      user_id: req.user.id, status: 'manual_review', failure_reason: 'MANUAL_REQUEST', metadata,
      nin_hash: b.nin ? hashNin(b.nin) : 'manual:' + req.user.id, nin_last3: b.nin ? b.nin.slice(-3) : '---',
      selfie_path, document_path, document_type: document_path ? b.documentType ?? 'other' : null,
    });
  }
  res.status(202).json({ message: 'Request received. Our team will review it and let you know, usually within 24 hours.' });
});

export default r;
