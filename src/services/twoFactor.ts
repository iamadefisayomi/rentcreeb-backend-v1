import { anonClient, db } from '../lib/supabase';
import { sendPhoneCode } from '../lib/phoneCode';
import { HttpError, badRequest, unauthorized } from '../lib/errors';
import { issueOtp, verifyOtp, type OtpPurpose } from '../lib/otp';
import { makeLinkToken, readLinkToken } from '../lib/webAuth';
import { sendSms } from '../lib/sms';
import { sendEmail } from '../lib/email';
import { layout } from './mailing';
import { logger } from '../lib/logger';

/**
 * Two-factor sign-in (migration 043). With 2FA on, a correct password (or Google / Apple) does NOT return a session:
 * the session that sign-in created is ended at once, and the user gets a short-lived "challenge" plus a 6-digit code
 * by SMS or email. Only the right code (POST /auth/2fa/verify) creates a session. So a stolen password alone is useless.
 */
export type TwoFactorMethod = 'sms' | 'email';
const CHALLENGE_TTL = 10 * 60;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
export const maskPhone = (p?: string | null) => (p ? p.replace(/^(\+\d{3})\d+(\d{3})$/, '$1 *** ***$2') : '');
export const maskEmail = (e?: string | null) => (e ? e.replace(/^(.)(.*)(.@.*)$/, (_m, a, b, c) => a + '*'.repeat(Math.min(6, b.length)) + c) : '');
export const destinationOf = (p: any, method: TwoFactorMethod) => (method === 'sms' ? maskPhone(p.phone) : maskEmail(p.email));

/** Can this method be used for this account? (SMS needs a verified phone; email needs an email address.) */
export function methodAvailable(p: any, method: TwoFactorMethod) {
  return method === 'sms' ? !!(p.phone && p.phone_verified) : !!p.email;
}

/** Create a code for this purpose and send it by SMS or email. */
export async function sendTwoFactorCode(p: any, method: TwoFactorMethod, purpose: Extract<OtpPurpose, 'login_2fa' | 'two_factor'>, skipCooldown = false) {
  if (!methodAvailable(p, method)) throw badRequest(method === 'sms' ? 'Verify your phone number first' : 'Add an email address first', 'METHOD_UNAVAILABLE');
  const code = await issueOtp({ purpose, userId: p.id, phone: method === 'sms' ? p.phone : undefined, skipCooldown });
  const why = purpose === 'login_2fa' ? 'to sign in' : 'to change your two-factor settings';
  if (method === 'sms') {
    await sendPhoneCode(p.phone, code, `RentCreeb: ${code} is your code ${why}. It expires in 10 minutes. Never share it with anyone, not even RentCreeb staff.`);
  } else {
    const inner = `<p style="margin:0 0 12px">Hi ${esc(p.first_name || 'there')},</p>
      <p style="margin:0 0 16px">Use this code ${why}:</p>
      <p style="margin:0 0 16px;font-size:30px;letter-spacing:8px;font-weight:bold">${code}</p>
      <p style="margin:0 0 8px;font-size:13px;color:#6b7280">It expires in 10 minutes. Never share it with anyone, not even RentCreeb staff.</p>
      <p style="margin:0;font-size:13px;color:#6b7280">If this wasn't you, change your password now.</p>`;
    await sendEmail(p.email, `${code} is your RentCreeb code`, layout(inner, { kind: 'service', preheader: `Your code ${why}` }), { key: 'email.code_2fa' });
  }
}

/**
 * Sign-in step 1 for a 2FA account: end the session the password/Google check just created, send a code, and
 * return a challenge (signed, 10 minutes) instead of a session.
 */
export async function startSignInChallenge(profile: any, sessionAccessToken: string) {
  await db.auth.admin.signOut(sessionAccessToken, 'local').catch((err) => logger.warn({ err }, '2fa: could not end the pre-2FA session'));
  const method = profile.two_factor_method as TwoFactorMethod;
  await sendTwoFactorCode(profile, method, 'login_2fa', true);
  return {
    twoFactorRequired: true as const,
    challenge: makeLinkToken('2fa', profile.id, CHALLENGE_TTL),
    method, destination: destinationOf(profile, method), expiresIn: CHALLENGE_TTL,
  };
}

/**
 * Re-confirmation for a signed-in admin in the console, which signs in with Google only (so there is no password to
 * ask for): a code to the two-factor address and a challenge that /2fa/verify swaps for a fresh session. The usual
 * resend wait applies, so the button can't be used to flood an inbox.
 */
export async function startStepUpChallenge(profile: any) {
  const method = profile.two_factor_method as TwoFactorMethod;
  await sendTwoFactorCode(profile, method, 'login_2fa');
  return {
    twoFactorRequired: true as const,
    challenge: makeLinkToken('2fa', profile.id, CHALLENGE_TTL),
    method,
    destination: destinationOf(profile, method),
    expiresIn: CHALLENGE_TTL,
  };
}

/** A fresh session for a user who has proved who they are (magic link created and redeemed here; nothing is emailed). */
export async function sessionForEmail(email: string) {
  const { data, error } = await db.auth.admin.generateLink({ type: 'magiclink', email });
  if (error || !data.properties?.hashed_token) throw new HttpError(500, 'Could not sign you in. Please try again.');
  const { data: s, error: e2 } = await anonClient().auth.verifyOtp({ type: 'magiclink', token_hash: data.properties.hashed_token });
  if (e2 || !s.session) throw new HttpError(500, 'Could not sign you in. Please try again.');
  return s.session;
}

/** Sign-in step 2: the challenge and the code → the profile and a session. */
export async function finishSignInChallenge(challenge: string, code: string) {
  const t = readLinkToken(challenge, '2fa');
  if (!t) throw unauthorized('This sign-in has expired. Please sign in again.', 'CHALLENGE_EXPIRED');
  const { data: profile } = await db.from('profiles').select('*').eq('id', t.userId).maybeSingle();
  if (!profile || profile.is_suspended) throw unauthorized('This sign-in has expired. Please sign in again.', 'CHALLENGE_EXPIRED');
  await verifyOtp({ purpose: 'login_2fa', userId: profile.id }, code);
  if (!profile.email) throw new HttpError(500, 'Could not sign you in. Please contact support.');
  const session = await sessionForEmail(profile.email);
  return { profile, session };
}

/** Send a new sign-in code for a challenge (normal 45-second resend wait applies). */
export async function resendSignInCode(challenge: string) {
  const t = readLinkToken(challenge, '2fa');
  if (!t) throw unauthorized('This sign-in has expired. Please sign in again.', 'CHALLENGE_EXPIRED');
  const { data: profile } = await db.from('profiles').select('*').eq('id', t.userId).maybeSingle();
  if (!profile?.two_factor_method) throw unauthorized('This sign-in has expired. Please sign in again.', 'CHALLENGE_EXPIRED');
  await sendTwoFactorCode(profile, profile.two_factor_method, 'login_2fa');
  return { method: profile.two_factor_method as TwoFactorMethod, destination: destinationOf(profile, profile.two_factor_method) };
}
