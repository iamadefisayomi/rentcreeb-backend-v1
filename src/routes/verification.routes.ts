import { Router } from 'express';
import { sniff } from './uploads.routes';
import { LEGAL_VERSION } from '../services/dataRights';
import multer from 'multer';
import { createHash, randomUUID } from 'crypto';
import { z } from 'zod';
import { env } from '../config/env';
import { db } from '../lib/supabase';
import { badRequest, conflict, HttpError } from '../lib/errors';
import { boolish } from '../lib/common';
import { createKycLink } from '../lib/ninja';
import { createLivenessSession, ninProvider, sealNin } from '../lib/bytid';
import { FAILURE_TEXT, loadCheck, refreshCheck, releaseCreditFor, type CheckRow } from '../services/ninVerification';
import { signPrivateUrl, uploadToBunny } from '../lib/bunny';
import { logger } from '../lib/logger';
import { authenticate } from '../middleware/auth';
import { assertNinAvailable } from '../services/ninClaim';
import { priceOf } from '../services/verificationPricing';
import { createPayment } from '../services/payments';

const r = Router();
r.use(authenticate);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 12 * 1024 * 1024 } });
/** Who a check is for, without the NIN: normalised first + last name (any order) + date of birth, peppered and hashed. */
const identityKeyOf = (first: string, last: string, dob: string) => {
  const n = (x: string) => x.normalize('NFKD').replace(/[^a-z]/gi, '').toLowerCase();
  return createHash('sha256').update(`${[n(first), n(last)].sort().join('|')}|${dob}|${env.OTP_PEPPER}`).digest('hex');
};
const hashNin = (nin: string) => createHash('sha256').update(nin + env.OTP_PEPPER).digest('hex');

// ───────── Paid checks (migration 035): ninja.ng's price + RentCreeb's fee (services/verificationPricing.ts) ─────────
/** What the user pays for one NIN check, in kobo (ninja.ng's price + RentCreeb's fee). 0 = free. */
const ninPrice = async () => {
  const p = await priceOf('nin');
  if (!p) throw new HttpError(503, 'NIN verification is not available right now. Request a manual review instead.', 'VERIFICATION_PROVIDER_ERROR');
  return p;
};
const feeKobo = async () => (await ninPrice()).totalKobo;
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

/** Keep a copy for a human reviewer, in the private zone. Deleted after the admin decides, or after 30 days. Never blocks the user. */
async function keepForReview(userId: string, file: Express.Multer.File | undefined, kind: 'selfie' | 'document') {
  if (!file) return null;
  // What the bytes really are (the declared type and file name come from the client): a photo, or a PDF for documents.
  const real = sniff(file.buffer);
  const ok = real === 'image/jpeg' || real === 'image/png' || real === 'image/webp' || real === 'image/heic' || (kind === 'document' && real === 'application/pdf');
  if (!ok) return null;
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'application/pdf': 'pdf' }[real as string];
  try { return (await uploadToBunny(file.buffer, `verification/${userId}`, `${kind}.${ext}`, true, real!)).path; }
  catch (err) { logger.warn({ err, kind }, 'could not keep verification evidence for review'); return null; }
}

r.get('/status', async (req, res) => {
  const fee = await feeKobo().catch(() => 0); // checks not offered: shown as free here, refused when started
  // Independent reads, side by side.
  const [used, { count: inReview }, paidChecks, open, { data: lastRow }] = await Promise.all([
    failedAttempts(req.user.id),
    db.from('verifications').select('id', { count: 'exact', head: true }).eq('user_id', req.user.id).eq('status', 'manual_review'),
    fee ? unusedCredits(req.user.id) : Promise.resolve(0),
    req.user.nin_verified ? Promise.resolve(null) : openCheck(req.user.id),
    db.from('verifications').select('id, user_id, status, nin_hash, nin_last3, metadata, created_at, failure_reason').eq('user_id', req.user.id)
      .neq('status', 'pending').order('created_at', { ascending: false }).limit(1).maybeSingle(),
  ]);
  res.json({
    status: req.user.verification_status,
    inReview: (inReview ?? 0) > 0,
    access: { unverified: 'browse_only', partially_verified: 'limited_actions', verified: 'full_access' }[req.user.verification_status],
    // With a fee, every check is paid for, so there is no attempt cap.
    attemptsUsed: used, attemptsRemaining: fee ? null : Math.max(0, env.NIN_MAX_ATTEMPTS - used),
    // feeKobo 0 = free. paidChecks = checks paid for but not used yet (a check the provider couldn't run is given back).
    fee: { feeKobo: fee, paidChecks },
    // 'bytid': the NIN is typed in the app and the liveness check runs inside it. 'ninja': ninja.ng's page.
    provider: ninProvider(),
    // A check started on ninja.ng and not finished yet: resume it with check.url, or poll GET /nin/checks/:id.
    pending: open ? view(open) : null,
    // The latest finished check, so a page can say why it did not pass.
    last: lastRow ? (({ nin_hash: _h, ...v }) => ({ ...view(v as any), at: v.created_at }))(lastRow as any) : null,
  });
});

/**
 * Pay for one automatic NIN check (Paystack). Returns { payment } to open in the checkout, or { alreadyPaid: true }
 * when an unused paid check is waiting, so nobody pays twice.
 */
r.post('/nin/pay', async (req, res) => {
  const fee = await feeKobo();
  if (!fee) throw badRequest('NIN verification is free', 'NO_FEE');
  if (req.user.nin_verified) throw conflict('Already verified', 'ALREADY_VERIFIED');
  if (await unusedCredits(req.user.id)) return res.json({ alreadyPaid: true });
  // The website passes its own page so Paystack brings the payer back there; the app uses the default.
  const { callbackUrl } = z.object({ callbackUrl: z.string().url().optional() }).parse(req.body ?? {});
  const payment = await createPayment(req.user, 'nin_verification', fee, {}, { callbackUrl });
  res.status(201).json({ payment });
});

/**
 * How the payment for a check splits: ninja.ng's price at the time and RentCreeb's fee (the rest of what was paid).
 * Kept on the check for the admin ID page and accounting.
 */
async function splitFor(paymentId: string | null) {
  if (!paymentId) return {};
  const [{ data: pay }, price] = await Promise.all([db.from('payments').select('amount_kobo').eq('id', paymentId).maybeSingle(), priceOf('nin')]);
  const paid = Number(pay?.amount_kobo ?? 0), provider = Math.min(paid, price?.providerKobo ?? 0);
  return { price: { paid_kobo: paid, provider_kobo: provider, rentcreeb_kobo: paid - provider } };
}

/** The check the user has open on Ninja's page, if any (brought up to date first). */
async function openCheck(userId: string): Promise<CheckRow | null> {
  const { data, error } = await db.from('verifications').select('id').eq('user_id', userId).eq('status', 'pending')
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (error || !data) return null;
  const row = await loadCheck(data.id);
  if (!row) return null;
  const fresh = await refreshCheck(row);
  return fresh.status === 'pending' ? fresh : null;
}

/** What the app and website show for one check. The link is only ever shown to its owner, while it is open. */
const view = (row: CheckRow & { failure_reason?: string | null }) => ({
  id: row.id, status: row.status === 'success' ? 'verified' : row.status === 'manual_review' ? 'in_review' : row.status,
  ninLast3: row.nin_last3, url: row.status === 'pending' ? row.metadata?.link_url ?? null : null, expiresAt: row.metadata?.expires_at ?? null,
  reason: row.failure_reason ?? null, message: row.failure_reason ? FAILURE_TEXT[row.failure_reason] ?? null : null,
  sandbox: !!row.metadata?.sandbox,
  // 'bytid': show `url` inside the app (liveness only; the NIN was typed in the app). 'ninja': ninja.ng's page.
  provider: row.metadata?.provider === 'bytid' ? 'bytid' : 'ninja',
});

/** Where the website sends people back after Bytid's liveness page: only RentCreeb's own sites. */
const RETURN_HOSTS = /^https:\/\/(www\.)?rentcreeb\.com\/|^http:\/\/localhost:3000\//;

/**
 * Start a NIN check on ninja.ng Hosted KYC. JSON (or form): consent, firstName, middleName?, lastName, dateOfBirth
 * (YYYY-MM-DD). Returns { check: { id, url, … } }: open `url`. The person types their NIN ONCE, on Ninja's page (Ninja
 * cannot be pre-filled with it), then takes the selfie and liveness check; names and date of birth come from here.
 * `nin` is still accepted from older apps (then it is also checked against other verified accounts). Ninja
 * compares the selfie with the NIMC photo and the NIMC record with these details, then reports back (webhook
 * /webhooks/ninja, or GET /nin/checks/:id). An open check is returned again instead of starting (and paying for) another.
 * When checks cost something (ninja.ng's price + RentCreeb's fee), each needs a paid check from POST /nin/pay (402 PAYMENT_REQUIRED otherwise);
 * a link that expires unused gives it back (Ninja bills only once an ID is submitted).
 */
r.post('/nin/start', async (req, res) => {
  const optText = z.string().trim().max(80).optional().transform((v) => v || undefined);
  const { nin, consent, ...typed } = z.object({
    nin: z.union([z.string().regex(/^\d{11}$/, 'NIN must be 11 digits'), z.literal('')]).optional().transform((v) => v || undefined), consent: boolish,
    firstName: z.string().trim().min(1, 'First name is required').max(80), middleName: optText,
    lastName: z.string().trim().min(1, 'Last name is required').max(80),
    gender: z.union([z.enum(['male', 'female']), z.literal('')]).optional().transform((v) => v || undefined),
    dateOfBirth: z.string().date('Date of birth must be YYYY-MM-DD'),
  }).parse(req.body ?? {});
  if (!consent) throw badRequest('Consent is required', 'CONSENT_REQUIRED');
  if (req.user.nin_verified) throw conflict('Already verified', 'ALREADY_VERIFIED');
  if (ninProvider() === 'bytid') return startBytid(req, res, nin, typed);

  // Without the NIN (Ninja never gives it back), the record and duplicate checks use who the person is: the name and
  // date of birth Ninja matched against NIMC (identity_key). A second account with the same identity goes to review.
  const identityKey = identityKeyOf(typed.firstName, typed.lastName, typed.dateOfBirth);
  const ninHash = nin ? hashNin(nin) : null;
  const open = await openCheck(req.user.id);
  // Same details as the open check: carry on with it (no second payment, no second link).
  if (open && open.metadata?.link_url && (ninHash ? open.nin_hash === ninHash : open.metadata?.identity_key === identityKey)) return res.json({ check: view(open), resumed: true });

  const fee = await feeKobo();
  const used = await failedAttempts(req.user.id);
  if (!fee && used >= env.NIN_MAX_ATTEMPTS)
    throw new HttpError(429, 'Maximum attempts reached', 'VERIFICATION_LOCKED', { suggestions: ['fix_issue', 'contact_support', 'manual_verification'] });
  // Only a NIN held by another VERIFIED account is refused; unverified claims on it are overridden.
  if (ninHash) await assertNinAvailable(ninHash, req.user.id);

  // A different NIN than the open check: close that one (unused, so its paid check is reused below).
  if (open) {
    await db.from('verifications').update({ status: 'failed', failure_reason: 'REPLACED', counts_as_attempt: false, metadata: { ...open.metadata, link_url: undefined } })
      .eq('id', open.id).eq('status', 'pending');
    await releaseCreditFor(open.payment_id);
  }

  const paymentId = fee ? await claimCredit(req.user.id) : null;
  if (fee && !paymentId)
    throw new HttpError(402, `Pay ₦${(fee / 100).toLocaleString('en-NG')} to run your NIN check`, 'PAYMENT_REQUIRED', { feeKobo: fee });

  let row: { id: string };
  try {
    row = await insertVerification({
      // nin_hash must be unique among verified checks: without a NIN each check gets its own placeholder.
      user_id: req.user.id, nin_hash: ninHash ?? `ninja:${randomUUID()}`, nin_last3: nin ? nin.slice(-3) : '---', status: 'pending', ...(paymentId ? { payment_id: paymentId } : {}),
      metadata: { consent_at: new Date().toISOString(), consent_version: LEGAL_VERSION, provider: 'ninja', identity_key: identityKey, ...(await splitFor(paymentId)), typed_name: [typed.firstName, typed.middleName, typed.lastName].filter(Boolean).join(' '), typed_gender: typed.gender, typed_dob: typed.dateOfBirth },
    });
  } catch (err: any) {
    await releaseCredit(paymentId);
    if (/verifications_status_check|check constraint/i.test(err?.message ?? '')) {
      logger.error('NIN checks need backend/supabase/migrations/062_nin_hosted_kyc.sql');
      throw new HttpError(503, 'Identity verification is being updated. Please try again shortly, or request a manual review.', 'MIGRATION_REQUIRED');
    }
    throw err;
  }

  try {
    const link = await createKycLink({
      customerRef: row.id, name: [typed.firstName, typed.lastName].join(' '), email: req.user.email ?? undefined,
      values: { first_name: typed.firstName, middle_name: typed.middleName, last_name: typed.lastName, date_of_birth: typed.dateOfBirth, gender: typed.gender },
    });
    const metadata = { provider: 'ninja', identity_key: identityKey, ...(await splitFor(paymentId)), session_id: link.id, link_url: link.url, expires_at: link.expiresAt, sandbox: link.sandbox || undefined,
      typed_name: [typed.firstName, typed.middleName, typed.lastName].filter(Boolean).join(' '), typed_gender: typed.gender, typed_dob: typed.dateOfBirth };
    await db.from('verifications').update({ metadata }).eq('id', row.id);
    const fresh = (await loadCheck(row.id))!;
    res.status(201).json({ check: view(fresh) });
  } catch (err) {
    // Ninja could not make a link: nothing ran, so nothing is used up.
    await db.from('verifications').delete().eq('id', row.id).eq('status', 'pending');
    await releaseCredit(paymentId);
    throw err;
  }
});

/**
 * Bytid: the NIN is typed once, in our app or website. It is checked against other verified accounts straight away, kept
 * encrypted on the open check until the face match, then wiped. Returns { check } with `url`: Bytid's liveness page,
 * shown inside the app (or opened by the website, which comes back to `returnUrl`). When the person finishes, poll
 * GET /nin/checks/:id: it runs the NIN face match and answers with the result.
 */
async function startBytid(req: any, res: any, nin: string | undefined, typed: { firstName: string; middleName?: string; lastName: string; dateOfBirth: string; gender?: string }) {
  if (!nin) throw badRequest('Enter your 11-digit NIN', 'NIN_REQUIRED');
  const { returnUrl } = z.object({ returnUrl: z.string().url().optional() }).parse(req.body ?? {});
  const redirectUrl = returnUrl && RETURN_HOSTS.test(returnUrl) ? returnUrl : undefined;
  const ninHash = hashNin(nin);
  const open = await openCheck(req.user.id);
  // Same NIN, still open: carry on with it (a fresh liveness page if the old one ran out; no second payment).
  if (open && open.metadata?.provider === 'bytid' && open.nin_hash === ninHash && open.metadata?.link_url) {
    const exp = open.metadata?.expires_at ? Date.parse(open.metadata.expires_at) : 0;
    if (exp - Date.now() > 3 * 60_000) return res.json({ check: view(open), resumed: true });
  }

  const fee = await feeKobo();
  const used = await failedAttempts(req.user.id);
  if (!fee && used >= env.NIN_MAX_ATTEMPTS)
    throw new HttpError(429, 'Maximum attempts reached', 'VERIFICATION_LOCKED', { suggestions: ['fix_issue', 'contact_support', 'manual_verification'] });
  await assertNinAvailable(ninHash, req.user.id);
  if (open) {
    // A different NIN (or a liveness page about to run out): close the old check; its paid check is reused below.
    await db.from('verifications').update({ status: 'failed', failure_reason: 'REPLACED', counts_as_attempt: false, metadata: { ...open.metadata, link_url: undefined, nin_enc: undefined } })
      .eq('id', open.id).eq('status', 'pending');
    await releaseCreditFor(open.payment_id);
  }

  const paymentId = fee ? await claimCredit(req.user.id) : null;
  if (fee && !paymentId)
    throw new HttpError(402, `Pay ₦${(fee / 100).toLocaleString('en-NG')} to run your NIN check`, 'PAYMENT_REQUIRED', { feeKobo: fee });

  const typedMeta = { typed_name: [typed.firstName, typed.middleName, typed.lastName].filter(Boolean).join(' '), typed_first: typed.firstName,
    typed_middle: typed.middleName, typed_last: typed.lastName, typed_gender: typed.gender, typed_dob: typed.dateOfBirth };
  let row: { id: string };
  try {
    row = await insertVerification({
      user_id: req.user.id, nin_hash: ninHash, nin_last3: nin.slice(-3), status: 'pending', ...(paymentId ? { payment_id: paymentId } : {}),
      metadata: { consent_at: new Date().toISOString(), consent_version: LEGAL_VERSION, provider: 'bytid', ...(await splitFor(paymentId)), ...typedMeta },
    });
  } catch (err: any) {
    await releaseCredit(paymentId);
    if (/verifications_status_check|check constraint/i.test(err?.message ?? '')) throw new HttpError(503, 'Identity verification is being updated. Please try again shortly, or request a manual review.', 'MIGRATION_REQUIRED');
    throw err;
  }
  try {
    const live = await createLivenessSession(row.id, redirectUrl ? `${redirectUrl}${redirectUrl.includes('?') ? '&' : '?'}check=${row.id}` : undefined);
    await db.from('verifications').update({ metadata: { consent_at: new Date().toISOString(), consent_version: LEGAL_VERSION, provider: 'bytid', ...(await splitFor(paymentId)), ...typedMeta,
      liveness_id: live.id, link_url: live.url, expires_at: live.expiresAt, nin_enc: sealNin(nin) } }).eq('id', row.id);
    res.status(201).json({ check: view((await loadCheck(row.id))!) });
  } catch (err) {
    await db.from('verifications').delete().eq('id', row.id).eq('status', 'pending');
    await releaseCredit(paymentId);
    throw err;
  }
}

/** One of the user's checks, refreshed from Ninja while pending. Poll this after the user comes back from Ninja's page. */
r.get('/nin/checks/:id', async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const row = id.success ? await loadCheck(id.data) : null;
  if (!row || row.user_id !== req.user.id) throw new HttpError(404, 'Check not found', 'NOT_FOUND');
  const fresh = await refreshCheck(row);
  const { data } = await db.from('verifications').select('failure_reason').eq('id', row.id).maybeSingle();
  res.json({ check: view({ ...fresh, failure_reason: data?.failure_reason ?? null }), attemptsRemaining: (await feeKobo()) ? null : Math.max(0, env.NIN_MAX_ATTEMPTS - (await failedAttempts(req.user.id))), feeKobo: (await feeKobo()) || undefined });
});

/**
 * The selfie the app takes just before Bytid's face check (Bytid does not hand back its own capture). Stored privately on
 * the check, kept with the NIN photo as the account's identity record. multipart: selfie (image). Only the check's
 * owner, while it is open or within 2 hours of finishing, and only once.
 */
r.post('/nin/checks/:id/selfie', upload.single('selfie'), async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) throw new HttpError(404, 'Check not found', 'NOT_FOUND');
  const { data: v } = await db.from('verifications').select('id, user_id, status, selfie_path, created_at').eq('id', id.data).maybeSingle();
  if (!v || v.user_id !== req.user.id) throw new HttpError(404, 'Check not found', 'NOT_FOUND');
  if (v.selfie_path) return res.json({ saved: true, already: true });
  if (v.status !== 'pending' && Date.now() - Date.parse(v.created_at) > 2 * 3600_000) throw conflict('This check is closed', 'CHECK_CLOSED');
  const f = req.file;
  const real = f ? sniff(f.buffer) : null; // the bytes, not the declared type
  if (!f || f.size > 8 * 1024 * 1024 || !(real === 'image/jpeg' || real === 'image/png' || real === 'image/webp')) throw badRequest('Send a photo (JPEG, PNG or WEBP, under 8MB)', 'BAD_FILE');
  const ext = real === 'image/png' ? 'png' : real === 'image/webp' ? 'webp' : 'jpg';
  const { path } = await uploadToBunny(f.buffer, `verification/${req.user.id}`, `selfie-${v.id.slice(0, 8)}.${ext}`, true, real);
  await db.from('verifications').update({ selfie_path: path }).eq('id', v.id).is('selfie_path', null);
  res.status(201).json({ saved: true });
});

/**
 * The person's own identity photos from their verified check: the selfie they took and the photo on their NIN record.
 * Short-lived private links (10 minutes). Nobody else sees these except admins.
 */
r.get('/photos', async (req, res) => {
  const { data: rows } = await db.from('verifications').select('id, status, selfie_path, nimc_files, nin_last3, created_at, metadata')
    .eq('user_id', req.user.id).in('status', ['success', 'manual_review']).order('created_at', { ascending: false }).limit(5);
  const v: any = (rows ?? []).find((x: any) => x.status === 'success') ?? (rows ?? [])[0];
  const sign = (p?: string | null) => { if (!p) return null; try { return signPrivateUrl(p, 600); } catch { return null; } };
  const nimc = Array.isArray(v?.nimc_files) ? v.nimc_files.find((f: any) => /photo|image/i.test(String(f?.field))) ?? v.nimc_files[0] : null;
  res.json({
    photos: v ? {
      status: v.status === 'success' ? 'verified' : 'in_review', verifiedAt: v.metadata?.completed_at ?? v.created_at, ninLast3: v.nin_last3,
      name: v.metadata?.nimc_name ?? v.metadata?.typed_name ?? null,
      selfieUrl: sign(v.selfie_path), ninPhotoUrl: sign(nimc?.path),
    } : null,
  });
});

/** The old in-app selfie check (app versions before the ninja.ng switch). */
r.post('/nin', (_req, _res) => {
  throw new HttpError(410, 'Update RentCreeb to the latest version to verify your NIN.', 'APP_UPDATE_REQUIRED');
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
  if (doc && !['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf'].includes(sniff(doc.buffer) ?? '')) throw badRequest('The ID document must be a photo or PDF', 'BAD_FILE');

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
