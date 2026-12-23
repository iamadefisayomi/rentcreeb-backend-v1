import { createHash, createHmac } from 'node:crypto';
import { env } from '../config/env';
import { MAILBOXES } from '../lib/mailboxes';
import { db } from '../lib/supabase';
import { badRequest, HttpError } from '../lib/errors';
import { sendEmail } from '../lib/email';
import { logger } from '../lib/logger';
import { deleteFromBunny, signPrivateUrl, uploadToBunny } from '../lib/bunny';
import { contentMatches, storedName } from '../routes/uploads.routes';
import { layout } from './mailing';

/**
 * Hiring (migration 061): applications from rentcreeb.com/careers through to employment.
 *
 *   applied → screening → interview → assessment → references → offer → hired        (or rejected / withdrawn)
 *
 * Admins can move an application to any stage; the order is the usual path, not a rule. Applicants have no account:
 * each application has a secret status-page link (only its sha256 is stored) where they follow progress, read and
 * answer messages, confirm interviews, accept or decline an offer, or withdraw. Files (CVs, attachments, offer
 * letters) go to the private Bunny zone and are only ever shown through short-lived signed links.
 */
export const STAGES = ['applied', 'screening', 'interview', 'assessment', 'references', 'offer', 'hired', 'rejected', 'withdrawn'] as const;
export type Stage = typeof STAGES[number];
export const OPEN_STAGES: Stage[] = ['applied', 'screening', 'interview', 'assessment', 'references', 'offer'];
export const STAGE_LABEL: Record<Stage, string> = {
  applied: 'Applied', screening: 'Screening', interview: 'Interview', assessment: 'Assessment', references: 'Reference checks',
  offer: 'Offer', hired: 'Hired', rejected: 'Not progressing', withdrawn: 'Withdrawn',
};
/** What the applicant sees for each stage. */
export const STAGE_FOR_APPLICANT: Record<Stage, { label: string; about: string }> = {
  applied: { label: 'Application received', about: 'We have your application and will review it soon.' },
  screening: { label: 'Under review', about: 'Our team is reviewing your application.' },
  interview: { label: 'Interview', about: 'We would like to meet you. Interview details appear below.' },
  assessment: { label: 'Assessment', about: 'The next step is a short assessment or task. We will send you the details.' },
  references: { label: 'Reference checks', about: 'We are checking your references.' },
  offer: { label: 'Offer', about: 'We have made you an offer. Please review it below.' },
  hired: { label: 'Hired', about: 'Welcome to RentCreeb! We will guide you through onboarding.' },
  rejected: { label: 'Application closed', about: 'We are not moving forward with your application this time. Thank you for your interest in RentCreeb.' },
  withdrawn: { label: 'Withdrawn', about: 'You withdrew this application.' },
};
/** The steps shown to applicants as a progress line. */
export const APPLICANT_STEPS: Stage[] = ['applied', 'screening', 'interview', 'offer', 'hired'];

/** Onboarding checklist after an offer is accepted. */
export const ONBOARDING_ITEMS: [key: string, label: string][] = [
  ['offer_signed', 'Signed offer / employment contract received'],
  ['id_documents', 'ID and right-to-work documents collected'],
  ['bank_details', 'Bank and payroll details collected'],
  ['guarantor', 'Guarantor / reference forms received'],
  ['start_date', 'Start date confirmed'],
  ['accounts', 'Work email and tool accounts set up'],
  ['equipment', 'Equipment arranged'],
  ['orientation', 'First-day orientation scheduled'],
  ['probation', 'Probation review date set'],
];

export const MISSING_TABLES = 'Apply migration 061_career_applications.sql in Supabase to use hiring';
/** Supabase errors from a missing table become a clear message instead of a 500. */
export function check<T>(r: { data: T; error: any }): T {
  if (r.error) {
    if (/career_|relation|schema cache/i.test(r.error.message ?? '')) throw new HttpError(503, MISSING_TABLES, 'MIGRATION_REQUIRED');
    throw r.error;
  }
  return r.data;
}

// ───────── status-page tokens ─────────
export const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
/**
 * The status-page token is derived from the application id and a version, so every email carries the same working
 * link without the link being stored (only its hash is). A new link = version + 1, and older links stop working.
 */
export const tokenFor = (id: string, version: number) => createHmac('sha256', `${env.OTP_PEPPER}:career-links`).update(`${id}:${version}`).digest('base64url');
export const newToken = (id: string, version = 1) => { const token = tokenFor(id, version); return { token, hash: hashToken(token) }; };
/** The current link for an application (no change). */
export const currentToken = (app: { id: string; token_version?: number | null }) => tokenFor(app.id, app.token_version ?? 1);
/** Issue a new link for an application, cancelling the old one. */
export async function rotateToken(app: { id: string; token_version?: number | null }) {
  const version = (app.token_version ?? 1) + 1;
  const { token, hash } = newToken(app.id, version);
  check(await db.from('career_applications').update({ token_hash: hash, token_version: version }).eq('id', app.id));
  return token;
}
export const statusUrl = (token: string) => `${env.WEB_BASE_URL}/careers/applications/${token}`;
export const adminUrl = (id: string) => `${env.API_PUBLIC_URL ?? ''}/admin/#/career-applications/${id}`;

export async function byToken(token: string) {
  if (!/^[\w-]{30,60}$/.test(token)) throw new HttpError(404, 'This link is not valid. Ask for a new one on the careers page.', 'NOT_FOUND');
  const app = check(await db.from('career_applications').select('*').eq('token_hash', hashToken(token)).maybeSingle());
  if (!app) throw new HttpError(404, 'This link is not valid any more. Ask for a new one on the careers page.', 'NOT_FOUND');
  return app as any;
}

// ───────── files ─────────
const DOCS: Record<string, string> = {
  pdf: 'application/pdf', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
};
export const MAX_FILE = 10 * 1024 * 1024;
export type StoredFile = { path: string; name: string; size: number; mime: string };

/** Check and store one file in the private zone. `cvOnly` allows PDF and Word documents only. */
export async function storeFile(f: Express.Multer.File, folder: string, cvOnly = false): Promise<StoredFile> {
  const ext = f.originalname.split('.').pop()?.toLowerCase() ?? '';
  const declared = f.mimetype === 'image/jpg' ? 'image/jpeg' : f.mimetype;
  const mime = Object.values(DOCS).includes(declared) ? declared : DOCS[ext];
  const allowed = cvOnly ? ['application/pdf', DOCS.doc, DOCS.docx] : Object.values(DOCS);
  if (!mime || !allowed.includes(mime)) throw badRequest(cvOnly ? 'Upload your CV as a PDF or Word document' : 'Attach a PDF, Word document or image', 'BAD_FILE_TYPE');
  if (f.size > MAX_FILE) throw badRequest('Files can be up to 10 MB', 'FILE_TOO_LARGE');
  if (!contentMatches(mime, f.buffer)) throw badRequest(`${f.originalname} is not a valid ${ext.toUpperCase() || 'document'} file`, 'BAD_FILE_CONTENT');
  const name = storedName(f.originalname, mime);
  const { path } = await uploadToBunny(f.buffer, `career-files/${folder}`, name, true, mime);
  return { path, name: f.originalname.slice(0, 120) || name, size: f.size, mime };
}
/** Signed link to a private file, valid for an hour (status pages and the dashboard are opened, then clicked). */
export const fileUrl = (path?: string | null) => (path ? signPrivateUrl(path, 3600) : null);
export const signFiles = (files: unknown) => (Array.isArray(files) ? files : []).map((f: any) => ({ name: f.name, size: f.size, mime: f.mime, url: fileUrl(f.path) }));
export async function removeFiles(paths: (string | null | undefined)[]) {
  await Promise.all(paths.filter(Boolean).map((p) => deleteFromBunny(p!, true).catch((err) => logger.warn({ err, p }, 'career file delete failed'))));
}

// ───────── timeline ─────────
export async function addEvent(applicationId: string, kind: string, body: string | null, o: { meta?: Record<string, unknown>; adminId?: string | null; visible?: boolean } = {}) {
  check(await db.from('career_application_events').insert({
    application_id: applicationId, kind, body, meta: o.meta ?? {}, admin_id: o.adminId ?? null, visible_to_applicant: !!o.visible,
  }));
}
export async function touch(id: string, patch: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  check(await db.from('career_applications').update({ ...patch, last_activity_at: now, updated_at: now }).eq('id', id));
}

// ───────── emails ─────────
const esc = (s: string) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
/** Plain text → safe paragraphs (never trusts HTML in the text). */
export const paras = (text: string) => text.trim().split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px;line-height:1.6">${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
const button = (href: string, label: string) =>
  `<p style="margin:24px 0"><a href="${esc(href)}" style="background:#2563eb;color:#ffffff;padding:12px 22px;border-radius:9px;text-decoration:none;font-weight:bold;display:inline-block">${esc(label)}</a></p>`;
const rows = (pairs: [string, string | null | undefined][]) =>
  `<table role="presentation" style="border-collapse:collapse;margin:0 0 16px">${pairs.filter(([, v]) => v).map(([k, v]) => `<tr><td style="padding:4px 14px 4px 0;color:#64748b;vertical-align:top">${esc(k)}</td><td style="padding:4px 0;font-weight:600">${esc(String(v))}</td></tr>`).join('')}</table>`;

/** Email to the applicant: message, optional details table, and a button to their status page. */
export async function emailApplicant(app: { name: string; email: string }, subject: string, message: string, o: { token?: string | null; details?: [string, string | null | undefined][]; buttonLabel?: string } = {}) {
  const first = app.name.split(/\s+/)[0] || 'there';
  const inner = `<p style="margin:0 0 14px">Hi ${esc(first)},</p>${paras(message)}${o.details ? rows(o.details) : ''}` +
    (o.token ? button(statusUrl(o.token), o.buttonLabel ?? 'View your application') + `<p style="font-size:12px;color:#64748b;margin:0 0 14px">This link is private to you. Keep it to follow your application, reply to us and see any updates.</p>` : '') +
    `<p style="margin:0">The RentCreeb team</p>`;
  return sendEmail(app.email, subject, layout(inner, { kind: 'service', preheader: message.slice(0, 120) }), { key: 'email.careers_applicant', sender: 'careers' });
}

/** Email to the hiring inbox, with a link to the application in the admin dashboard. */
export async function emailTeam(appId: string, subject: string, message: string, details: [string, string | null | undefined][] = [], replyTo?: string) {
  const inner = `${paras(message)}${rows(details)}${env.API_PUBLIC_URL ? button(adminUrl(appId), 'Open in the dashboard') : ''}`;
  return sendEmail(MAILBOXES.careers.address, subject, layout(inner, { kind: 'service' }), { key: 'email.careers_team', sender: 'careers', ...(replyTo ? { replyTo } : {}) });
}

export const MODE_LABEL: Record<string, string> = { video: 'Video call', phone: 'Phone call', in_person: 'In person' };
/** "Tuesday, 6 January 2027, 10:00 am (Lagos time)" */
export const lagosTime = (iso: string) => new Date(iso).toLocaleString('en-GB', {
  timeZone: 'Africa/Lagos', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
}) + ' (Lagos time)';

/** Default email text when an admin moves an application (they can edit it before sending). */
export function stageMessage(stage: Stage, roleTitle: string) {
  switch (stage) {
    case 'screening': return `Thank you for applying for ${roleTitle}. Your application is now being reviewed by our team, and we will be in touch about next steps.`;
    case 'interview': return `Good news: we would like to invite you to interview for ${roleTitle}. We will share the interview details shortly.`;
    case 'assessment': return `Thank you for your time so far. The next step for ${roleTitle} is a short assessment. We will send you the details and how to submit it.`;
    case 'references': return `We are moving forward with your application for ${roleTitle} and would now like to check your references. Please reply with the names, roles and contact details of two professional referees.`;
    case 'offer': return `We are delighted to tell you we are preparing an offer for ${roleTitle}. You will receive the details shortly.`;
    case 'hired': return `Welcome to RentCreeb! We are excited to have you join us as ${roleTitle}. We will be in touch with onboarding details and your first-day plan.`;
    case 'rejected': return `Thank you for your interest in ${roleTitle} and for the time you put into your application. After careful consideration, we have decided not to move forward with your application at this time.\n\nWe will keep your details on file and may contact you about future roles that match your experience. We wish you the very best.`;
    default: return '';
  }
}
