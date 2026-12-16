import { recordEvent } from './monitor';
import AfricasTalking from 'africastalking';
import { env, isProd } from '../config/env';
import { logger } from './logger';

/**
 * SMS goes through Sendchamp (https://sendchamp.readme.io/reference/send-sms-api) when SENDCHAMP_API_KEY is set.
 * Africa's Talking (AT_API_KEY) is an optional fallback: used when Sendchamp isn't configured, or when a Sendchamp
 * send fails (outage, low wallet), so one provider going down doesn't stop sign-in codes. With neither, SMS is
 * printed to the log in development.
 *
 * Sendchamp: POST {base}/sms/send  Authorization: Bearer <public access key>
 *   { to: ["2348012345678"], message, sender_name, route: "dnd" | "non_dnd" | "international" }
 * The sender name must be approved in the Sendchamp dashboard ("Sendchamp" works by default). The "dnd" route also
 * reaches numbers on the Do-Not-Disturb list, which matters for sign-in codes in Nigeria.
 */
const sendchampReady = () => !!env.SENDCHAMP_API_KEY;
const at = env.AT_API_KEY ? AfricasTalking({ apiKey: env.AT_API_KEY, username: env.AT_USERNAME }) : null;
const scHeaders = () => ({ Authorization: `Bearer ${env.SENDCHAMP_API_KEY}`, 'Content-Type': 'application/json', Accept: 'application/json' });

/** Full international format without "+": 2348012345678. */
export function toIntl(phone: string) {
  const d = phone.replace(/\D/g, '');
  if (/^2340\d{10}$/.test(d)) return '234' + d.slice(4); // "+234 0803…" typed with the trunk 0
  if (d.startsWith('234')) return d;
  if (d.startsWith('0') && d.length === 11) return '234' + d.slice(1);
  if (d.length === 10) return '234' + d;
  return d;
}

export type SmsResult = { ok: boolean; provider: 'sendchamp' | 'africastalking' | 'none'; status?: string; detail?: unknown };

async function sendViaAt(to: string, message: string): Promise<SmsResult> {
  const res = await at!.SMS.send({ to: [`+${toIntl(to)}`], message, ...(env.AT_SENDER_ID ? { from: env.AT_SENDER_ID } : {}) });
  const rec = (res as any)?.SMSMessageData?.Recipients?.[0];
  const ok = !rec || /^(Success|Sent|Queued)$/i.test(String(rec.status ?? 'Success'));
  if (ok) logger.info({ to: toIntl(to).slice(-4), status: rec?.status, cost: rec?.cost }, 'sms sent (africastalking)');
  else logger.error({ to: toIntl(to).slice(-4), status: rec?.status }, "Africa's Talking did not send the message");
  return { ok, provider: 'africastalking', status: rec?.status, detail: rec ? { cost: rec.cost } : undefined };
}

async function sendViaSendchamp(to: string, message: string): Promise<SmsResult> {
  const msisdn = toIntl(to);
  const res = await fetch(`${env.SENDCHAMP_BASE_URL}/sms/send`, {
    method: 'POST',
    headers: scHeaders(),
    body: JSON.stringify({ to: [msisdn], message, sender_name: env.SENDCHAMP_SENDER_NAME, route: env.SENDCHAMP_ROUTE }),
    signal: AbortSignal.timeout(20_000),
  });
  const json: any = await res.json().catch(() => null);
  // Sendchamp answers { status: "success", message: "sent", data: { total_contacts, valid_count, … } } (no per-message id).
  // valid_count 0 = the number was rejected (not a valid Nigerian/international number).
  if (res.ok && json?.status === 'success' && json?.data?.valid_count !== 0) {
    logger.info({ to: msisdn.slice(-4), valid: json?.data?.valid_count }, 'sms sent (sendchamp)');
    return { ok: true, provider: 'sendchamp', status: json?.message ?? 'sent', detail: { validCount: json?.data?.valid_count ?? null } };
  }
  if (res.ok && json?.data?.valid_count === 0) {
    logger.warn({ to: msisdn.slice(-4) }, 'Sendchamp rejected the phone number');
    return { ok: false, provider: 'sendchamp', status: 'INVALID_NUMBER', detail: json?.message };
  }
  const why = json?.message ?? json?.errors ?? json?.error;
  if (res.status === 401) logger.error({ why }, 'Sendchamp rejected SENDCHAMP_API_KEY: SMS will not send until it is fixed');
  else if (res.status === 403) logger.error({ why }, 'Sendchamp wallet is too low (or the key lacks access): top up to resume SMS');
  else logger.error({ status: res.status, why, to: msisdn.slice(-4), sender: env.SENDCHAMP_SENDER_NAME }, 'Sendchamp did not send the message');
  return { ok: false, provider: 'sendchamp', status: res.status === 401 ? 'AUTH_FAILURE' : res.status === 403 ? 'INSUFFICIENT_FUNDS' : `HTTP_${res.status}`, detail: why };
}

/** Never throws: SMS problems are logged (and returned) but don't break the request that triggered them. */
export async function sendSms(to: string, message: string): Promise<SmsResult> {
  try {
    if (sendchampReady()) {
      const first = await sendViaSendchamp(to, message).catch((err): SmsResult => ({ ok: false, provider: 'sendchamp', status: 'EXCEPTION', detail: String((err as Error)?.message ?? err) }));
      if (first.ok) return first;
      if (!at) { recordEvent('sms_failed'); return first; }
      logger.warn({ status: first.status }, "Sendchamp failed: sending through Africa's Talking instead");
      recordEvent('sms_fallback_used');
      const second = await sendViaAt(to, message);
      if (!second.ok) recordEvent('sms_failed');
      return second;
    }
    if (at) { const r = await sendViaAt(to, message); if (!r.ok) recordEvent('sms_failed'); return r; }
    if (isProd) logger.error('No SMS provider configured (set SENDCHAMP_API_KEY); SMS not sent');
    else logger.info({ to, message }, '[DEV SMS]');
    return { ok: false, provider: 'none', status: 'NOT_CONFIGURED' };
  } catch (err) {
    logger.error({ err }, 'sms failed');
    recordEvent('sms_failed');
    return { ok: false, provider: sendchampReady() ? 'sendchamp' : at ? 'africastalking' : 'none', status: 'EXCEPTION', detail: String((err as Error)?.message ?? err) };
  }
}

/** Whether any SMS provider is configured (campaigns, notifications). */
export const smsEnabled = () => sendchampReady() || !!at;

/** What's configured (no secrets): for the protected diagnostics route. */
export function smsConfigSummary() {
  return {
    provider: sendchampReady() ? 'sendchamp' : at ? 'africastalking' : 'none', fallback: sendchampReady() && at ? 'africastalking' : null,
    sendchampKeySet: sendchampReady(), senderName: env.SENDCHAMP_SENDER_NAME, route: env.SENDCHAMP_ROUTE,
  };
}

export type SmsHealth = { ok: boolean; state: 'ok' | 'auth_failure' | 'unreachable' | 'not_configured'; provider: string; balance?: unknown; detail?: string };

/** Free check against Sendchamp's wallet balance endpoint: wrong key or low credit. */
export async function smsHealth(): Promise<SmsHealth> {
  if (!sendchampReady()) return at ? { ok: true, state: 'ok', provider: 'africastalking', detail: 'Africa’s Talking configured (not checked)' } : { ok: false, state: 'not_configured', provider: 'none', detail: 'Set SENDCHAMP_API_KEY' };
  try {
    const res = await fetch(`${env.SENDCHAMP_BASE_URL}/wallet/wallet_balance`, { method: 'POST', headers: scHeaders(), signal: AbortSignal.timeout(15_000) });
    const json: any = await res.json().catch(() => null);
    if (res.status === 401) return { ok: false, state: 'auth_failure', provider: 'sendchamp', detail: 'API key rejected' };
    if (!res.ok || json?.status !== 'success') return { ok: false, state: 'unreachable', provider: 'sendchamp', detail: json?.message ?? `HTTP ${res.status}` };
    const d = json.data ?? {};
    // Shown in the business currency (naira) when Sendchamp gives it, else in the wallet currency.
    // Sendchamp answers { data: { business_name, wallet_balance: "19999.995" } } (naira); older docs show details.business_amount.
    const raw = d.wallet_balance ?? d.details?.business_amount ?? d.available_balance;
    const balance = raw != null && raw !== '' && Number.isFinite(Number(raw)) ? `₦${Number(raw).toLocaleString('en-NG', { maximumFractionDigits: 2 })}` : '';
    return { ok: true, state: 'ok', provider: 'sendchamp', balance, detail: `Sender: ${env.SENDCHAMP_SENDER_NAME} · route: ${env.SENDCHAMP_ROUTE}` };
  } catch (err) { return { ok: false, state: 'unreachable', provider: 'sendchamp', detail: String((err as Error)?.message ?? err) }; }
}

/** Startup self-check (free): shows a wrong key or low credit in the logs right away. */
export async function checkSmsCredentials() {
  // The sandbox account accepts messages but never delivers them to real phones.
  if (at && isProd && env.AT_USERNAME === 'sandbox') logger.error("AT_USERNAME is 'sandbox': Africa's Talking will not deliver to real phones. Set your live username.");
  if (!sendchampReady()) { if (isProd && !at) logger.error('SENDCHAMP_API_KEY is not set: no SMS will be sent'); return; }
  const h = await smsHealth();
  if (h.state === 'auth_failure') logger.error('Sendchamp API key REJECTED: SMS will not send until SENDCHAMP_API_KEY is fixed');
  else if (h.state === 'unreachable') logger.warn({ detail: h.detail }, 'Sendchamp credential check failed');
  else logger.info({ balance: h.balance, sender: env.SENDCHAMP_SENDER_NAME, route: env.SENDCHAMP_ROUTE }, 'Sendchamp credentials OK');
}
