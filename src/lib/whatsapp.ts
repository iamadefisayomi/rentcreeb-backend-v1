import { createHmac, timingSafeEqual } from 'crypto';
import { logger } from './logger';
import { toIntl } from './sms';

/**
 * WhatsApp through Meta's own WhatsApp Cloud API. Messages RentCreeb starts must use templates approved in Meta's
 * WhatsApp Manager; the names below must match them:
 *   rentcreeb_alert  (Utility)        body: {{1}} = title, {{2}} = details
 *   rentcreeb_code   (Authentication) body: {{1}} = code, with a "Copy code" button
 * Read from process.env: WHATSAPP_TOKEN (a permanent system-user token), WHATSAPP_PHONE_NUMBER_ID,
 * WHATSAPP_APP_SECRET (checks webhook signatures), WHATSAPP_VERIFY_TOKEN (webhook setup), WHATSAPP_OTP=on to send
 * sign-up codes by WhatsApp first (SMS stays the fallback).
 */
const GRAPH = 'https://graph.facebook.com/v23.0';
const cfg = () => ({
  token: process.env.WHATSAPP_TOKEN?.trim(),
  phoneId: process.env.WHATSAPP_PHONE_NUMBER_ID?.trim(),
  lang: process.env.WHATSAPP_TEMPLATE_LANG?.trim() || 'en',
});

export const whatsappReady = () => !!(cfg().token && cfg().phoneId);
export const whatsappOtpOn = () => whatsappReady() && process.env.WHATSAPP_OTP === 'on';

type Result = { ok: boolean; id?: string; error?: string };

/** Template text values: WhatsApp refuses new lines, tabs and 4+ spaces inside parameters. */
const param = (s: string, max: number) => ({ type: 'text', text: s.replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ').trim().slice(0, max) || '-' });

async function sendTemplate(phone: string, name: string, components: unknown[]): Promise<Result> {
  const { token, phoneId, lang } = cfg();
  if (!token || !phoneId) return { ok: false, error: 'not_configured' };
  try {
    const res = await fetch(`${GRAPH}/${phoneId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: toIntl(phone), type: 'template', template: { name, language: { code: lang }, components } }),
      signal: AbortSignal.timeout(15_000),
    });
    const j: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      // 131026: not a WhatsApp number / can't receive. 132001: template missing or not approved.
      logger.warn({ code: j.error?.code, msg: j.error?.message, template: name }, 'whatsapp send failed');
      return { ok: false, error: String(j.error?.code ?? res.status) };
    }
    return { ok: true, id: j.messages?.[0]?.id };
  } catch (err) {
    logger.warn({ err, template: name }, 'whatsapp unreachable');
    return { ok: false, error: 'unreachable' };
  }
}

/** A notification (title + details) as the approved rentcreeb_alert template. */
export const sendWhatsappAlert = (phone: string, title: string, body: string) =>
  sendTemplate(phone, 'rentcreeb_alert', [{ type: 'body', parameters: [param(title, 120), param(body, 700)] }]);

/** A one-time code as the approved rentcreeb_code authentication template (copy-code button). */
export const sendWhatsappCode = (phone: string, code: string) =>
  sendTemplate(phone, 'rentcreeb_code', [
    { type: 'body', parameters: [param(code, 15)] },
    { type: 'button', sub_type: 'url', index: '0', parameters: [param(code, 15)] },
  ]);

/** Meta signs webhook bodies with the app secret (X-Hub-Signature-256: sha256=<hex>). */
export function validWhatsappSignature(raw: Buffer, header: string | undefined) {
  const secret = process.env.WHATSAPP_APP_SECRET?.trim();
  if (!secret || !header?.startsWith('sha256=')) return false;
  const want = Buffer.from(createHmac('sha256', secret).update(raw).digest('hex'));
  const got = Buffer.from(header.slice(7));
  return want.length === got.length && timingSafeEqual(want, got);
}
