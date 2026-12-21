import type { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { db } from '../../lib/supabase';
import { badRequest, notFound } from '../../lib/errors';
import { listRoles } from '../../services/careers';
import {
  MODE_LABEL, ONBOARDING_ITEMS, OPEN_STAGES, STAGES, STAGE_LABEL, addEvent, check, currentToken, emailApplicant, fileUrl, lagosTime, rotateToken,
  removeFiles, signFiles, stageMessage, storeFile, touch, type Stage, type StoredFile,
} from '../../services/careerApplications';
import { audit } from './shared';
import { logger } from '../../lib/logger';
import { createMeeting, deleteMeeting, updateMeeting } from '../../lib/zohoMeeting';

/**
 * Hiring (dashboard → Hiring → Applications), migration 061. Full admins only (not on the manager allow-list).
 *   GET    /career-applications                         list + stage counts (?stage=active|<stage>&role=&q=&page=)
 *   GET    /career-applications/:id                     everything about one application (marks it read)
 *   PUT    /career-applications/:id                     rating, tags
 *   POST   /career-applications/:id/stage               { stage, notify, message? }
 *   POST   /career-applications/:id/notes               { body }                       internal only
 *   POST   /career-applications/:id/messages            multipart { subject?, body, file? }  emailed + on their status page
 *   POST   /career-applications/:id/interviews          schedule (emails an invitation when notify)
 *   PUT    /career-applications/:id/interviews/:iid     reschedule, complete (feedback, score), cancel, no-show
 *   POST   /career-applications/:id/offer               multipart offer (+ optional letter); stage → offer
 *   POST   /career-applications/:id/offer/withdraw
 *   PUT    /career-applications/:id/onboarding          { key, done } | { startDate }
 *   POST   /career-applications/:id/status-link         new private link, emailed to the applicant
 *   DELETE /career-applications/:id                     { reason } removes the application and its files
 */
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 30 } });
const PAGE = 30;
const STAGE = z.enum(STAGES);
const bool = z.preprocess((v) => v === true || v === 'true' || v === '1' || v === 'on', z.boolean());

async function load(id: string) {
  const app = check(await db.from('career_applications').select('*').eq('id', id).maybeSingle()) as any;
  if (!app) throw notFound('Application not found');
  return app;
}

export function mountCareerApplications(r: Router) {
  r.get('/career-applications', async (req, res) => {
    const q = z.object({ stage: z.string().default('active'), role: z.string().optional(), q: z.string().trim().max(100).optional(), page: z.coerce.number().int().min(1).default(1) }).parse(req.query);
    let query = db.from('career_applications')
      .select('id, role_id, role_title, name, email, phone, location, stage, rating, tags, unread_admin, offer, created_at, last_activity_at, stage_changed_at', { count: 'exact' });
    if (q.stage === 'active') query = query.in('stage', OPEN_STAGES);
    else if ((STAGES as readonly string[]).includes(q.stage)) query = query.eq('stage', q.stage);
    if (q.role) query = q.role === 'general' ? query.is('role_id', null) : query.eq('role_id', q.role);
    if (q.q) { const s = q.q.replace(/[\\%_,()]/g, ' '); query = query.or(`name.ilike.%${s}%,email.ilike.%${s}%,role_title.ilike.%${s}%`); }
    const { data, count, error } = await query.order('last_activity_at', { ascending: false }).range((q.page - 1) * PAGE, q.page * PAGE - 1);
    const applications = check({ data, error }) as any[];
    // Counts per stage (for the tabs), for the same role filter.
    let cq = db.from('career_applications').select('stage, role_id, role_title');
    if (q.role) cq = q.role === 'general' ? cq.is('role_id', null) : cq.eq('role_id', q.role);
    const all = check(await cq.limit(5000)) as any[];
    const counts: Record<string, number> = { active: 0, all: all.length };
    for (const a of all) { counts[a.stage] = (counts[a.stage] ?? 0) + 1; if (OPEN_STAGES.includes(a.stage)) counts.active++; }
    // Roles to filter by: every open/closed role, plus titles that only exist on applications.
    const roles = (await listRoles()).map((x) => ({ id: x.id, title: x.title, status: x.status }));
    const { count: unread } = await db.from('career_applications').select('id', { count: 'exact', head: true }).gt('unread_admin', 0);
    res.json({ applications, total: count ?? 0, page: q.page, pageSize: PAGE, counts, roles, stages: STAGES.map((s) => [s, STAGE_LABEL[s]]), unread: unread ?? 0 });
  });

  r.get('/career-applications/:id', async (req, res) => {
    const app = await load(String(req.params.id));
    const [events, interviews] = await Promise.all([
      db.from('career_application_events').select('*, admin:profiles!career_application_events_admin_id_fkey(first_name, last_name, email)').eq('application_id', app.id).order('created_at').limit(500),
      db.from('career_interviews').select('*').eq('application_id', app.id).order('scheduled_at'),
    ]).then(([e, i]) => [check(e) as any[], check(i) as any[]]);
    if (app.unread_admin) await db.from('career_applications').update({ unread_admin: 0 }).eq('id', app.id);
    const others = check(await db.from('career_applications').select('id, role_title, stage, created_at').ilike('email', app.email.replace(/[\\%_]/g, (c: string) => '\\' + c)).neq('id', app.id).order('created_at', { ascending: false }).limit(10)) as any[];
    const { token_hash: _t, ...safe } = app;
    res.json({
      application: { ...safe, cvUrl: fileUrl(app.cv_path), offer: app.offer ? { ...app.offer, letterUrl: fileUrl(app.offer.letterPath) } : null },
      events: events.map((e) => ({ ...e, files: signFiles(e.meta?.files) })),
      interviews: interviews.map((i) => ({ ...i, modeLabel: MODE_LABEL[i.mode], when: lagosTime(i.scheduled_at) })),
      otherApplications: others,
      stages: STAGES.map((s) => [s, STAGE_LABEL[s]]),
      onboardingItems: ONBOARDING_ITEMS,
      stageTemplates: Object.fromEntries(STAGES.map((st) => [st, stageMessage(st, app.role_title)])),
    });
  });

  r.put('/career-applications/:id', async (req, res) => {
    const b = z.object({ rating: z.number().int().min(1).max(5).nullable().optional(), tags: z.array(z.string().trim().min(1).max(30)).max(12).optional() }).parse(req.body);
    const app = await load(String(req.params.id));
    check(await db.from('career_applications').update({ ...b, updated_at: new Date().toISOString() }).eq('id', app.id));
    res.json({ ok: true });
  });

  r.post('/career-applications/:id/stage', async (req, res) => {
    const b = z.object({ stage: STAGE, notify: z.boolean().default(false), message: z.string().trim().max(5000).optional() }).parse(req.body);
    const app = await load(String(req.params.id));
    if (b.stage === app.stage) throw badRequest('The application is already at this stage');
    if (b.stage === 'withdrawn') throw badRequest('Only the applicant can withdraw. Use "Not progressing" instead.');
    const now = new Date().toISOString();
    // Closing an application also withdraws an offer that is still waiting for an answer.
    const closeOffer = b.stage === 'rejected' && app.offer?.status === 'sent';
    await touch(app.id, { stage: b.stage, stage_changed_at: now, ...(closeOffer ? { offer: { ...app.offer, status: 'withdrawn', withdrawnAt: now, withdrawReason: 'Application closed' } } : {}) });
    const text = b.notify ? (b.message || stageMessage(b.stage as Stage, app.role_title)) : '';
    await addEvent(app.id, 'stage', `Moved from ${STAGE_LABEL[app.stage as Stage]} to ${STAGE_LABEL[b.stage as Stage]}`, { meta: { from: app.stage, to: b.stage }, adminId: req.user.id });
    if (b.stage === 'rejected') {
      const open = check(await db.from('career_interviews').update({ status: 'cancelled', updated_at: now }).eq('application_id', app.id).eq('status', 'scheduled').select('meeting_key')) as any[] | null;
      for (const x of open ?? []) if (x.meeting_key) await deleteMeeting(x.meeting_key).catch((err) => logger.warn({ err }, 'could not delete the interview Zoho meeting'));
    }
    if (text) {
      await addEvent(app.id, 'message', text, { adminId: req.user.id, visible: true, meta: { stage: b.stage } });
      await emailApplicant(app, b.stage === 'rejected' ? `Your application: ${app.role_title}` : `Update on your application: ${app.role_title}`, text, { token: currentToken(app) });
    }
    await audit(req, 'careers.stage', 'career_application', app.id, { from: app.stage, to: b.stage, notified: !!text });
    res.json({ ok: true });
  });

  r.post('/career-applications/:id/notes', async (req, res) => {
    const { body } = z.object({ body: z.string().trim().min(1).max(5000) }).parse(req.body);
    const app = await load(String(req.params.id));
    await addEvent(app.id, 'note', body, { adminId: req.user.id });
    await touch(app.id);
    res.status(201).json({ ok: true });
  });

  r.post('/career-applications/:id/messages', upload.single('file'), async (req, res) => {
    const b = z.object({ subject: z.string().trim().max(150).optional(), body: z.string().trim().min(1).max(8000) }).parse(req.body);
    const app = await load(String(req.params.id));
    const files: StoredFile[] = req.file ? [await storeFile(req.file, app.id)] : [];
    await addEvent(app.id, 'message', b.body, { adminId: req.user.id, visible: true, meta: { files, subject: b.subject ?? null } });
    await touch(app.id);
    const sent = await emailApplicant(app, b.subject || `Message about your application: ${app.role_title}`,
      b.body + (files.length ? `\n\nWe attached a file (${files[0].name}). Open your application page to download it.` : ''), { token: currentToken(app), buttonLabel: 'Read and reply' });
    await audit(req, 'careers.message', 'career_application', app.id, { emailed: sent, attachment: files[0]?.name });
    res.status(201).json({ ok: true, emailed: sent });
  });

  // ───────── interviews ─────────
  const interviewBody = z.object({
    title: z.string().trim().min(2).max(100).default('Interview'),
    scheduledAt: z.string().datetime({ offset: true }),
    durationMin: z.coerce.number().int().min(10).max(480).default(30),
    mode: z.enum(['video', 'phone', 'in_person']).default('video'),
    location: z.string().trim().max(300).optional().transform((v) => v || null),
    interviewers: z.string().trim().max(300).optional().transform((v) => v || null),
    message: z.string().trim().max(3000).optional(),
    notify: z.boolean().default(true),
    /** Create a Zoho Meeting link (on the connected Zoho account) instead of typing one. */
    zohoMeeting: z.boolean().default(false),
  });
  const meetingTopic = (app: any, title: string) => `${title}: ${app.name} (${app.role_title})`;
  /** A Zoho Meeting for this interview. The applicant gets the join link by our email; the host link stays with staff. */
  const meetingFor = (app: any, iv: { title: string; scheduledAt: string; durationMin: number; interviewers?: string | null }) =>
    createMeeting({
      topic: meetingTopic(app, iv.title), startIso: iv.scheduledAt, durationMin: iv.durationMin,
      agenda: `RentCreeb interview for ${app.role_title}.${iv.interviewers ? ` Interviewers: ${iv.interviewers}.` : ''}`,
    });
  const inviteText = (iv: { title: string; scheduled_at: string; duration_min: number; mode: string; location: string | null }, role: string, extra?: string) =>
    `${extra ? extra + '\n\n' : ''}Please confirm that this time works for you on your application page, or ask us for another time.`;
  const inviteDetails = (iv: any): [string, string | null][] => [
    ['What', iv.title], ['When', lagosTime(iv.scheduled_at)], ['Length', `${iv.duration_min} minutes`], ['How', MODE_LABEL[iv.mode]],
    [iv.mode === 'video' ? 'Meeting link' : iv.mode === 'phone' ? 'Phone' : 'Address', iv.location],
  ];

  r.post('/career-applications/:id/interviews', async (req, res) => {
    const b = interviewBody.parse(req.body);
    const app = await load(String(req.params.id));
    if (['hired', 'rejected', 'withdrawn'].includes(app.stage)) throw badRequest('This application is closed');
    if (b.zohoMeeting && b.mode !== 'video') throw badRequest('A Zoho Meeting link is only for video calls');
    const mt = b.zohoMeeting ? await meetingFor(app, b) : null;
    if (mt) b.location = mt.joinLink;
    let iv: any;
    try {
      iv = check(await db.from('career_interviews').insert({
        application_id: app.id, title: b.title, scheduled_at: b.scheduledAt, duration_min: b.durationMin, mode: b.mode, location: b.location,
        interviewers: b.interviewers, created_by: req.user.id,
        ...(mt ? { meeting_key: mt.meetingKey, meeting_link: mt.joinLink, meeting_start_link: mt.startLink } : {}),
      }).select('*').single());
    } catch (err) {
      if (mt) await deleteMeeting(mt.meetingKey).catch(() => undefined); // no orphan meeting in Zoho
      throw err;
    }
    const early = ['applied', 'screening'].includes(app.stage);
    await touch(app.id, early ? { stage: 'interview', stage_changed_at: new Date().toISOString() } : {});
    if (early) await addEvent(app.id, 'stage', `Moved from ${STAGE_LABEL[app.stage as Stage]} to Interview`, { meta: { from: app.stage, to: 'interview' }, adminId: req.user.id });
    const summary = `${b.title} scheduled for ${lagosTime(b.scheduledAt)} (${MODE_LABEL[b.mode]}, ${b.durationMin} min)`;
    await addEvent(app.id, 'interview', summary + (b.location ? `\n${b.location}` : ''), { adminId: req.user.id, visible: b.notify, meta: { interviewId: iv.id, action: 'scheduled' } });
    if (b.notify) {
      await emailApplicant(app, `Interview invitation: ${app.role_title}`,
        `We would like to invite you to an interview for ${app.role_title}. Here are the details:` + '\n\n' + inviteText(iv, app.role_title, b.message),
        { token: currentToken(app), details: inviteDetails(iv), buttonLabel: 'Confirm or reschedule' });
    }
    await audit(req, 'careers.interview', 'career_application', app.id, { scheduledAt: b.scheduledAt, notified: b.notify, zohoMeeting: !!mt });
    res.status(201).json({ interview: iv });
  });

  r.put('/career-applications/:id/interviews/:iid', async (req, res) => {
    const b = interviewBody.partial().extend({
      status: z.enum(['scheduled', 'completed', 'cancelled', 'no_show']).optional(),
      feedback: z.string().trim().max(5000).nullable().optional(),
      score: z.number().int().min(1).max(5).nullable().optional(),
      notify: z.boolean().default(false),
    }).parse(req.body);
    const app = await load(String(req.params.id));
    const iv = check(await db.from('career_interviews').select('*').eq('id', req.params.iid).eq('application_id', app.id).maybeSingle()) as any;
    if (!iv) throw notFound('Interview not found');
    const moved = !!b.scheduledAt && Date.parse(b.scheduledAt) !== Date.parse(iv.scheduled_at);
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (b.title !== undefined) patch.title = b.title;
    if (b.scheduledAt) patch.scheduled_at = b.scheduledAt;
    if (b.durationMin !== undefined) patch.duration_min = b.durationMin;
    if (b.mode) patch.mode = b.mode;
    if (b.location !== undefined) patch.location = b.location;
    if (b.interviewers !== undefined) patch.interviewers = b.interviewers;
    if (b.status) patch.status = b.status;
    if (b.feedback !== undefined) patch.feedback = b.feedback;
    if (b.score !== undefined) patch.score = b.score;
    if (moved) { patch.applicant_response = 'pending'; patch.status = 'scheduled'; }
    // Zoho Meeting: keep the meeting in step (moved, cancelled, no longer a video call), or create one when asked now.
    const mode = b.mode ?? iv.mode;
    const ending = b.status === 'cancelled' || mode !== 'video';
    if (iv.meeting_key && ending) {
      await deleteMeeting(iv.meeting_key).catch((err) => logger.warn({ err }, 'could not delete the interview Zoho meeting'));
      Object.assign(patch, { meeting_key: null, meeting_start_link: null });
      if (mode !== 'video') { patch.meeting_link = null; if (b.location === undefined && iv.location === iv.meeting_link) patch.location = null; }
    } else if (iv.meeting_key && (moved || b.durationMin !== undefined || b.title !== undefined)) {
      await updateMeeting(iv.meeting_key, { topic: meetingTopic(app, b.title ?? iv.title), startIso: b.scheduledAt ?? iv.scheduled_at, durationMin: b.durationMin ?? iv.duration_min });
      if (b.location === '' || b.location === null) patch.location = iv.meeting_link; // the link stays while the meeting exists
    } else if (b.zohoMeeting && !iv.meeting_key) {
      if (mode !== 'video') throw badRequest('A Zoho Meeting link is only for video calls');
      const m = await meetingFor(app, { title: b.title ?? iv.title, scheduledAt: b.scheduledAt ?? iv.scheduled_at, durationMin: b.durationMin ?? iv.duration_min, interviewers: b.interviewers ?? iv.interviewers });
      Object.assign(patch, { meeting_key: m.meetingKey, meeting_link: m.joinLink, meeting_start_link: m.startLink, location: m.joinLink });
    }
    const next = check(await db.from('career_interviews').update(patch).eq('id', iv.id).select('*').single()) as any;
    let summary = '';
    if (moved) summary = `${next.title} moved to ${lagosTime(next.scheduled_at)}`;
    else if (b.status && b.status !== iv.status) summary = `${next.title} on ${lagosTime(next.scheduled_at)} marked ${{ scheduled: 'scheduled', completed: 'completed', cancelled: 'cancelled', no_show: 'no-show' }[b.status]}`;
    if (summary) await addEvent(app.id, 'interview', summary, { adminId: req.user.id, visible: b.notify && (moved || b.status === 'cancelled'), meta: { interviewId: iv.id, action: moved ? 'rescheduled' : b.status } });
    if (b.feedback && b.feedback !== iv.feedback) await addEvent(app.id, 'note', `Interview feedback (${next.title})${next.score ? `, score ${next.score}/5` : ''}:\n${b.feedback}`, { adminId: req.user.id, meta: { interviewId: iv.id } });
    if (b.notify && moved) {
      await emailApplicant(app, `Interview time changed: ${app.role_title}`, `The time of your interview for ${app.role_title} has changed. Here are the new details:` + '\n\n' + inviteText(next, app.role_title, b.message),
        { token: currentToken(app), details: inviteDetails(next), buttonLabel: 'Confirm or reschedule' });
    } else if (b.notify && b.status === 'cancelled') {
      await emailApplicant(app, `Interview cancelled: ${app.role_title}`, b.message || `Your interview for ${app.role_title} on ${lagosTime(next.scheduled_at)} has been cancelled. We will be in touch about next steps.`, { token: currentToken(app) });
    }
    await touch(app.id);
    res.json({ interview: next });
  });

  // ───────── offer ─────────
  r.post('/career-applications/:id/offer', upload.single('letter'), async (req, res) => {
    const b = z.object({
      title: z.string().trim().min(2).max(120), salary: z.string().trim().min(1).max(120), startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick a start date'),
      employmentType: z.string().trim().max(40).optional(), expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('').transform(() => undefined)),
      benefits: z.string().trim().max(2000).optional(), message: z.string().trim().max(5000).optional(), notify: bool.default(true),
    }).parse(req.body);
    const app = await load(String(req.params.id));
    if (['hired', 'rejected', 'withdrawn'].includes(app.stage)) throw badRequest('This application is closed');
    if (app.offer?.status === 'accepted') throw badRequest('The applicant already accepted an offer');
    const letter = req.file ? await storeFile(req.file, app.id) : null;
    if (letter && !/pdf|word/.test(letter.mime)) { await removeFiles([letter.path]); throw badRequest('Attach the offer letter as a PDF or Word document'); }
    if (app.offer?.letterPath && letter) await removeFiles([app.offer.letterPath]);
    const now = new Date().toISOString();
    const offer = {
      title: b.title, salary: b.salary, startDate: b.startDate, employmentType: b.employmentType ?? null, benefits: b.benefits ?? null, message: b.message ?? null,
      expiresAt: b.expiresAt ? `${b.expiresAt}T23:59:59+01:00` : null, letterPath: letter?.path ?? app.offer?.letterPath ?? null, letterName: letter?.name ?? app.offer?.letterName ?? null,
      status: 'sent', sentAt: now, sentBy: req.user.id, respondedAt: null, response: null, version: (app.offer?.version ?? 0) + 1,
    };
    await touch(app.id, { offer, ...(app.stage !== 'offer' ? { stage: 'offer', stage_changed_at: now } : {}) });
    if (app.stage !== 'offer') await addEvent(app.id, 'stage', `Moved from ${STAGE_LABEL[app.stage as Stage]} to Offer`, { meta: { from: app.stage, to: 'offer' }, adminId: req.user.id });
    await addEvent(app.id, 'offer', `Offer ${offer.version > 1 ? 'updated' : 'sent'}: ${b.title}, ${b.salary}, starting ${b.startDate}`, { adminId: req.user.id, visible: true, meta: { version: offer.version } });
    if (b.notify) {
      await emailApplicant(app, `Your offer from RentCreeb: ${b.title}`,
        `${b.message ? b.message + '\n\n' : `We are delighted to offer you the position of ${b.title} at RentCreeb.\n\n`}Please review the offer and accept or decline it on your application page${offer.expiresAt ? ` by ${b.expiresAt}` : ''}.`,
        { token: currentToken(app), buttonLabel: 'Review your offer', details: [['Position', b.title], ['Salary', b.salary], ['Start date', b.startDate], ['Type', b.employmentType], ['Benefits', b.benefits], ['Offer letter', offer.letterName ? 'Attached on your application page' : null]] });
    }
    await audit(req, 'careers.offer', 'career_application', app.id, { title: b.title, salary: b.salary, startDate: b.startDate, version: offer.version });
    res.status(201).json({ offer });
  });

  r.post('/career-applications/:id/offer/withdraw', async (req, res) => {
    const { reason, notify } = z.object({ reason: z.string().trim().min(3).max(2000), notify: z.boolean().default(true) }).parse(req.body);
    const app = await load(String(req.params.id));
    if (!app.offer || !['sent', 'accepted'].includes(app.offer.status)) throw badRequest('There is no open offer to withdraw');
    await touch(app.id, { offer: { ...app.offer, status: 'withdrawn', withdrawnAt: new Date().toISOString(), withdrawReason: reason } });
    await addEvent(app.id, 'offer', `Offer withdrawn: ${reason}`, { adminId: req.user.id, visible: notify });
    if (notify) await emailApplicant(app, `Update on your offer: ${app.role_title}`, reason, { token: currentToken(app) });
    await audit(req, 'careers.offer_withdraw', 'career_application', app.id, { reason });
    res.json({ ok: true });
  });

  // ───────── onboarding ─────────
  r.put('/career-applications/:id/onboarding', async (req, res) => {
    const b = z.object({ key: z.enum(ONBOARDING_ITEMS.map(([k]) => k) as [string, ...string[]]).optional(), done: z.boolean().optional(), startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional() }).parse(req.body);
    const app = await load(String(req.params.id));
    const ob = { items: {}, ...(app.onboarding ?? {}) } as { items: Record<string, any>; startDate?: string | null };
    if (b.key) {
      ob.items = { ...ob.items, [b.key]: b.done ? { done: true, at: new Date().toISOString(), by: req.user.id } : { done: false } };
      const label = ONBOARDING_ITEMS.find(([k]) => k === b.key)![1];
      await addEvent(app.id, 'onboarding', `${b.done ? 'Done' : 'Not done'}: ${label}`, { adminId: req.user.id, meta: { key: b.key, done: b.done } });
    }
    if (b.startDate !== undefined) { ob.startDate = b.startDate; await addEvent(app.id, 'onboarding', b.startDate ? `Start date set to ${b.startDate}` : 'Start date cleared', { adminId: req.user.id }); }
    await touch(app.id, { onboarding: ob });
    res.json({ onboarding: ob });
  });

  r.post('/career-applications/:id/status-link', async (req, res) => {
    const app = await load(String(req.params.id));
    // A new link cancels the old one (use it if a link was forwarded or leaked).
    const token = await rotateToken(app);
    const sent = await emailApplicant(app, `Your new application link: ${app.role_title}`, `Here is a new link to your RentCreeb application for ${app.role_title}. Any older link no longer works.`, { token });
    await addEvent(app.id, 'system', 'Sent the applicant a new application link (the old one no longer works)', { adminId: req.user.id });
    res.json({ ok: true, emailed: sent });
  });

  r.delete('/career-applications/:id', async (req, res) => {
    const { reason } = z.object({ reason: z.string().trim().min(3).max(500) }).parse(req.body ?? {});
    const app = await load(String(req.params.id));
    const events = check(await db.from('career_application_events').select('meta').eq('application_id', app.id)) as any[];
    const paths = [app.cv_path, app.offer?.letterPath, ...events.flatMap((e) => (e.meta?.files ?? []).map((f: any) => f.path))];
    check(await db.from('career_applications').delete().eq('id', app.id));
    await removeFiles(paths);
    await audit(req, 'careers.delete', 'career_application', app.id, { name: app.name, email: app.email, role: app.role_title, reason });
    res.json({ ok: true });
  });
}
