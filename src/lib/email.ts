import { Resend } from 'resend';
import { env } from '../config/env';
import { MAILBOXES, type Mailbox } from './mailboxes';
import { logger } from './logger';
import { emailGate, logMessage } from './messageControl';

const resend = env.RESEND_API_KEY ? new Resend(env.RESEND_API_KEY) : null;
export const emailEnabled = () => !!resend;

export type EmailMessage = {
  to: string; subject: string; html: string; text?: string;
  /** Display name to send as, keeping the address from EMAIL_FROM ("RentCreeb Deals" <no-reply@…>). */
  fromName?: string; replyTo?: string; headers?: Record<string, string>;
  /** Files to attach: base64 content (used for data-access exports). */
  attachments?: { filename: string; content: string }[];
  /** Send from one of RentCreeb's mailboxes (lib/mailboxes) instead of EMAIL_FROM; replies go there too unless replyTo is set. */
  sender?: Mailbox;
  /** Which automatic message this is (console → Automatic messages): the admin's on/off and wording apply, and it is logged. */
  key?: string;
};

/** For user-supplied text put into an email's HTML: names, titles, notes. */
export const escapeHtml = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
/** One line, no control characters (subjects and display names: no header tricks, no fake multi-line senders). */
const oneLine = (v: string, max: number) => v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * Emails that someone who is not signed in can cause (contact form, waitlist): at most PER_DAY to one address a day,
 * so the forms can't be used to flood a stranger's inbox. Per instance, in memory.
 */
const PER_DAY = 3;
const outsideSends = new Map<string, { n: number; day: string }>();
export function allowOutsideSend(to: string) {
  const day = new Date().toISOString().slice(0, 10); const k = to.trim().toLowerCase();
  const e = outsideSends.get(k);
  if (!e || e.day !== day) { outsideSends.set(k, { n: 1, day }); if (outsideSends.size > 50_000) outsideSends.clear(); return true; }
  if (e.n >= PER_DAY) return false;
  e.n += 1; return true;
}

/** EMAIL_FROM with a different display name. */
export function fromAddress(name?: string | null) {
  if (!name?.trim()) return env.EMAIL_FROM;
  const addr = /<([^>]+)>/.exec(env.EMAIL_FROM)?.[1] ?? env.EMAIL_FROM;
  return `${oneLine(name, 80).replace(/["<>]/g, '')} <${addr}>`;
}

/** A mailbox as a From address, with its own display name or the one given. */
const mailboxFrom = (box: Mailbox, name?: string | null) => `${oneLine(name?.trim() || MAILBOXES[box].name, 80).replace(/["<>]/g, '')} <${box === 'billing' ? env.BILLING_EMAIL : MAILBOXES[box].address}>`;
const mailboxAddress = (box: Mailbox) => (box === 'billing' ? env.BILLING_EMAIL : MAILBOXES[box].address);

const payload = (m: EmailMessage) => ({
  from: m.sender ? mailboxFrom(m.sender, m.fromName) : fromAddress(m.fromName), to: m.to, subject: oneLine(m.subject, 200), html: m.html,
  ...(m.text ? { text: m.text } : {}), ...(m.replyTo ? { replyTo: m.replyTo } : m.sender ? { replyTo: mailboxAddress(m.sender) } : {}), ...(m.headers ? { headers: m.headers } : {}),
  ...(m.attachments?.length ? { attachments: m.attachments } : {}),
});

/** Reserved domains (RFC 2606 / 6761) used by demo and test accounts: mail to them can never be delivered. */
export function undeliverable(to: string) {
  const domain = String(to).trim().toLowerCase().split('@').pop() ?? '';
  return /\.(test|invalid|localhost|example)$/.test(domain) || /(^|\.)example\.(com|net|org)$/.test(domain);
}

/**
 * Every automatic email gets the branded layout (with the house design), and the admin's text above / below the
 * built-in content for that message (console → Automatic messages). Emails already laid out are left as they are.
 */
type Dresser = { layout: (inner: string) => string; text: (src: string, vars: Record<string, unknown>) => string };
let dresser: Dresser | null = null;
/** services/mailing registers its layout here when it loads (no import cycle between the two). */
export function setEmailDresser(d: Dresser) { dresser = d; }

async function dressUp(html: string, subject: string, meta?: Record<string, any>) {
  if (!dresser) return html;
  if (!/<html[\s>]/i.test(html)) html = dresser.layout(html);
  if (meta?.intro || meta?.outro) {
    const part = (t?: string) => (t?.trim() ? dresser!.text(t, { subject }) : '');
    html = html.replace(/<!--rc:content-->([\s\S]*)<!--\/rc:content-->/, (_m, inner: string) => `<!--rc:content-->${part(meta.intro)}${inner}${part(meta.outro)}<!--/rc:content-->`);
  }
  return html;
}

/** Transactional email. Never throws (logs instead). */
/** Never throws; resolves true when the provider accepted the email. */
export async function sendEmail(to: string, subject: string, html: string, extra: Omit<EmailMessage, 'to' | 'subject' | 'html'> = {}): Promise<boolean> {
  const { key: msgKey, ...rest } = extra;
  const key = msgKey ?? 'email.other';
  // Demo / test accounts (@rentcreeb.test, example.com…) can never receive mail: sending would only bounce and hurt
  // our sender reputation.
  if (undeliverable(to)) { logger.debug({ to, subject }, 'email skipped: reserved test domain'); return false; }
  const gate: { send: boolean; subject: string; reason?: string; meta?: Record<string, any> } = await emailGate(msgKey, subject).catch(() => ({ send: true, subject }));
  if (!gate.send) { logMessage({ key, channel: 'email', recipient: to, subject, status: 'skipped', reason: gate.reason }); return false; }
  subject = gate.subject;
  html = await dressUp(html, subject, key.startsWith('email.') ? gate.meta : undefined);
  if (!resend) { logger.debug({ to, subject }, '[DEV EMAIL skipped]'); logMessage({ key, channel: 'email', recipient: to, subject, status: 'skipped', reason: 'Email not set up (RESEND_API_KEY)' }); return false; }
  try {
    const { error } = await resend.emails.send(payload({ to, subject, html, ...rest }) as any);
    if (error) { logger.error({ err: error, subject }, 'email failed'); logMessage({ key, channel: 'email', recipient: to, subject, status: 'failed', reason: error.message }); return false; }
    logMessage({ key, channel: 'email', recipient: to, subject, status: 'sent' });
    return true;
  } catch (err) { logger.error({ err }, 'email failed'); logMessage({ key, channel: 'email', recipient: to, subject, status: 'failed', reason: String((err as Error)?.message ?? err) }); return false; }
}

/** Up to 100 emails in one API call. Returns the provider id per message (same order) or throws. */
export async function sendEmailBatch(messages: EmailMessage[]): Promise<string[]> {
  if (!resend) throw new Error('Email is not configured (RESEND_API_KEY)');
  if (!messages.length) return [];
  const { data, error } = await resend.batch.send(messages.map(payload) as any);
  if (error) throw Object.assign(new Error(error.message), { statusCode: (error as any).statusCode, name: (error as any).name });
  return (data?.data ?? []).map((d) => d.id);
}
