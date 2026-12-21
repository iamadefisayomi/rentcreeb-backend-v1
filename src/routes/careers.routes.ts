import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { db } from '../lib/supabase';
import { badRequest, conflict, HttpError } from '../lib/errors';
import { rateKey } from '../middleware/webRateKey';
import { authenticate } from '../middleware/auth';
import { logger } from '../lib/logger';
import { deleteMeeting } from '../lib/zohoMeeting';
import { listRoles, publicRoles } from '../services/careers';
import {
  APPLICANT_STEPS, MODE_LABEL, STAGE_FOR_APPLICANT, addEvent, byToken, check, emailApplicant, emailTeam, fileUrl, lagosTime,
  currentToken, newToken, signFiles, storeFile, touch, type StoredFile,
} from '../services/careerApplications';

/**
 * Careers endpoints for rentcreeb.com, mounted at /web/careers. Roles are public; applying needs a RentCreeb account
 * (the website asks for Google sign-in first), so applicants can follow every application from their account.
 *   GET  /                                   open roles
 *   GET  /roles/:id                          one open role
 *   POST /apply                              signed in. multipart: fields + optional `cv` file (PDF / Word, 10 MB)
 *   GET  /mine                               signed in. The account's applications, each with its status-page link
 *   POST /status-link                        { email } → emails fresh status-page links (same answer whether or not we know the email)
 *   GET  /applications/:token                the applicant's status page
 *   POST /applications/:token/messages       multipart: body + optional `file`
 *   POST /applications/:token/interviews/:id { response: confirmed | reschedule_requested, note? }
 *   POST /applications/:token/offer          { decision: accept | decline, note? }
 *   POST /applications/:token/withdraw       { reason? }
 */
const r = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 30 } });
const applyLimit = rateLimit({ windowMs: 60 * 60 * 1000, limit: 8, keyGenerator: rateKey, standardHeaders: true, legacyHeaders: false, message: { error: { code: 'RATE_LIMITED', message: 'Too many applications from here. Please try again in an hour.' } } });
const actLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, keyGenerator: rateKey, standardHeaders: true, legacyHeaders: false });
const linkLimit = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, keyGenerator: rateKey, standardHeaders: true, legacyHeaders: false });

/** Applications of an account: linked by user_id (063), or sent from its email before sign-in was needed. Newest first. */
async function accountApplications(userId: string, email: string | null | undefined, cols: string, extra?: (q: any) => any) {
  const esc = (v: string) => v.replace(/[\\%_]/g, (c) => '\\' + c);
  const base = () => db.from('career_applications').select(cols).order('created_at', { ascending: false }).limit(50);
  const [byUser, byEmail] = await Promise.all([
    (extra ? extra(base()) : base()).eq('user_id', userId),
    email ? (extra ? extra(base()) : base()).ilike('email', esc(String(email).toLowerCase())) : Promise.resolve({ data: [], error: null }),
  ]);
  if (byUser.error && !/user_id/.test(byUser.error.message)) check(byUser as any); // a missing 063 column is fine; anything else is not
  const seen = new Set<string>();
  return [...((byUser.error ? [] : byUser.data) ?? []), ...(check(byEmail as any) as any[] ?? [])]
    .filter((a: any) => !seen.has(a.id) && seen.add(a.id))
    .sort((a: any, b: any) => String(b.created_at).localeCompare(String(a.created_at))) as any[];
}

const optText = (max: number) => z.string().trim().max(max).optional().transform((v) => v || null);
const optUrl = z.string().trim().max(500).optional().transform((v) => v || null)
  .refine((v) => !v || /^https?:\/\/\S+$/i.test(v), 'Links must start with http:// or https://');

r.get('/', async (_req, res) => {
  res.set('Cache-Control', 'public, max-age=60');
  res.json({ roles: await publicRoles() });
});

r.get('/roles/:id', async (req, res) => {
  const role = (await publicRoles()).find((x) => x.id === req.params.id);
  if (!role) throw new HttpError(404, 'This role is closed or does not exist', 'NOT_FOUND');
  res.set('Cache-Control', 'public, max-age=60');
  res.json({ role });
});

r.post('/apply', authenticate, applyLimit, upload.single('cv'), async (req, res) => {
  const b = z.object({
    roleId: optText(60), name: z.string().trim().min(2).max(120), email: z.string().trim().email().max(200).toLowerCase(),
    phone: optText(30), location: optText(120), team: optText(80), profileUrl: optUrl, cvLink: optUrl,
    coverLetter: z.string().trim().min(20, 'Tell us a little more about yourself (at least 20 characters)').max(5000),
    website: z.string().optional(), // honeypot: people never see it, bots fill it in
  }).parse(req.body);
  if (b.website) return res.status(201).json({ ok: true }); // quietly drop bots
  // The account's email is the applicant's email (Google confirmed it); typed only if the account has none.
  if (req.user.email) b.email = String(req.user.email).toLowerCase();
  if (!req.file && !b.cvLink) throw badRequest('Upload your CV, or add a link to it');

  let roleTitle = 'General application';
  if (b.roleId) {
    const role = (await listRoles()).find((x) => x.id === b.roleId);
    if (!role || role.status !== 'open') throw badRequest('This role is no longer open. You can still send a general application.');
    roleTitle = role.title;
  }
  // One active application per person per role: point them to the one they have.
  const dupes = await accountApplications(req.user.id, b.email, 'id, stage, created_at',
    (q) => q.eq('role_title', roleTitle).in('stage', ['applied', 'screening', 'interview', 'assessment', 'references', 'offer']));
  if (dupes.length) throw conflict('You have already applied for this role. Open it from "Your applications" on the careers page.', 'ALREADY_APPLIED');

  const id = randomUUID();
  const { token, hash } = newToken(id);
  let cv: StoredFile | null = null;
  if (req.file) cv = await storeFile(req.file, id, true);
  const row = {
    id, role_id: b.roleId, role_title: roleTitle, name: b.name, email: b.email, phone: b.phone, location: b.location, team: b.team,
    profile_url: b.profileUrl, cv_link: b.cvLink, cv_path: cv?.path ?? null, cv_name: cv?.name ?? null, cover_letter: b.coverLetter,
    token_hash: hash, unread_admin: 1, user_id: req.user.id,
  };
  const ins = await db.from('career_applications').insert(row);
  if (ins.error && /user_id/.test(ins.error.message)) {
    // Migration 063 not applied: saved without the account link (found again by email).
    logger.error('career applications are not linked to accounts: run backend/supabase/migrations/063_career_applicant_accounts.sql');
    const { user_id: _u, ...rest } = row;
    check(await db.from('career_applications').insert(rest));
  } else check(ins);
  await addEvent(id, 'applied', `Applied for ${roleTitle}`, { meta: { cv: !!cv, cvLink: !!b.cvLink }, visible: true });

  await Promise.all([
    emailApplicant({ name: b.name, email: b.email }, `We received your application: ${roleTitle}`,
      `Thank you for applying to RentCreeb for ${roleTitle}. We have received your application and our team will review it.\n\nYou can follow your application, read messages from us and reply at any time from your private application page.`,
      { token }),
    emailTeam(id, `New application: ${roleTitle} – ${b.name}`, `${b.name} applied for ${roleTitle}.`, [
      ['Email', b.email], ['Phone', b.phone], ['Location', b.location], ['CV', cv ? `${cv.name} (uploaded)` : b.cvLink], ['Profile', b.profileUrl],
    ], b.email),
  ]);
  res.status(201).json({ ok: true, statusUrl: `/careers/applications/${token}` });
});

/** The signed-in account's applications (linked by account, or by its email for ones sent before sign-in was needed). */
r.get('/mine', authenticate, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const apps = await accountApplications(req.user.id, req.user.email, 'id, role_id, role_title, stage, created_at, stage_changed_at, last_activity_at, token_version');
  res.json({ applications: apps.map((a) => ({
    id: a.id, roleId: a.role_id, roleTitle: a.role_title, stage: a.stage, stageLabel: STAGE_FOR_APPLICANT[a.stage as keyof typeof STAGE_FOR_APPLICANT]?.label ?? a.stage,
    appliedAt: a.created_at, updatedAt: a.last_activity_at ?? a.stage_changed_at ?? a.created_at, statusUrl: `/careers/applications/${currentToken(a)}`,
  })) });
});

/** Lost the link: new links for every application under this email. Same answer either way (no account probing). */
r.post('/status-link', linkLimit, async (req, res) => {
  const { email } = z.object({ email: z.string().trim().email().max(200).toLowerCase() }).parse(req.body);
  const apps = check(await db.from('career_applications').select('id, name, email, role_title, token_version').ilike('email', email.replace(/[\\%_]/g, (c) => '\\' + c))
    .order('created_at', { ascending: false }).limit(10)) as any[];
  // Re-sends the current links (nothing is cancelled: someone typing your email can't break your link).
  for (const a of apps) {
    await emailApplicant(a, `Your application link: ${a.role_title}`, `Here is the link to your RentCreeb application for ${a.role_title}.`, { token: currentToken(a) });
  }
  res.json({ ok: true });
});

// ───────── the applicant's status page ─────────
r.get('/applications/:token', async (req, res) => {
  const app = await byToken(String(req.params.token));
  res.set('Cache-Control', 'no-store');
  const [events, interviews] = await Promise.all([
    db.from('career_application_events').select('id, kind, body, meta, created_at').eq('application_id', app.id).eq('visible_to_applicant', true).order('created_at').limit(300),
    db.from('career_interviews').select('id, title, scheduled_at, duration_min, mode, location, status, applicant_response, applicant_note').eq('application_id', app.id).neq('status', 'no_show').order('scheduled_at'),
  ]).then(([e, i]) => [check(e) as any[], check(i) as any[]]);
  const roles = await publicRoles();
  const role = roles.find((x) => x.id === app.role_id);
  const offer = app.offer && app.offer.status !== 'withdrawn' ? { ...app.offer, letterPath: undefined, letterUrl: fileUrl(app.offer.letterPath) } : null;
  res.json({
    application: {
      roleTitle: app.role_title, roleOpen: !!role, roleId: role?.id ?? null, name: app.name, email: app.email, appliedAt: app.created_at,
      stage: app.stage, stageLabel: STAGE_FOR_APPLICANT[app.stage as keyof typeof STAGE_FOR_APPLICANT].label,
      stageAbout: STAGE_FOR_APPLICANT[app.stage as keyof typeof STAGE_FOR_APPLICANT].about,
      steps: APPLICANT_STEPS.map((s) => ({ key: s, label: STAGE_FOR_APPLICANT[s].label })),
      cvName: app.cv_name, cvUrl: fileUrl(app.cv_path), cvLink: app.cv_link, closed: ['hired', 'rejected', 'withdrawn'].includes(app.stage),
      canWithdraw: !['hired', 'rejected', 'withdrawn'].includes(app.stage),
    },
    interviews: interviews.map((i) => ({ ...i, modeLabel: MODE_LABEL[i.mode], when: lagosTime(i.scheduled_at) })),
    offer,
    timeline: events.map((e) => ({ id: e.id, kind: e.kind, body: e.body, at: e.created_at, files: signFiles(e.meta?.files), from: e.kind === 'reply' ? 'you' : 'rentcreeb' })),
  });
});

r.post('/applications/:token/messages', actLimit, upload.single('file'), async (req, res) => {
  const app = await byToken(String(req.params.token));
  const { body } = z.object({ body: z.string().trim().max(5000).default('') }).parse(req.body);
  if (!body && !req.file) throw badRequest('Write a message or attach a file');
  if (app.stage === 'withdrawn') throw badRequest('This application was withdrawn');
  const files = req.file ? [await storeFile(req.file, app.id)] : [];
  await addEvent(app.id, 'reply', body || null, { meta: { files }, visible: true });
  await touch(app.id, { unread_admin: (app.unread_admin ?? 0) + 1 });
  await emailTeam(app.id, `Message from ${app.name} – ${app.role_title}`, body || '(sent a file)', files.length ? [['Attachment', files[0].name]] : [], app.email);
  res.status(201).json({ ok: true });
});

r.post('/applications/:token/interviews/:id', actLimit, async (req, res) => {
  const app = await byToken(String(req.params.token));
  const b = z.object({ response: z.enum(['confirmed', 'reschedule_requested']), note: z.string().trim().max(1000).optional() }).parse(req.body);
  const iv = check(await db.from('career_interviews').select('*').eq('id', req.params.id).eq('application_id', app.id).maybeSingle()) as any;
  if (!iv || iv.status !== 'scheduled') throw badRequest('This interview is no longer scheduled');
  check(await db.from('career_interviews').update({ applicant_response: b.response, applicant_note: b.note ?? null, updated_at: new Date().toISOString() }).eq('id', iv.id));
  const text = b.response === 'confirmed' ? `Confirmed the interview on ${lagosTime(iv.scheduled_at)}` : `Asked to reschedule the interview on ${lagosTime(iv.scheduled_at)}`;
  await addEvent(app.id, 'reply', b.note ? `${text}.\n\n${b.note}` : `${text}.`, { meta: { interviewId: iv.id, response: b.response }, visible: true });
  await touch(app.id, { unread_admin: (app.unread_admin ?? 0) + 1 });
  await emailTeam(app.id, `${app.name} ${b.response === 'confirmed' ? 'confirmed' : 'asked to reschedule'} an interview`, `${text}.${b.note ? `\n\n"${b.note}"` : ''}`, [['Role', app.role_title]], app.email);
  res.json({ ok: true });
});

r.post('/applications/:token/offer', actLimit, async (req, res) => {
  const app = await byToken(String(req.params.token));
  const b = z.object({ decision: z.enum(['accept', 'decline']), note: z.string().trim().max(2000).optional() }).parse(req.body);
  const offer = app.offer;
  if (['rejected', 'withdrawn'].includes(app.stage) || !offer || offer.status !== 'sent') throw badRequest('There is no offer waiting for your answer');
  if (offer.expiresAt && Date.parse(offer.expiresAt) < Date.now()) throw badRequest('This offer has expired. Please message us if you are still interested.');
  const status = b.decision === 'accept' ? 'accepted' : 'declined';
  await touch(app.id, { offer: { ...offer, status, respondedAt: new Date().toISOString(), response: b.note ?? null }, unread_admin: (app.unread_admin ?? 0) + 1 });
  await addEvent(app.id, 'offer', `${b.decision === 'accept' ? 'Accepted' : 'Declined'} the offer.${b.note ? `\n\n${b.note}` : ''}`, { meta: { status }, visible: true });
  await emailTeam(app.id, `Offer ${status}: ${app.name} – ${app.role_title}`, `${app.name} ${status} the offer for ${offer.title || app.role_title}.${b.note ? `\n\n"${b.note}"` : ''}`,
    [['Salary', offer.salary], ['Start date', offer.startDate]], app.email);
  if (status === 'accepted') {
    await emailApplicant(app, `Welcome to RentCreeb!`, `Thank you for accepting our offer for ${offer.title || app.role_title}. We are delighted to have you on board.\n\nWe will be in touch shortly about onboarding: your contract, documents we need from you and your first day.`, { token: currentToken(app) });
  }
  res.json({ ok: true, status });
});

r.post('/applications/:token/withdraw', actLimit, async (req, res) => {
  const app = await byToken(String(req.params.token));
  const { reason } = z.object({ reason: z.string().trim().max(1000).optional() }).parse(req.body);
  if (['hired', 'rejected', 'withdrawn'].includes(app.stage)) throw badRequest('This application is already closed');
  const now = new Date().toISOString();
  await touch(app.id, { stage: 'withdrawn', stage_changed_at: now, unread_admin: (app.unread_admin ?? 0) + 1, ...(app.offer?.status === 'sent' ? { offer: { ...app.offer, status: 'declined', respondedAt: now } } : {}) });
  await addEvent(app.id, 'stage', `Withdrew the application.${reason ? `\n\n${reason}` : ''}`, { meta: { from: app.stage, to: 'withdrawn' }, visible: true });
  const open = check(await db.from('career_interviews').update({ status: 'cancelled', updated_at: now }).eq('application_id', app.id).eq('status', 'scheduled').select('meeting_key')) as any[] | null;
  for (const x of open ?? []) if (x.meeting_key) await deleteMeeting(x.meeting_key).catch((err) => logger.warn({ err }, 'could not delete the interview Zoho meeting'));
  await emailTeam(app.id, `Application withdrawn: ${app.name} – ${app.role_title}`, `${app.name} withdrew their application.${reason ? `\n\n"${reason}"` : ''}`, [], app.email);
  res.json({ ok: true });
});

export default r;
