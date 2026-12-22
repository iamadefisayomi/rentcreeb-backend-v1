import { Router } from 'express';
import { sendPhoneCode } from '../lib/phoneCode';
import { LEGAL_VERSION } from '../services/dataRights';
import { z } from 'zod';
import { env } from '../config/env';
import { anonClient, db, unwrap } from '../lib/supabase';
import { badRequest, conflict, forbidden, HttpError, unauthorized } from '../lib/errors';
import { passwordSchema, phoneSchema } from '../lib/common';
import { issueOtp, verifyOtp } from '../lib/otp';
import { sendSms } from '../lib/sms';
import { authenticate, forgetToken } from '../middleware/auth';
import { logger } from '../lib/logger';
import { assertLoginAllowed, recordLoginFailure, recordLoginSuccess } from '../lib/loginGuard';
import { isWebUrl, verifyBetterAuthHash } from '../lib/webAuth';
import {
  finishSignInChallenge,
  methodAvailable,
  maskEmail,
  maskPhone,
  destinationOf,
  resendSignInCode,
  sendTwoFactorCode,
  startSignInChallenge,
  startStepUpChallenge,
} from '../services/twoFactor';
import { requireAdminConsole } from '../middleware/adminProxy';
import { securityAlert } from '../services/notify';
import { assertNotRecentlyClosed } from '../services/closedIdentities';
import { sendPasswordReset } from '../services/passwordReset';
import { getSettings } from '../services/settings';
import { featureState, offMessage } from '../services/controls';

/**
 * Sign-ups switched off in the admin Control centre: Supabase has already created the account during Google / Apple
 * sign-in, so a brand-new, never-onboarded account (made in the last 2 minutes) is removed again and refused.
 */
/** A new Google / Apple account whose email belonged to an account deleted in the last 3 months is removed again. */
async function refuseRecentlyClosedEmail(u: { id: string; created_at: string; email?: string | null }) {
  // Only a login created moments ago is ever removed here.
  if (Date.now() - Date.parse(u.created_at) > 2 * 60 * 1000) return;
  try {
    await assertNotRecentlyClosed({ email: u.email });
  } catch (e) {
    await db.auth.admin.deleteUser(u.id).catch((err) => logger.warn({ err, userId: u.id }, 'could not remove refused social sign-up'));
    throw e;
  }
}

async function refuseNewAccountIfSignupsOff(u: { id: string; created_at: string; email?: string | null }, onboarded: boolean) {
  if (onboarded || Date.now() - Date.parse(u.created_at) > 2 * 60 * 1000) return;
  await refuseRecentlyClosedEmail(u);
  const s = await getSettings();
  if (featureState(s.features, 'signups') === 'on') return;
  await db.auth.admin.deleteUser(u.id).catch((err) => logger.warn({ err, userId: u.id }, 'could not remove refused social sign-up'));
  throw new HttpError(403, offMessage('signups', 'off', s.features.signups?.message), 'FEATURE_OFF', { feature: 'signups', state: 'off' });
}

/**
 * Accounts imported from the old website keep their password: if Supabase rejects it and the account still has an
 * imported hash that matches, the password is moved into Supabase Auth (and the old hash deleted).
 */
async function tryLegacyPassword(email: string, password: string) {
  const { data: p } = await db.from('profiles').select('id').ilike('email', email.replace(/[\\%_]/g, (c) => '\\' + c)).maybeSingle();
  if (!p) return false;
  const { data: cred, error } = await db.from('legacy_credentials').select('hash').eq('user_id', p.id).maybeSingle();
  if (error || !cred || !(await verifyBetterAuthHash(password, cred.hash))) return false;
  const { error: ue } = await db.auth.admin.updateUserById(p.id, { password, email_confirm: true });
  if (ue) { logger.error({ err: ue }, 'legacy password: could not move into Supabase'); return false; }
  await db.from('legacy_credentials').delete().eq('user_id', p.id);
  return true;
}

const r = Router();

const registerSchema = z.object({
  firstName: z.string().min(2, 'Min 2 characters'),
  lastName: z.string().min(2, 'Min 2 characters'),
  phone: phoneSchema,
  email: z.string().email('Please enter a valid email').toLowerCase(),
  password: passwordSchema,
  confirmPassword: z.string(),
  role: z.enum(['tenant', 'landlord', 'estate_manager', 'artisan', 'agent', 'developer', 'investor']),
}).refine((d) => d.password === d.confirmPassword, { path: ['confirmPassword'], message: 'Passwords do not match' });

async function sendPhoneOtp(userId: string, phone: string) {
  const code = await issueOtp({ purpose: 'phone_verify', userId, phone });
  await sendPhoneCode(phone, code, `RentCreeb: your verification code is ${code}. It expires in 10 minutes.`);
}

/** Sign up. Email confirmation is skipped — the phone OTP is the verification step. */

r.post('/register', async (req, res) => {
  const b = registerSchema.parse(req.body);

  // Phone must be in international E.164 format.
  if (!/^\+[1-9]\d{7,14}$/.test(b.phone)) {
    throw badRequest(
      'Enter a valid international phone number',
      'INVALID_PHONE'
    );
  }

  // Check whether email or phone is already registered. Two separate lookups: a combined OR with
  // maybeSingle() errors when the email and the phone belong to two different accounts.
  const email = b.email.trim().toLowerCase();
  const [byPhone, byEmail] = await Promise.all([
    db.from('profiles').select('id').eq('phone', b.phone).limit(1),
    db.from('profiles').select('id').ilike('email', email.replace(/[\\%_]/g, (c) => '\\' + c)).limit(1),
  ]);
  const checkError = byPhone.error ?? byEmail.error;
  if (checkError) {
    logger.error({ err: checkError }, 'register: duplicate check failed');
    throw new HttpError(500, 'Could not verify account details. Please try again.');
  }
  if (byEmail.data?.length) throw conflict('An account with this email already exists. Sign in instead, or use “Forgot password”.', 'ACCOUNT_EXISTS');
  await assertNotRecentlyClosed({ email, phone: b.phone });
  if (byPhone.data?.length) throw conflict('This phone number is already linked to another account.', 'PHONE_IN_USE');

  // Create Supabase Auth user.
  const { data, error } = await db.auth.admin.createUser({
    email,
    password: b.password,
    email_confirm: true,
    user_metadata: {
      first_name: b.firstName,
      last_name: b.lastName,
      phone: b.phone,
      role: b.role,
    },
  });

  if (error || !data.user) {
    throw badRequest(
      error?.message ?? 'Could not create account',
      'SIGNUP_FAILED'
    );
  }

  // Sign in the newly created user.
  const { data: s, error: se } = await anonClient()
    .auth.signInWithPassword({
      email,
      password: b.password,
    });

  if (se || !s.session) {
    throw new HttpError(
      500,
      'Account created but sign-in failed'
    );
  }

  // Send verification OTP to the international phone number.
  await sendPhoneOtp(data.user.id, b.phone);

  // Record the Terms / Privacy Policy version accepted by signing up (NDPA s.26: consent must be provable).
  await db.from('profiles').update({ privacy_prefs: { legal_version: LEGAL_VERSION, legal_accepted_at: new Date().toISOString() } }).eq('id', data.user.id);

  // Retrieve profile.
  const profile = unwrap(
    await db
      .from('profiles')
      .select('*')
      .eq('id', data.user.id)
      .single()
  );

  res.status(201).json({
    profile,
    session: s.session,
    nextStep: 'VERIFY_PHONE',
  });
});


/** identifier = email OR phone */
r.post('/login', async (req, res) => {
  const { identifier, password } = z.object({ identifier: z.string().min(3).max(320), password: z.string().min(1).max(200) }).parse(req.body);
  let email = identifier.toLowerCase();
  if (!identifier.includes('@')) {
    const phone = phoneSchema.parse(identifier);
    const { data } = await db.from('profiles').select('email').eq('phone', phone).maybeSingle();
    if (!data?.email) { recordLoginFailure(phone); throw unauthorized('Invalid credentials'); }
    email = data.email;
  }
  // Many machines guessing one account's password: paused per account (lib/loginGuard), whichever identifier is used.
  assertLoginAllowed(email);
  let { data, error } = await anonClient().auth.signInWithPassword({ email, password });
  if (error && /not confirmed/i.test(error.message)) throw unauthorized('Confirm your email first: open the link we emailed you, or request a new one.', 'EMAIL_NOT_CONFIRMED');
  if ((error || !data.session) && await tryLegacyPassword(email, password)) ({ data, error } = await anonClient().auth.signInWithPassword({ email, password }));
  if (error || !data.session) { recordLoginFailure(email); throw unauthorized('Invalid credentials'); }
  recordLoginSuccess(email);
  const profile = unwrap(await db.from('profiles').select('*').eq('id', data.user.id).single());
  // Two-factor on: no session yet, a code goes to the phone / email instead.
  await refuseNewAccountIfSignupsOff(data.user, !!profile.onboarding_completed);
  if (profile.two_factor_method) return res.json(await startSignInChallenge(profile, data.session.access_token));
  signInAlert(profile.id, req);
  res.json({ profile, session: data.session });
});

r.post('/refresh', async (req, res) => {
  const { refreshToken } = z.object({ refreshToken: z.string() }).parse(req.body);
  const { data, error } = await anonClient().auth.refreshSession({ refresh_token: refreshToken });
  if (error || !data.session) throw unauthorized('Session expired');
  res.json({ session: data.session });
});

r.post('/logout', authenticate, async (req, res) => {
  const token = req.headers.authorization!.slice(7);
  await db.auth.admin.signOut(token);
  forgetToken(token);
  res.status(204).end();
});

/**
 * Google / Apple social authentication.
 *
 * Supabase verifies the provider identity token and issues
 * the normal Supabase access and refresh tokens.
 */
r.post('/social', async (req, res) => {
  const { provider, idToken } = z.object({
    provider: z.enum(['google', 'apple']),
    idToken: z.string().min(20),
  }).parse(req.body);

  const { data, error } = await anonClient().auth.signInWithIdToken({
    provider,
    token: idToken,
  });

  if (error || !data.user || !data.session) {
    throw unauthorized('Social authentication failed');
  }
  if (data.user.created_at === data.user.last_sign_in_at) await refuseRecentlyClosedEmail(data.user);

  // Your profiles table should be populated by your
  // existing Supabase auth.users profile trigger.
  const profile = unwrap(
    await db
      .from('profiles')
      .select('*')
      .eq('id', data.user.id)
      .single()
  );

  if (profile.two_factor_method) return res.json(await startSignInChallenge(profile, data.session.access_token));
  signInAlert(profile.id, req);
  res.json({
    profile,
    session: data.session,
    isNewUser:
      data.user.created_at === data.user.last_sign_in_at,
  });
});

/**
 * Browser-based OAuth through Supabase (works in Expo Go, unlike Google's native flow, which rejects exp:// redirects).
 * 1) /oauth/start returns Supabase's authorize URL (PKCE: the app keeps the verifier, sends only the challenge).
 * 2) Google sends the user back to Supabase's own https callback, which redirects to the app with ?code=…
 * 3) /oauth/finish swaps code + verifier for a session and fills in the profile from the Google account.
 */
// Only the app may receive the code: Expo Go (exp://…) in development, the app scheme in builds.
const APP_REDIRECT = /^(exp|exps):\/\/[^\s]+$|^rentcreeb:\/\/[^\s]*$/;
/** The admin dashboard served by this API (/admin on this host, or on API_PUBLIC_URL): Google sign-in for admins. */
const isAdminPage = (u: string, req: import('express').Request) => {
  try {
    const url = new URL(u);
    const own = [`${req.protocol}://${req.get('host')}`, env.API_PUBLIC_URL].filter(Boolean).map((o) => new URL(o!).origin);
    return own.includes(url.origin) && /^\/admin\/?$/.test(url.pathname);
  } catch { return false; }
};

/**
 * The admin console's Google callbacks: admin.rentcreeb.com always (so a NODE_ENV that isn't "production" on the
 * server can't break sign-in), ADMIN_CONSOLE_URL when set, and admin.localhost:3000 outside production.
 */
const CONSOLE_CALLBACKS = new Set(
  [
    'https://admin.rentcreeb.com',
    env.ADMIN_CONSOLE_URL,
    env.NODE_ENV === 'production' ? undefined : 'http://admin.localhost:3000',
  ]
    .filter((o): o is string => !!o)
    .map((o) => `${o.replace(/\/+$/, '')}/auth/google/callback`),
);

r.post('/oauth/start', async (req, res) => {
  const b = z
    .object({
      provider: z.enum(['google', 'facebook']), // facebook: enable the provider in Supabase Auth first
      redirectTo: z
        .string()
        .max(500)
        .refine(
          (u) => APP_REDIRECT.test(u) || isWebUrl(u) || isAdminPage(u, req) || CONSOLE_CALLBACKS.has(u),
          'Unsupported redirect',
        ),
      codeChallenge: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
    })
    .parse(req.body);
  const url = new URL(`${env.SUPABASE_URL.replace(/\/$/, '')}/auth/v1/authorize`);
  url.searchParams.set('provider', b.provider);
  url.searchParams.set('redirect_to', b.redirectTo);
  url.searchParams.set('code_challenge', b.codeChallenge);
  url.searchParams.set('code_challenge_method', 's256');
  res.json({ url: url.toString() });
});

r.post('/oauth/finish', async (req, res) => {
  const b = z
    .object({
      code: z.string().min(10).max(500),
      codeVerifier: z.string().regex(/^[A-Za-z0-9_~.-]{43,128}$/),
      /** admin: the legacy /admin page. console: the admin console, which also asks for the two-factor code. */
      source: z.enum(['app', 'website', 'admin', 'console']).optional(),
      /** The role picked before "Continue with Google" on the website sign-up page; applied to new accounts only. */
      role: z.enum(['tenant', 'landlord', 'estate_manager', 'artisan', 'agent', 'developer', 'investor']).optional(),
    })
    .parse(req.body);
  const r1 = await fetch(`${env.SUPABASE_URL.replace(/\/$/, '')}/auth/v1/token?grant_type=pkce`, {
    method: 'POST', headers: { apikey: env.SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ auth_code: b.code, code_verifier: b.codeVerifier }),
  });
  const session: any = await r1.json().catch(() => null);
  if (!r1.ok || !session?.access_token || !session?.user) throw unauthorized('Google sign-in could not be completed. Please try again.');
  const u = session.user;
  // Admin dashboard: only a Google email whose account has an admin role in the database gets in. Nothing is created or
  // changed for anyone else, their session is revoked at once, and the page sends them to the website (details.redirect).
  // Google links to the admin's existing account when the email is the same.
  if (b.source === 'admin' || b.source === 'console') {
    const { data: admin } = await db.from('profiles').select('*').eq('id', u.id).maybeSingle();
    const sameEmail = !!u.email && !!admin?.email && String(admin.email).toLowerCase() === String(u.email).toLowerCase();
    if (!admin || !sameEmail || !['admin', 'admin_manager'].includes(admin.role) || admin.is_suspended) {
      await db.auth.admin.signOut(session.access_token, 'global').catch(() => {});
      logger.warn({ userId: u.id, email: u.email }, 'admin google sign-in refused: not an admin');
      throw new HttpError(403, `${u.email ?? 'This Google account'} is not a RentCreeb admin.`, 'NOT_ADMIN', { redirect: env.WEB_BASE_URL });
    }
    // The console treats Google as the first factor: an admin with two-factor still enters the code.
    if (b.source === 'console' && admin.two_factor_method)
      return res.json(await startSignInChallenge(admin, session.access_token));
    return res.json({
      profile: admin,
      session: { access_token: session.access_token, refresh_token: session.refresh_token, expires_in: session.expires_in, expires_at: session.expires_at, token_type: session.token_type },
      isNewUser: false,
    });
  }
  // The signup trigger reads first/last name from metadata; Google sends given/family/full name instead.
  const meta = u.user_metadata ?? {};
  const full = String(meta.full_name ?? meta.name ?? '').trim();
  const first = meta.given_name ?? meta.first_name ?? (full ? full.split(/\s+/)[0] : null);
  const last = meta.family_name ?? meta.last_name ?? (full.includes(' ') ? full.split(/\s+/).slice(1).join(' ') : null);
  let { data: existing } = await db.from('profiles').select('*').eq('id', u.id).maybeSingle();
  // A login whose profile is missing (e.g. removed by hand) gets a fresh one, as the sign-up trigger would have made.
  let repaired = false;
  if (!existing) {
    const role = ['tenant', 'landlord', 'estate_manager', 'artisan', 'agent', 'developer', 'investor'].includes(meta.role) ? meta.role : 'tenant';
    const ins = await db.from('profiles').insert({ id: u.id, email: u.email ?? null, first_name: first, last_name: last, role, avatar_url: meta.avatar_url ?? meta.picture ?? null, privacy_prefs: { legal_version: LEGAL_VERSION, legal_accepted_at: new Date().toISOString() } }).select('*').single();
    if (ins.error) {
      logger.error({ err: ins.error, userId: u.id }, 'oauth: could not recreate missing profile');
      throw unauthorized('Your account could not be created. Please try again.');
    }
    await db.from('wallets').upsert({ user_id: u.id }, { onConflict: 'user_id', ignoreDuplicates: true });
    existing = ins.data;
    repaired = true;
    logger.warn({ userId: u.id }, 'oauth: recreated a missing profile');
  }
  const patch: Record<string, unknown> = {};
  if (!existing.first_name && first) patch.first_name = first;
  if (!existing.last_name && last) patch.last_name = last;
  if (!existing.avatar_url && (meta.avatar_url || meta.picture)) patch.avatar_url = meta.avatar_url ?? meta.picture;
  if (!existing.email && u.email) patch.email = u.email;
  const isNew = (repaired || Date.now() - Date.parse(u.created_at) < 5 * 60 * 1000) && !existing.onboarding_completed;
  // A brand-new account takes the role chosen on the sign-up page (never an admin role; existing accounts keep theirs).
  if (isNew && b.role && existing.role !== b.role && !['admin', 'admin_manager'].includes(existing.role)) patch.role = b.role;
  const profile = Object.keys(patch).length ? unwrap(await db.from('profiles').update(patch).eq('id', u.id).select('*').single()) : existing;
  if (isNew && !repaired) await refuseNewAccountIfSignupsOff(u, !!existing.onboarding_completed);
  const isNewUser = isNew;
  // Google accounts created on the website: Google confirmed the email, which counts instead of a phone code there.
  if (isNewUser && b.source === "website" && !meta.signup_source) await db.auth.admin.updateUserById(u.id, { user_metadata: { ...meta, signup_source: "website" } });
  if (profile.two_factor_method) return res.json(await startSignInChallenge(profile, session.access_token));
  if (!isNewUser) signInAlert(profile.id, req);
  res.json({
    profile,
    session: { access_token: session.access_token, refresh_token: session.refresh_token, expires_in: session.expires_in, expires_at: session.expires_at, token_type: session.token_type },
    isNewUser,
  });
});

/** Always 200 to avoid leaking which accounts exist. Supabase emails the reset link (configure Resend SMTP in Supabase). */
r.post('/forgot-password', async (req, res) => {
  const { identifier } = z.object({ identifier: z.string().min(3) }).parse(req.body);
  // Email or phone. Same answer either way, so it never reveals which accounts exist.
  const { data: p } = identifier.includes('@')
    ? await db.from('profiles').select('id, email, first_name').ilike('email', identifier.trim().toLowerCase().replace(/[\\%_]/g, (c) => '\\' + c)).maybeSingle()
    : await db.from('profiles').select('id, email, first_name').eq('phone', phoneSchema.parse(identifier)).maybeSingle();
  if (p?.email) await sendPasswordReset(p.id, p.email, p.first_name);
  res.json({ message: 'If an account exists, a reset link has been sent.' });
});

/** Call with the recovery access_token (from the deep link) as the Bearer token. */
r.post('/reset-password', authenticate, async (req, res) => {
  const { password } = z.object({ password: passwordSchema }).parse(req.body);
  const { error } = await db.auth.admin.updateUserById(req.user.id, { password });
  if (error) throw badRequest(error.message);
  res.json({ message: 'Password updated' });
});

/** Settings → Password & Security. Re-checks the current password, then signs out every other session. */
r.post('/change-password', authenticate, async (req, res) => {
  const b = z.object({ currentPassword: z.string().min(1), newPassword: passwordSchema })
    .refine((d) => d.currentPassword !== d.newPassword, { path: ['newPassword'], message: 'New password must be different' })
    .parse(req.body);
  if (!req.user.email) throw badRequest('This account has no password sign-in');
  assertLoginAllowed(req.user.email); // a stolen session can't be used to guess the current password either
  const { error: bad } = await anonClient().auth.signInWithPassword({ email: req.user.email, password: b.currentPassword });
  if (bad) { recordLoginFailure(req.user.email); throw badRequest('Current password is incorrect', 'WRONG_PASSWORD'); }
  recordLoginSuccess(req.user.email);
  const { error } = await db.auth.admin.updateUserById(req.user.id, { password: b.newPassword });
  if (error) throw badRequest(error.message);
  await db.auth.admin.signOut(req.headers.authorization!.slice(7), 'others');
  void securityAlert(req.user.id, 'Your password was changed', 'Your RentCreeb password was just changed. If this wasn\'t you, reset your password now and contact Support.');
  res.json({ message: 'Password updated' });
});

/** Settings → Active Sessions: revoke every refresh token except the one making this request. */
r.post('/logout-others', authenticate, async (req, res) => {
  const { error } = await db.auth.admin.signOut(req.headers.authorization!.slice(7), 'others');
  if (error) throw badRequest(error.message);
  res.status(204).end();
});

r.post('/phone/send-otp', authenticate, async (req, res) => {
  const body = z.object({ phone: phoneSchema.optional() }).parse(req.body ?? {});
  const phone = body.phone ?? req.user.phone;
  if (!phone) throw badRequest('Phone number required');
  if (body.phone && body.phone !== req.user.phone) {
    const { data: taken } = await db.from('profiles').select('id').eq('phone', phone).neq('id', req.user.id).maybeSingle();
    if (taken) throw conflict('Phone number already in use');
    await assertNotRecentlyClosed({ phone });
    await db.from('profiles').update({ phone, phone_verified: false }).eq('id', req.user.id);
  }
  await sendPhoneOtp(req.user.id, phone);
  res.json({ message: 'Code sent', resendInSeconds: 45 });
});

r.post('/phone/verify-otp', authenticate, async (req, res) => {
  const { code } = z.object({ code: z.string().length(6) }).parse(req.body);
  await verifyOtp({ purpose: 'phone_verify', userId: req.user.id }, code);
  const profile = unwrap(await db.from('profiles').update({ phone_verified: true, updated_at: new Date().toISOString() }).eq('id', req.user.id).select().single());
  res.json({ profile });
});

// ───────── Two-factor authentication (migration 043) ─────────
const method = z.enum(['sms', 'email']);
const sixDigits = z.string().regex(/^\d{6}$/, 'Enter the 6-digit code');

/** Settings → Password & Security: is 2FA on, and which methods can this account use? */
r.get('/2fa', authenticate, async (req, res) => {
  const p: any = req.user;
  res.json({
    enabled: !!p.two_factor_method, method: p.two_factor_method ?? null, enabledAt: p.two_factor_enabled_at ?? null,
    methods: { sms: { available: methodAvailable(p, 'sms'), destination: maskPhone(p.phone) }, email: { available: methodAvailable(p, 'email'), destination: maskEmail(p.email) } },
  });
});

/** Turn on, step 1: send a code to the chosen method (proves the phone / inbox works before relying on it). */
r.post('/2fa/setup', authenticate, async (req, res) => {
  const b = z.object({ method }).parse(req.body);
  await sendTwoFactorCode(req.user, b.method, 'two_factor');
  res.json({ sent: true, method: b.method, destination: destinationOf(req.user, b.method) });
});

/** Turn on, step 2: the code from that method. */
r.post('/2fa/enable', authenticate, async (req, res) => {
  const b = z.object({ method, code: sixDigits }).parse(req.body);
  if (!methodAvailable(req.user, b.method)) throw badRequest('This method is not available on your account', 'METHOD_UNAVAILABLE');
  await verifyOtp({ purpose: 'two_factor', userId: req.user.id }, b.code);
  const profile = unwrap(await db.from('profiles').update({ two_factor_method: b.method, two_factor_enabled_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('id', req.user.id).select('*').single());
  void securityAlert(req.user.id, 'Two-factor authentication is on', `From now on you'll need a code sent by ${b.method === 'sms' ? 'SMS' : 'email'} to sign in.`);
  res.json({ enabled: true, method: b.method, profile });
});

/** Turn off, step 1: a code to the method currently in use. */
r.post('/2fa/disable/request', authenticate, async (req, res) => {
  const current = (req.user as any).two_factor_method as 'sms' | 'email' | null;
  if (!current) throw badRequest('Two-factor authentication is already off', 'NOT_ENABLED');
  await sendTwoFactorCode(req.user, current, 'two_factor');
  res.json({ sent: true, method: current, destination: destinationOf(req.user, current) });
});

/** Turn off, step 2: that code. */
r.post('/2fa/disable', authenticate, async (req, res) => {
  const b = z.object({ code: sixDigits }).parse(req.body);
  if (!(req.user as any).two_factor_method) throw badRequest('Two-factor authentication is already off', 'NOT_ENABLED');
  await verifyOtp({ purpose: 'two_factor', userId: req.user.id }, b.code);
  const profile = unwrap(await db.from('profiles').update({ two_factor_method: null, two_factor_enabled_at: null, updated_at: new Date().toISOString() }).eq('id', req.user.id).select('*').single());
  void securityAlert(req.user.id, 'Two-factor authentication was turned off', 'Signing in now only needs your password. If this wasn\'t you, change your password and turn two-factor back on.');
  res.json({ enabled: false, profile });
});

/** Admin console: a code to re-confirm a sensitive action. Admins sign in there with Google, so there's no password. */
r.post('/2fa/step-up', requireAdminConsole, authenticate, async (req, res) => {
  const p = req.user as any;
  if (!['admin', 'admin_manager'].includes(p.role)) throw forbidden('Only admins can do this');
  if (!p.two_factor_method) throw forbidden('Turn on two-factor first', 'TWO_FACTOR_REQUIRED');
  res.json(await startStepUpChallenge(p));
});

/** Sign-in step 2 (no session yet): the challenge from sign-in + the code → profile and session. */
r.post('/2fa/verify', async (req, res) => {
  const b = z.object({ challenge: z.string().min(20).max(2000), code: sixDigits }).parse(req.body);
  const out = await finishSignInChallenge(b.challenge, b.code);
  signInAlert(out.profile.id, req);
  res.json(out);
});

/** Sign-in: send the code again. */
r.post('/2fa/resend', async (req, res) => {
  const b = z.object({ challenge: z.string().min(20).max(2000) }).parse(req.body);
  res.json({ sent: true, ...(await resendSignInCode(b.challenge)) });
});

/** "New sign-in to your account" (email + push; no SMS, sign-ins are too frequent for that). */
function signInAlert(userId: string, req: any) {
  const ua = String(req.get?.('user-agent') ?? '');
  const device = /RentCreeb|okhttp|Expo|CFNetwork|Dalvik/i.test(ua) ? 'the RentCreeb app' : /Mozilla/i.test(ua) ? 'a web browser' : 'a device';
  const when = new Date().toLocaleString('en-NG', { timeZone: 'Africa/Lagos', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  void securityAlert(userId, 'New sign-in to your account', `You signed in on ${device} on ${when} (Lagos time). If this wasn't you, change your password now.`, { sms: false });
}

export default r;
