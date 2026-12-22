import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { env } from '../config/env';
import { db } from './supabase';
import { HttpError, badRequest } from './errors';
import { logger } from './logger';
import { seal, unseal } from './zohoMeeting';

/**
 * Zoho sign-in for Zoho Sign and Zoho Books (migration 072): the same Zoho API client as Zoho Meeting
 * (ZOHO_MEETING_CLIENT_ID / SECRET), connected once each by a full admin. Tokens are stored encrypted.
 */
export type ZohoApp = 'zoho_sign' | 'zoho_books';
const SCOPES: Record<ZohoApp, string[]> = {
  zoho_sign: ['ZohoSign.documents.ALL'],
  zoho_books: ['ZohoBooks.accountants.CREATE', 'ZohoBooks.accountants.READ', 'ZohoBooks.settings.READ'],
};
const ACCOUNTS = () => env.ZOHO_ACCOUNTS_URL.replace(/\/+$/, '');
export const zohoConfigured = () => !!(env.ZOHO_MEETING_CLIENT_ID && env.ZOHO_MEETING_CLIENT_SECRET);
const notConfigured = () => new HttpError(503, 'Zoho is not set up on the server yet (ZOHO_MEETING_CLIENT_ID / SECRET).', 'ZOHO_NOT_CONFIGURED');
const NAME: Record<ZohoApp, string> = { zoho_sign: 'Zoho Sign', zoho_books: 'Zoho Books' };

const key = () => createHmac('sha256', `zoho-app-state:${env.OTP_PEPPER}`).digest();
const sign = (v: string) => createHmac('sha256', key()).update(v).digest('base64url');

/** State "<app>.<admin>.<time>.<nonce>.<mac>": which app, which admin, for 15 minutes. */
export function appConnectUrl(app: ZohoApp, adminId: string, redirectUri: string) {
  if (!zohoConfigured()) throw notConfigured();
  const body = `${app}.${adminId}.${Date.now()}.${randomUUID()}`;
  const u = new URL(`${ACCOUNTS()}/oauth/v2/auth`);
  u.search = new URLSearchParams({
    client_id: env.ZOHO_MEETING_CLIENT_ID!, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES[app].join(','),
    access_type: 'offline', prompt: 'consent', state: `${body}.${sign(body)}`,
  }).toString();
  return u.toString();
}
export function appFromState(state: string, adminId: string): ZohoApp {
  const i = state.lastIndexOf('.');
  const body = state.slice(0, i), mac = state.slice(i + 1);
  const a = Buffer.from(sign(body)), b = Buffer.from(mac);
  const [app, who, at] = body.split('.');
  if (i < 0 || a.length !== b.length || !timingSafeEqual(a, b) || who !== adminId || Date.now() - Number(at) > 15 * 60_000 || !(app in SCOPES))
    throw badRequest('This Zoho connection link has expired. Start again.', 'BAD_STATE');
  return app as ZohoApp;
}
/** Zoho Meeting's older state has no app prefix. */
export const isAppState = (state: string) => /^zoho_(sign|books)\./.test(state);

async function tokenCall(params: Record<string, string>) {
  const res = await fetch(`${ACCOUNTS()}/oauth/v2/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.ZOHO_MEETING_CLIENT_ID!, client_secret: env.ZOHO_MEETING_CLIENT_SECRET!, ...params }),
    signal: AbortSignal.timeout(15_000),
  });
  const j: any = await res.json().catch(() => ({}));
  return { ok: res.ok && !j.error, j };
}

export async function appFinishConnect(app: ZohoApp, code: string, redirectUri: string, adminId: string, accountsServer?: string, meta: Record<string, unknown> = {}) {
  if (!zohoConfigured()) throw notConfigured();
  if (accountsServer && accountsServer.replace(/\/+$/, '') !== ACCOUNTS()) throw badRequest(`Your Zoho account is in another data centre (${accountsServer}).`, 'ZOHO_DC_MISMATCH');
  const { ok, j } = await tokenCall({ code, redirect_uri: redirectUri, grant_type: 'authorization_code' });
  if (!ok || !j.access_token) throw badRequest(`Zoho did not connect: ${j.error ?? 'unknown error'}`, 'ZOHO_CONNECT_FAILED');
  if (!j.refresh_token) throw badRequest('Zoho did not give lasting access. Try connecting again.', 'NO_REFRESH_TOKEN');
  const { error } = await db.from('integration_accounts').upsert({ provider: app, account_email: null, token_enc: seal(j.refresh_token), meta, connected_by: adminId, connected_at: new Date().toISOString() });
  if (error) throw new HttpError(503, 'Run migration 072_zoho_sign_books.sql first.', 'MIGRATION_REQUIRED');
  cache.set(app, { token: j.access_token, until: Date.now() + 50 * 60_000 });
  return j.access_token as string;
}

export async function appConnection(app: ZohoApp) {
  const { data, error } = await db.from('integration_accounts').select('account_email, connected_at, meta').eq('provider', app).maybeSingle();
  if (error) return { migrated: false, connected: false, connectedAt: null, meta: {} as any };
  return { migrated: true, connected: !!data, connectedAt: data?.connected_at ?? null, meta: (data?.meta ?? {}) as any };
}
export async function setAppMeta(app: ZohoApp, meta: Record<string, unknown>) {
  await db.from('integration_accounts').update({ meta }).eq('provider', app);
}

export async function appDisconnect(app: ZohoApp) {
  const { data } = await db.from('integration_accounts').select('token_enc').eq('provider', app).maybeSingle();
  if (data) {
    try { await fetch(`${ACCOUNTS()}/oauth/v2/token/revoke?token=${encodeURIComponent(unseal(data.token_enc))}`, { method: 'POST', signal: AbortSignal.timeout(10_000) }); } catch { /* removed here anyway */ }
    await db.from('integration_accounts').delete().eq('provider', app);
  }
  cache.delete(app);
}

const cache = new Map<ZohoApp, { token: string; until: number }>();
export async function appToken(app: ZohoApp) {
  if (!zohoConfigured()) throw notConfigured();
  const c = cache.get(app);
  if (c && c.until > Date.now() + 60_000) return c.token;
  const { data } = await db.from('integration_accounts').select('token_enc').eq('provider', app).maybeSingle();
  if (!data) throw new HttpError(409, `Connect ${NAME[app]} first: Integrations in the admin console.`, 'ZOHO_NOT_CONNECTED');
  const { ok, j } = await tokenCall({ refresh_token: unseal(data.token_enc), grant_type: 'refresh_token' });
  if (!ok || !j.access_token) {
    logger.error({ err: j.error, app }, 'zoho token refresh failed');
    throw new HttpError(502, `${NAME[app]} did not respond, or access was removed. Reconnect it under Integrations.`, 'ZOHO_UNAVAILABLE');
  }
  cache.set(app, { token: j.access_token, until: Date.now() + 50 * 60_000 });
  return j.access_token as string;
}
