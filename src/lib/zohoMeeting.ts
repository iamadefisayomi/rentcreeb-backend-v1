import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { env } from '../config/env';
import { db } from './supabase';
import { HttpError, badRequest } from './errors';
import { logger } from './logger';

/**
 * Zoho Meeting (migration 070). The company's Zoho account, connected once by a full admin, hosts interview meetings.
 * API: https://www.zoho.com/meeting/api-integration.html (sessions create / edit / delete, OAuth at accounts.zoho.com).
 * The refresh token never leaves the server and is stored encrypted.
 */
const SCOPES = ['ZohoMeeting.meeting.CREATE', 'ZohoMeeting.meeting.UPDATE', 'ZohoMeeting.meeting.DELETE', 'ZohoMeeting.meeting.READ', 'ZohoMeeting.manageOrg.READ'];
const PROVIDER = 'zoho_meeting';
const ACCOUNTS = () => env.ZOHO_ACCOUNTS_URL.replace(/\/+$/, '');
const API = () => env.ZOHO_MEETING_API_URL.replace(/\/+$/, '');
/** Zoho Meeting requires X-ZSOURCE (organisation / company name) on every API call. */
const ZSOURCE = { 'X-ZSOURCE': 'RentCreeb' };

export const meetingConfigured = () => !!(env.ZOHO_MEETING_CLIENT_ID && env.ZOHO_MEETING_CLIENT_SECRET);
const notConfigured = () => new HttpError(503, 'Zoho Meeting is not set up on the server yet (ZOHO_MEETING_CLIENT_ID / SECRET).', 'MEETING_NOT_CONFIGURED');

// ── token storage (AES-256-GCM) ──
const key = () => createHash('sha256').update(`integration-token:${env.OTP_PEPPER}`).digest();
export function seal(text: string) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString('base64url')).join('.');
}
export function unseal(sealed: string) {
  const [iv, tag, enc] = sealed.split('.').map((x) => Buffer.from(x, 'base64url'));
  const d = createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}

// ── connect (OAuth, offline access) ──
/** Signed state: ties Zoho's answer to the admin who started it, for 15 minutes. */
const sign = (v: string) => createHmac('sha256', key()).update(v).digest('base64url');
export function connectUrl(adminId: string, redirectUri: string) {
  if (!meetingConfigured()) throw notConfigured();
  const body = `${adminId}.${Date.now()}.${randomUUID()}`;
  const u = new URL(`${ACCOUNTS()}/oauth/v2/auth`);
  u.search = new URLSearchParams({
    client_id: env.ZOHO_MEETING_CLIENT_ID!, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES.join(','),
    access_type: 'offline', prompt: 'consent', state: `${body}.${sign(body)}`,
  }).toString();
  return u.toString();
}
export function checkState(state: string, adminId: string) {
  const i = state.lastIndexOf('.');
  const body = state.slice(0, i), mac = state.slice(i + 1);
  const a = Buffer.from(sign(body)), b = Buffer.from(mac);
  const [who, at] = body.split('.');
  if (i < 0 || a.length !== b.length || !timingSafeEqual(a, b) || who !== adminId || Date.now() - Number(at) > 15 * 60_000)
    throw badRequest('This Zoho connection link has expired. Start again.', 'BAD_STATE');
}

async function tokenCall(params: Record<string, string>) {
  const res = await fetch(`${ACCOUNTS()}/oauth/v2/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.ZOHO_MEETING_CLIENT_ID!, client_secret: env.ZOHO_MEETING_CLIENT_SECRET!, ...params }),
    signal: AbortSignal.timeout(15_000),
  });
  const j: any = await res.json().catch(() => ({}));
  return { ok: res.ok && !j.error, j };
}

/** The organisation (zsoid) and host (zuid) every meeting call needs. Env values win; otherwise read from Zoho. */
async function whoAmI(accessToken: string) {
  let zsoid = env.ZOHO_MEETING_ZSOID ?? null;
  let zuid = env.ZOHO_MEETING_PRESENTER_ZUID ?? null;
  let email: string | null = null;
  const res = await fetch(`${API()}/user.json`, { headers: { Authorization: `Zoho-oauthtoken ${accessToken}`, ...ZSOURCE }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
  const j: any = res ? await res.json().catch(() => ({})) : {};
  const u = j.userDetails ?? j.user ?? j;
  zsoid ??= u?.zsoid != null ? String(u.zsoid) : null;
  zuid ??= u?.zuid != null ? String(u.zuid) : u?.userId != null ? String(u.userId) : null;
  email = u?.primaryEmail ?? u?.email ?? u?.emailId ?? null;
  if (!zsoid || !zuid) {
    logger.error({ status: res?.status, keys: Object.keys(u ?? {}) }, 'zoho meeting: user details without zsoid/zuid');
    throw badRequest('Connected, but Zoho did not return the organisation or user id. Set ZOHO_MEETING_ZSOID and ZOHO_MEETING_PRESENTER_ZUID on the server.', 'ZOHO_IDS_MISSING');
  }
  return { zsoid, zuid, email };
}

export async function finishConnect(code: string, redirectUri: string, adminId: string, accountsServer?: string) {
  if (!meetingConfigured()) throw notConfigured();
  // Zoho names the data centre that issued the code; it must be ours (no token exchange with an arbitrary host).
  if (accountsServer && accountsServer.replace(/\/+$/, '') !== ACCOUNTS())
    throw badRequest(`Your Zoho account is in another data centre (${accountsServer}). Set ZOHO_ACCOUNTS_URL and ZOHO_MEETING_API_URL to match.`, 'ZOHO_DC_MISMATCH');
  const { ok, j } = await tokenCall({ code, redirect_uri: redirectUri, grant_type: 'authorization_code' });
  if (!ok || !j.access_token) throw badRequest(`Zoho did not connect: ${j.error ?? 'unknown error'}`, 'ZOHO_CONNECT_FAILED');
  if (!j.refresh_token) throw badRequest('Zoho did not give lasting access. Try connecting again.', 'NO_REFRESH_TOKEN');
  const me = await whoAmI(j.access_token);
  const { error } = await db.from('integration_accounts').upsert({
    provider: PROVIDER, account_email: me.email, token_enc: seal(j.refresh_token), meta: { zsoid: me.zsoid, zuid: me.zuid },
    connected_by: adminId, connected_at: new Date().toISOString(),
  });
  if (error) throw new HttpError(503, 'Run migration 070_zoho_meeting.sql first.', 'MIGRATION_REQUIRED');
  cached = { token: j.access_token, until: Date.now() + 50 * 60_000, zsoid: me.zsoid, zuid: me.zuid };
  return { email: me.email };
}

export async function connection() {
  const { data, error } = await db.from('integration_accounts').select('account_email, connected_at').eq('provider', PROVIDER).maybeSingle();
  if (error) return { migrated: false, connected: false, email: null, connectedAt: null };
  return { migrated: true, connected: !!data, email: data?.account_email ?? null, connectedAt: data?.connected_at ?? null };
}

export async function disconnect() {
  const { data } = await db.from('integration_accounts').select('token_enc').eq('provider', PROVIDER).maybeSingle();
  if (data) {
    try { await fetch(`${ACCOUNTS()}/oauth/v2/token/revoke?token=${encodeURIComponent(unseal(data.token_enc))}`, { method: 'POST', signal: AbortSignal.timeout(10_000) }); } catch { /* removed here anyway */ }
    await db.from('integration_accounts').delete().eq('provider', PROVIDER);
  }
  cached = null;
}

// ── access token (an hour; refreshed from the stored refresh token) ──
let cached: { token: string; until: number; zsoid: string; zuid: string } | null = null;
async function session() {
  if (!meetingConfigured()) throw notConfigured();
  if (cached && cached.until > Date.now() + 60_000) return cached;
  const { data } = await db.from('integration_accounts').select('token_enc, meta').eq('provider', PROVIDER).maybeSingle();
  if (!data) throw new HttpError(409, 'Connect Zoho Meeting first: Integrations → Zoho Meeting.', 'MEETING_NOT_CONNECTED');
  const { ok, j } = await tokenCall({ refresh_token: unseal(data.token_enc), grant_type: 'refresh_token' });
  if (!ok || !j.access_token) {
    logger.error({ err: j.error }, 'zoho meeting: token refresh failed');
    if (j.error === 'invalid_code' || j.error === 'invalid_client') throw new HttpError(409, 'Zoho access was removed or expired. Connect Zoho Meeting again under Integrations.', 'MEETING_RECONNECT');
    throw new HttpError(502, 'Zoho did not respond. Try again shortly.', 'ZOHO_UNAVAILABLE');
  }
  const meta: any = data.meta ?? {};
  cached = { token: j.access_token, until: Date.now() + 50 * 60_000, zsoid: env.ZOHO_MEETING_ZSOID ?? meta.zsoid, zuid: env.ZOHO_MEETING_PRESENTER_ZUID ?? meta.zuid };
  return cached;
}

/** One meeting call. Zoho documents the body as a JSONString form field; a plain JSON body is tried as well. */
async function call(method: 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown) {
  const s = await session();
  const url = `${API()}/${s.zsoid}${path}`;
  const send = (form: boolean) =>
    fetch(url, {
      method,
      headers: { Authorization: `Zoho-oauthtoken ${s.token}`, ...ZSOURCE, 'Content-Type': form ? 'application/x-www-form-urlencoded;charset=UTF-8' : 'application/json;charset=UTF-8' },
      body: body === undefined ? undefined : form ? new URLSearchParams({ JSONString: JSON.stringify(body) }) : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  let res = await send(false);
  if (body !== undefined && res.status === 400) res = await send(true);
  if (res.status === 204 || (method === 'DELETE' && res.status === 404)) return null; // deleted (or already gone)
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok || j.error) {
    logger.error({ status: res.status, err: j.error ?? j.message }, 'zoho meeting call failed');
    if (res.status === 401) cached = null;
    throw new HttpError(502, `Zoho Meeting: ${j.error?.message ?? j.message ?? `error ${res.status}`}`, 'ZOHO_MEETING_ERROR');
  }
  return j;
}

export type Meeting = { topic: string; startIso: string; durationMin: number; agenda?: string };
/** Zoho's start time format, in Lagos time: "Jun 19, 2026 07:00 PM". */
export function zohoTime(iso: string) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: 'Africa/Lagos', month: 'short', day: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true })
      .formatToParts(new Date(iso)).map((x) => [x.type, x.value]),
  );
  return `${p.month} ${p.day}, ${p.year} ${p.hour}:${p.minute} ${String(p.dayPeriod).toUpperCase()}`;
}
const session_ = (m: Partial<Meeting>, zuid: string) => ({
  session: {
    ...(m.topic ? { topic: m.topic.slice(0, 200) } : {}),
    ...(m.agenda ? { agenda: m.agenda.slice(0, 1000) } : {}),
    presenter: Number(zuid),
    ...(m.startIso ? { startTime: zohoTime(m.startIso), timezone: 'Africa/Lagos' } : {}),
    ...(m.durationMin ? { duration: m.durationMin * 60_000 } : {}),
  },
});

/**
 * New Zoho Meeting. No participants are added (we email the link ourselves), so Zoho sends no invitations. The host
 * opens it with the start link (signed in to Zoho); the applicant joins with the join link.
 */
export async function createMeeting(m: Meeting) {
  const s = await session();
  const j = await call('POST', '/sessions.json', session_(m, s.zuid));
  const x = j?.session ?? {};
  if (!x.meetingKey || !x.joinLink) throw new HttpError(502, 'Zoho created the meeting but returned no join link.', 'NO_MEETING_LINK');
  return { meetingKey: String(x.meetingKey), joinLink: String(x.joinLink), startLink: x.startLink ? String(x.startLink) : null };
}
export async function updateMeeting(meetingKey: string, m: Partial<Meeting>) {
  const s = await session();
  await call('PUT', `/sessions/${encodeURIComponent(meetingKey)}.json`, session_(m, s.zuid));
}
export async function deleteMeeting(meetingKey: string) {
  await call('DELETE', `/sessions/${encodeURIComponent(meetingKey)}.json`);
}
