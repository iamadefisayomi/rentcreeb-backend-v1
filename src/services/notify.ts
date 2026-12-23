import { Expo } from 'expo-server-sdk';
import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import { sendEmail } from '../lib/email';
import { sendSms } from '../lib/sms';
import { sendWhatsappAlert, whatsappReady } from '../lib/whatsapp';
import { layout, render } from './mailing';
import { mailboxForType } from '../lib/mailboxes';
import { fill, globalSetting, logMessage, replacedAlerts, setting, type Channel } from '../lib/messageControl';
import { emitAppEvent } from '../lib/events';

const expo = new Expo();

/** Preference keys shown in Settings → Notification Settings, with their defaults (Figma 4642:1008). */
export const NOTIFICATION_DEFAULTS = {
  all: true,
  inspection_confirmations: true, booking_reminders: true, cancellations: true,
  payment_confirmations: true, rentsave_deductions: true, escrow_updates: true, refund_status: true,
  ticket_status: true, artisan_assigned: true, repair_completed: false,
  new_messages: true, message_reminders: false,
  new_review: true, review_reminders: false,
  platform_updates: true, tips: false, promotions: false,
  channel_push: true, channel_email: true, channel_sms: false,
  /** WhatsApp alerts (Meta Cloud API). Off until the person turns it on: that is their opt-in. */
  channel_whatsapp: false,
} as const;
export type NotificationPrefKey = keyof typeof NOTIFICATION_DEFAULTS;

/** Which preference gates the push for each notification type. Unlisted types always push. */
const TYPE_PREF: Record<string, NotificationPrefKey> = {
  booking_request: 'inspection_confirmations', booking_confirmed: 'inspection_confirmations', inspection_done: 'inspection_confirmations',
  booking_cancelled: 'cancellations',
  shortlet_request: 'inspection_confirmations', shortlet_confirmed: 'inspection_confirmations', shortlet_reminder: 'booking_reminders',
  shortlet_cancelled: 'cancellations', shortlet_review: 'review_reminders',
  payment_success: 'payment_confirmations', rent_paid: 'payment_confirmations', rent_reminder: 'payment_confirmations', late_fee: 'payment_confirmations',
  price_drop: 'platform_updates',
  subscription_active: 'payment_confirmations', cotenancy_payment: 'payment_confirmations', subscription_expired: 'payment_confirmations',
  rentsave: 'rentsave_deductions',
  payment_released: 'escrow_updates', revision_requested: 'escrow_updates', revision_approved: 'escrow_updates', revision_rejected: 'escrow_updates',
  maintenance_request: 'ticket_status', maintenance_update: 'ticket_status',
  new_quote: 'artisan_assigned', quote_accepted: 'artisan_assigned', job_started: 'artisan_assigned', job_alert: 'artisan_assigned',
  job_complete: 'repair_completed',
  message: 'new_messages', incoming_call: 'new_messages', missed_call: 'new_messages',
  new_review: 'new_review', review_reply: 'new_review',
  verified: 'platform_updates', tenancy_added: 'platform_updates', report_submitted: 'platform_updates',
};

/** Notification Center filter tabs. Types not listed fall under "account". */
export const NOTIFICATION_CATEGORIES = ['payments', 'bookings', 'maintenance', 'messages', 'reviews', 'account'] as const;
export type NotificationCategory = typeof NOTIFICATION_CATEGORIES[number];
const CATEGORY_TYPES: Record<Exclude<NotificationCategory, 'account'>, string[]> = {
  payments: ['payment_success', 'rent_paid', 'rent_reminder', 'late_fee', 'subscription_active', 'subscription_expiring', 'subscription_expired', 'rentsave', 'payment_released', 'revision_requested', 'revision_approved', 'revision_rejected', 'cotenancy_payment'],
  bookings: ['booking_request', 'booking_confirmed', 'booking_cancelled', 'inspection_done', 'shortlet_request', 'shortlet_confirmed', 'shortlet_reminder', 'shortlet_cancelled', 'shortlet_review'],
  maintenance: ['maintenance_request', 'maintenance_update', 'maintenance_escalated', 'job_alert', 'new_quote', 'quote_accepted', 'job_started', 'job_complete', 'report_submitted', 'report_approved', 'report_rejected', 'report_countered'],
  messages: ['message', 'incoming_call', 'missed_call'],
  reviews: ['new_review', 'review_reply'],
};
export const categoryOf = (type: string): NotificationCategory =>
  (Object.keys(CATEGORY_TYPES) as (keyof typeof CATEGORY_TYPES)[]).find((c) => CATEGORY_TYPES[c].includes(type)) ?? 'account';
export const typesOf = (c: Exclude<NotificationCategory, 'account'>) => CATEGORY_TYPES[c];
export const knownTypes = () => Object.values(CATEGORY_TYPES).flat();

/** Would this person want this alert type pushed / emailed (their "all" switch and the per-type switch)? */
export const typeAllowed = (prefs: Record<string, boolean>, type: string) => {
  const gate = TYPE_PREF[type];
  return prefs.all !== false && !(gate && !prefs[gate]);
};
export const resolvePrefs = (stored: unknown) => ({ ...NOTIFICATION_DEFAULTS, ...((stored as object) ?? {}) }) as Record<NotificationPrefKey, boolean>;

/**
 * In-app notification + Expo push. Never throws.
 * The in-app inbox always records the notification; the user's preferences only decide whether it is pushed.
 */
export async function notify(userId: string, type: string, title: string, body: string, data: Record<string, unknown> = {}) {
  // Flows can start from any alert (console → Flows), whether or not the alert itself is switched off.
  emitAppEvent(`alert.${type}`, userId, { ...data, title, body });
  // A switched-on flow has taken this alert over: it sends instead (security alerts can never be taken over).
  if (type !== SECURITY_TYPE && replacedAlerts().has(type)) return;
  try {
    // Console → Automatic messages: the admin can switch a type off, reword it, or pick its channels.
    // Security alerts can be reworded but always go out on every channel the person has.
    const rule = await setting(`alert.${type}`).catch(() => undefined);
    const isSecurity = type === SECURITY_TYPE;
    if (rule && !rule.enabled && !isSecurity) return;
    if (rule?.subject?.trim()) title = fill(rule.subject, { title, body }).slice(0, 200) || title;
    if (rule?.body?.trim()) body = fill(rule.body, { title, body }).slice(0, 2000) || body;
    const ch = (c: Channel) => (isSecurity ? undefined : rule?.channels?.[c]);
    if (ch('inApp') !== false) await db.from('notifications').insert({ user_id: userId, type, title, body, data });
    const { data: p } = await db.from('profiles').select('first_name, email, phone, phone_verified, expo_push_token, notification_prefs').eq('id', userId).maybeSingle();
    if (!p) return;
    const prefs = resolvePrefs(p.notification_prefs);
    const gate = TYPE_PREF[type];
    const security = type === SECURITY_TYPE;
    // Security alerts always go out; everything else follows "All notifications" and the per-type switch.
    const wanted = security || (prefs.all && !(gate && !prefs[gate]));
    if (!wanted) return;
    // Email / SMS in the background: the action that triggered this doesn't wait for them.
    void sendOffPlatform(userId, p, type, title, body, prefs, security, data.noSms === true, {
      email: ch('email'), sms: ch('sms'), whatsapp: ch('whatsapp'), emailHtml: rule?.meta?.emailHtml,
    });
    const token = p.expo_push_token;
    if (ch('push') !== false && (security || prefs.channel_push) && token && Expo.isExpoPushToken(token))
      // `type` rides along so the app can route a tapped push the same way as an in-app notification.
      await expo.sendPushNotificationsAsync([{ to: token, title, body, data: { ...data, type }, sound: 'default' }]);
  } catch (err) {
    logger.error({ err, userId, type }, 'notify failed');
  }
}

// ───────── Email & SMS alerts (Settings → Notifications → Email / SMS) ─────────
export const SECURITY_TYPE = 'security_alert';
/** Chat and calls are push-only: far too frequent for email or SMS. */
const NO_EMAIL = new Set(['message', 'incoming_call', 'missed_call']);
/** SMS costs money per message: only the important, time-sensitive alerts. */
const SMS_TYPES = new Set([
  SECURITY_TYPE, 'payment_success', 'rent_paid', 'rent_reminder', 'late_fee', 'payment_released',
  'booking_confirmed', 'booking_cancelled', 'subscription_expiring', 'subscription_expired', 'shortlet_confirmed', 'shortlet_cancelled', 'shortlet_request',
]);
/** What the built-in alert sends on, before admin overrides (used when a flow takes an alert over). */
export const builtInChannels = (type: string) => ({ inApp: true, push: true, email: !NO_EMAIL.has(type), sms: SMS_TYPES.has(type), whatsapp: SMS_TYPES.has(type) });
const SMS_PER_DAY = 10;
const smsSent = new Map<string, number>(); // "user:day" → count (resets daily; protects against runaway SMS cost)
/** Shared daily SMS / WhatsApp allowance per person (alerts and flows together). True = may send one more. */
export function takeTextQuota(userId: string, channel: 'sms' | 'whatsapp') {
  const key = `${channel === 'whatsapp' ? 'wa:' : ''}${userId}:${new Date().toISOString().slice(0, 10)}`;
  const n = smsSent.get(key) ?? 0;
  if (n >= SMS_PER_DAY) return false;
  smsSent.set(key, n + 1);
  if (smsSent.size > 50_000) smsSent.clear();
  return true;
}

async function sendOffPlatform(userId: string, p: any, type: string, title: string, body: string, prefs: Record<string, boolean>, security: boolean, noSms = false,
  admin: { email?: boolean; sms?: boolean; whatsapp?: boolean; emailHtml?: string } = {}) {
  try {
    // Admin channel choice overrides the built-in list (email: everything but chat/calls; SMS/WhatsApp: SMS_TYPES).
    const g = await globalSetting().catch(() => ({ smsPaused: false }));
    const textOk = security || !g.smsPaused;
    const smsType = (c: 'sms' | 'whatsapp') => (admin[c] ?? SMS_TYPES.has(type)) && textOk;
    if (p.email && admin.email !== false && (security || (prefs.channel_email && (admin.email === true || !NO_EMAIL.has(type))))) {
      const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
      const inner = `<p style="margin:0 0 12px">Hi ${esc(p.first_name || 'there')},</p>
        <p style="margin:0 0 8px;font-size:17px;font-weight:bold">${esc(title)}</p>
        <p style="margin:0 0 16px">${esc(body).replace(/\n/g, '<br>')}</p>
        <p style="margin:0;font-size:12px;color:#6b7280">${security ? 'If this wasn\'t you, change your password now and contact RentCreeb Support.' : 'You get these emails because Email alerts are on in Settings → Notifications in the RentCreeb app.'}</p>`;
      // The admin's own email template for this alert, if any: {{title}} and {{body}} carry the real details.
      const html = admin.emailHtml?.trim()
        ? render({ subject: title, preheader: body.slice(0, 90), kind: 'service', track: false,
          html: admin.emailHtml.replace(/\{\{\s*title\s*\}\}/gi, esc(title)).replace(/\{\{\s*body\s*\}\}/gi, esc(body).replace(/\n/g, '<br>')) },
          { email: p.email, first_name: p.first_name, last_name: null, attributes: {}, token: 'service' }).html
        : layout(inner, { kind: 'service', preheader: body.slice(0, 90) });
      await sendEmail(p.email, title, html, { key: `alert.${type}`, ...(mailboxForType(type) ? { sender: mailboxForType(type) } : {}) });
    }
    // WhatsApp first when they turned it on (cheaper, and read more than SMS); SMS only if WhatsApp didn't go out.
    if (!noSms && p.phone && p.phone_verified && smsType('whatsapp') && prefs.channel_whatsapp && whatsappReady()) {
      const key = `wa:${userId}:${new Date().toISOString().slice(0, 10)}`;
      const n = smsSent.get(key) ?? 0;
      if (n < SMS_PER_DAY || security) {
        smsSent.set(key, n + 1);
        const wa = await sendWhatsappAlert(p.phone, title, body);
        logMessage({ key: `alert.${type}`, channel: 'whatsapp', recipient: p.phone, subject: title, status: wa.ok ? 'sent' : 'failed' });
        if (wa.ok) return;
      }
    }
    if (!noSms && p.phone && p.phone_verified && smsType('sms') && (security || prefs.channel_sms)) {
      const key = `${userId}:${new Date().toISOString().slice(0, 10)}`;
      const n = smsSent.get(key) ?? 0;
      if (n >= SMS_PER_DAY && !security) return;
      smsSent.set(key, n + 1);
      if (smsSent.size > 50_000) smsSent.clear();
      const sms = await sendSms(p.phone, `RentCreeb: ${title}. ${body}`.replace(/\s+/g, ' ').slice(0, 300));
      logMessage({ key: `alert.${type}`, channel: 'sms', recipient: p.phone, subject: title, status: sms.ok ? 'sent' : 'failed', reason: sms.ok ? null : String(sms.detail ?? sms.status ?? '') });
    }
  } catch (err) {
    logger.warn({ err, userId, type }, 'email/sms alert failed');
  }
}

/** Account security alert (new sign-in, 2FA or password changed, payout account changed, withdrawal): always delivered. */
export const securityAlert = (userId: string, title: string, body: string, o: { sms?: boolean } = {}) =>
  notify(userId, SECURITY_TYPE, title, body, o.sms === false ? { noSms: true } : {});
