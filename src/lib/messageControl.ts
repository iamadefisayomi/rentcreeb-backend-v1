import { db } from './supabase';
import { logger } from './logger';
import { ALERT_GROUPS, ALERT_TYPES } from './alertTypes.generated';

/**
 * Admin control of every automatic message (migration 073; console → Automatic messages).
 * No settings row means the built-in behaviour. Until 073 runs everything behaves exactly as before.
 * Sign-in, password, verification and security messages can be reworded but never switched off: people would be
 * locked out, or not told when someone else gets into their account.
 */
export type Channel = 'inApp' | 'push' | 'email' | 'sms' | 'whatsapp';
export type MessageKind = 'alert' | 'email' | 'ops';
export type MessageDef = { key: string; kind: MessageKind; group: string; label: string; audience: string; trigger: string; required?: boolean; examples?: string[]; channels?: Channel[] };

const E = (name: string, group: string, label: string, audience: string, trigger: string, required = false): MessageDef =>
  ({ key: `email.${name}`, kind: 'email', group, label, audience, trigger, required, channels: ['email'] });

export const EMAIL_GROUPS = [
  ['account_emails', 'Account & sign-in emails'], ['website_emails', 'Website forms'], ['invite_emails', 'Invitations & documents'],
  ['support_emails', 'Support'], ['careers_emails', 'Careers'], ['staff_emails', 'Sent by staff'],
] as const;

export const EMAILS: MessageDef[] = [
  E('verify', 'account_emails', 'Verify your email address', 'New website user', 'Signs up on the website', true),
  E('change_email', 'account_emails', 'Confirm your new email address', 'User (new address)', 'Support changes their email', true),
  E('password_reset', 'account_emails', 'Reset your password', 'User', 'Asks to reset their password', true),
  E('code_2fa', 'account_emails', 'Sign-in / two-factor code', 'User', 'Needs a one-time code by email', true),
  E('data_export', 'account_emails', 'Your RentCreeb data', 'User', 'Asks for a copy of their data', true),
  E('waitlist_welcome', 'website_emails', 'You’re on the waitlist', 'Visitor', 'Joins the waitlist'),
  E('waitlist_staff', 'website_emails', 'New waitlist signup (to staff)', 'Contact inbox', 'Someone joins the waitlist'),
  E('contact_staff', 'website_emails', 'New contact message (to staff)', 'Contact inbox', 'Contact form is sent'),
  E('contact_ack', 'website_emails', 'We got your message', 'Visitor', 'Sends the contact form'),
  E('newsletter_confirm', 'website_emails', 'Confirm your subscription', 'Visitor', 'Subscribes to the newsletter'),
  E('tenant_invite', 'invite_emails', 'You’ve been invited to RentCreeb', 'Tenant (not on the app yet)', 'Landlord adds a tenant by email'),
  E('team_invite', 'invite_emails', 'Team invitation', 'Invitee', 'Someone invites them to a team'),
  E('agreement_signer', 'invite_emails', 'Agreement to sign', 'Signer', 'An agreement is sent to them'),
  E('guarantor', 'invite_emails', 'Guarantor undertaking to sign', 'Guarantor', 'A guarantor form is sent'),
  E('bizdoc', 'invite_emails', 'Quote / invoice sent', 'Business client', 'A business sends a quote or invoice'),
  E('enquiry', 'invite_emails', 'New enquiry', 'Service provider', 'Someone enquires about their services'),
  E('rent_reminder', 'invite_emails', 'Rent reminder (landlord’s schedule)', 'Tenant', 'Landlord’s reminder schedule picks email'),
  E('support_new', 'support_emails', 'New support ticket (to staff)', 'Support inbox', 'User opens a ticket'),
  E('support_reply_staff', 'support_emails', 'User replied on a ticket (to staff)', 'Support inbox', 'User replies on a ticket'),
  E('support_update_user', 'support_emails', 'Support replied / resolved / closed', 'User', 'Staff answers or changes a ticket'),
  E('assistant_agent', 'support_emails', 'Chat assigned to you (to staff)', 'Support agent', 'The assistant hands a chat to an agent'),
  E('assistant_handover', 'support_emails', 'Chat waiting, no agent online (to staff)', 'Support inbox', 'No agent is online for a handover'),
  E('careers_applicant', 'careers_emails', 'Application updates', 'Applicant', 'Each hiring stage (received, interview, offer, hired…)'),
  E('careers_team', 'careers_emails', 'New application / reply (to staff)', 'Careers inbox', 'Someone applies or replies'),
  E('admin_message', 'staff_emails', 'Message from staff', 'User', 'An admin emails a user from their page'),
  E('broadcast', 'staff_emails', 'Broadcast (email copy)', 'Users', 'An admin broadcast with email ticked'),
];

export const OPS_RULES: MessageDef[] = ([
  ['payment_mismatch', 'Payment mismatch', 'Paystack amount, currency or reference differs from our record (not credited)'],
  ['payment_settlement_failed', 'Payment settlement failed', 'A paid payment could not be applied'],
  ['payment_risk', 'Payment needs review', 'A payment scores high on fraud risk'],
  ['http_5xx_rate', 'Server errors', 'Server error rate is high over 5 minutes'],
  ['http_latency_p95', 'Slow responses', '95th percentile response time is high'],
  ['event_loop_lag', 'Server busy', 'CPU-bound work is delaying requests'],
  ['memory', 'Memory high', 'Memory use passes ALERT_MEMORY_MB'],
  ['jobs_failing', 'Scheduled jobs failing', 'A background job keeps failing'],
  ['jobs_stuck', 'Scheduled jobs stuck', 'A background job runs over 30 minutes'],
  ['auth_failures', 'Rejected sign-ins', 'Many rejected sign-ins (possible credential stuffing)'],
  ['rate_limited', 'Rate limiting spike', 'Many requests rate-limited'],
  ['sms_failed', 'SMS failing', 'SMS failed on every provider'],
  ['webhook_bad_signature', 'Bad Paystack webhooks', 'Paystack webhooks with a bad signature'],
] as const).map(([k, label, trigger]) => ({ key: `ops.${k}`, kind: 'ops' as const, group: 'ops', label, audience: 'Alert inbox', trigger, channels: ['email' as Channel] }));

export const ALERTS: MessageDef[] = ALERT_TYPES.map((a) => ({
  key: `alert.${a.type}`, kind: 'alert', group: a.group, label: a.label, audience: 'App user', trigger: a.examples.length ? a.examples.join(' · ') : 'See the type name',
  examples: a.examples, required: a.type === 'security_alert', channels: ['inApp', 'push', 'email', 'sms', 'whatsapp'],
}));

export const GROUPS: [string, string][] = [...ALERT_GROUPS.map(([k, n]) => [k, n] as [string, string]), ...EMAIL_GROUPS.map(([k, n]) => [k, n] as [string, string]), ['ops', 'Staff alerts']];
export const CATALOGUE: MessageDef[] = [...ALERTS, ...EMAILS, ...OPS_RULES];
const BY_KEY = new Map(CATALOGUE.map((m) => [m.key, m]));
export const messageDef = (key: string) => BY_KEY.get(key) ?? (key.startsWith('alert.') ? { key, kind: 'alert' as const, group: 'community', label: key.slice(6).replace(/_/g, ' '), audience: 'App user', trigger: '', channels: ['inApp', 'push', 'email', 'sms', 'whatsapp'] as Channel[] } : undefined);

export type MessageSetting = { key: string; enabled: boolean; channels: Partial<Record<Channel, boolean>>; subject: string | null; body: string | null; meta: Record<string, any>; updated_at?: string };
export type GlobalSetting = { emailPaused: boolean; smsPaused: boolean; alertEmails: string[] | null; opsCooldownMin: number };

let cache: { at: number; rows: Map<string, MessageSetting>; ok: boolean } = { at: 0, rows: new Map(), ok: false };
let loading: Promise<void> | null = null;
const TTL = 30_000;

async function load() {
  const { data, error } = await db.from('message_settings').select('key, enabled, channels, subject, body, meta, updated_at');
  cache = { at: Date.now(), rows: new Map((data ?? []).map((r: any) => [r.key, r])), ok: !error };
}
/** Settings, at most 30 s old (one API instance; the admin endpoints refresh it at once). Never throws. */
export async function settings() {
  if (Date.now() - cache.at > TTL) {
    loading ??= load().catch((err) => { logger.warn({ err }, 'message settings not loaded'); cache.at = Date.now(); }).finally(() => { loading = null; });
    await loading;
  }
  return cache;
}
export const refreshSettings = async () => { cache.at = 0; await settings(); };
/** Staff-alert quiet period from the last loaded settings, without waiting (alerts must record at once). */
/** The house email design (console → Email design): applied under every email's own design. Raw; mailing cleans it. */
export const cachedHouseDesign = (): Record<string, unknown> => (cache.rows.get('_global')?.meta?.design as Record<string, unknown>) ?? {};
/** Alert types a switched-on flow has taken over (kept up to date by the flow engine). */
let replaced = new Set<string>();
export const setReplacedAlerts = (types: Set<string>) => { replaced = types; };
export const replacedAlerts = () => replaced;
export const cachedOpsCooldown = () => Number(cache.rows.get('_global')?.meta?.opsCooldownMin) || undefined;

export async function setting(key: string): Promise<MessageSetting | undefined> { return (await settings()).rows.get(key); }
export async function globalSetting(): Promise<GlobalSetting> {
  const m = (await setting('_global'))?.meta ?? {};
  return { emailPaused: !!m.emailPaused, smsPaused: !!m.smsPaused, alertEmails: Array.isArray(m.alertEmails) ? m.alertEmails : null, opsCooldownMin: Number(m.opsCooldownMin) || 30 };
}

/** {{name}} placeholders; unknown ones are left out. */
export const fill = (tpl: string, vars: Record<string, string>) => tpl.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => vars[k] ?? '');

/** Should this email go out? Required ones always do. Returns the subject to use (the admin's wording, if any). */
export async function emailGate(key: string | undefined, subject: string): Promise<{ send: boolean; reason?: string; subject: string; meta?: Record<string, any> }> {
  if (!key) return { send: true, subject };
  const def = messageDef(key);
  const s = await setting(key);
  const meta = s?.meta;
  const subj = s?.subject?.trim() && key.startsWith('email.') ? fill(s.subject, { subject }) : subject;
  // Staff alerts are switched in monitor.raise (and never stopped by the email pause: that is when they matter).
  if (def?.required || key === 'alert.security_alert' || key.startsWith('ops.')) return { send: true, subject: subj, meta };
  if ((await globalSetting()).emailPaused) return { send: false, reason: 'All email paused by admin', subject: subj };
  if (s && !s.enabled) return { send: false, reason: 'Switched off by admin', subject: subj };
  return { send: true, subject: subj, meta };
}

/** Writes a delivery row (best effort; before 073 it does nothing). Recipients are kept for 90 days. */
export function logMessage(row: { key: string; channel: 'email' | 'sms' | 'whatsapp'; recipient?: string | null; subject?: string | null; status: 'sent' | 'failed' | 'skipped'; reason?: string | null }) {
  if (!cache.ok) return;
  void db.from('message_log').insert({ ...row, subject: row.subject?.slice(0, 200) ?? null, reason: row.reason?.slice(0, 200) ?? null }).then(() => undefined, () => undefined);
}

/** Scheduler: keeps the delivery log to 90 days. */
export async function pruneMessageLog() {
  await db.from('message_log').delete().lt('created_at', new Date(Date.now() - 90 * 864e5).toISOString());
}
