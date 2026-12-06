import { Router } from 'express';
import { z } from 'zod';
import { db, unwrap } from '../lib/supabase';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { kobo, uuid } from '../lib/common';
import { authenticate, requireVerified } from '../middleware/auth';
import { moneyLimit } from '../middleware/moneyLimit';
import { createPayment } from '../services/payments';
import { notify } from '../services/notify';
import { ensureConversation } from '../services/conversations';
import { approverOf, payerOf, tellParties } from '../services/jobOrders';
import { teamAccess } from '../services/teams';
import { aiChat, aiEnabled, parseJsonObject } from '../lib/ai';
import { takeAiQuota } from '../services/aiQuota';
import { artisanPlan, categories, isHighRisk, matchArtisans, resolveCategory } from '../services/artisanMarket';
import { invoiceHtml, quoteHtml } from '../services/artisanDocs';
import { isWebUrl } from '../lib/webAuth';
import { QUOTE, checkQuote, mustWork, quoteRow, withPlace } from './jobs.routes';

/**
 * Artisan marketplace job features (migration 051), mounted at /jobs before the original job routes:
 * customer requests (anyone signed in), AI help, saved jobs, quotation editing / counter-offers / printable quotes,
 * clarifications, scheduling and reschedules, check-in, pause / resume, progress updates, variation orders,
 * technician assignment and dispatch, materials, invoices, disputes and warranties.
 */
const r = Router();
r.use(authenticate);

const JOB_SELECT = '*, properties(id, title, address, area, lat, lng, property_type, bedrooms, property_media(url, position))';
async function loadJob(id: string) {
  const { data } = await db.from('jobs').select(JOB_SELECT).eq('id', id).maybeSingle();
  if (!data) throw notFound('Job not found');
  return withPlace(data) as any;
}
const isParty = (job: any, userId: string) => [job.landlord_id, job.tenant_id].includes(userId);
const mustParty = (job: any, userId: string) => { if (!isParty(job, userId)) throw forbidden(); };
async function isWorker(job: any, userId: string) {
  return !!job.artisan_id && (job.artisan_id === userId || job.assigned_technician_id === userId || (await teamAccess(userId, job.artisan_id, 'jobs')));
}
const naira = (k: number) => `₦${(Number(k) / 100).toLocaleString('en-NG')}`;
const name = (p: any) => [p?.first_name, p?.last_name].filter(Boolean).join(' ') || 'RentCreeb user';
const tellCustomer = (job: any, actorId: string | null, title: string, body: string) => tellParties(job, actorId, 'maintenance_update', title, body, { jobId: job.id });
const ACTIVE = ['assigned', 'diagnosing', 'awaiting_approval', 'approved', 'in_progress'];

// ───────── Customer: post a job (anyone signed in) ─────────
r.post('/requests', async (req, res) => {
  const b = z.object({
    title: z.string().trim().min(3).max(120), category: z.string().trim().min(2).max(80), serviceCode: z.string().max(60).optional(),
    description: z.string().trim().min(10).max(3000), area: z.string().trim().min(2).max(80), city: z.string().trim().max(80).optional(),
    state: z.string().trim().max(60).optional(), lga: z.string().trim().max(80).optional(), address: z.string().trim().max(300).optional(),
    lat: z.number().min(-90).max(90).optional(), lng: z.number().min(-180).max(180).optional(),
    urgency: z.enum(['standard', 'urgent']).default('standard'), budgetMinKobo: kobo.optional(), budgetMaxKobo: kobo.optional(),
    requestedDate: z.coerce.date().optional(), preferredTime: z.string().max(60).optional(), inspectionRequired: z.boolean().default(false),
    materialsRequired: z.boolean().optional(), accessNotes: z.string().max(500).optional(), mediaUrls: z.array(z.string().url()).max(8).default([]),
    artisanId: uuid.optional(), serviceId: uuid.optional(), propertyId: uuid.optional(),
  }).parse(req.body);
  const min = b.budgetMinKobo ?? 0; const max = b.budgetMaxKobo ?? 0;
  if (max && min > max) throw badRequest('Min budget cannot exceed max');
  const rows = await categories();
  const cat = (b.serviceCode ? rows.find((c) => c.code === b.serviceCode) : null) ?? resolveCategory(rows, b.category);
  if (b.propertyId) {
    const { data: p } = await db.from('properties').select('owner_id').eq('id', b.propertyId).maybeSingle();
    if (!p || p.owner_id !== req.user.id) throw forbidden('Not your property');
  }
  let invited: any = null;
  if (b.artisanId) {
    if (b.artisanId === req.user.id) throw badRequest('You can’t hire yourself');
    const { data: ap } = await db.from('artisan_profiles').select('*').eq('user_id', b.artisanId).maybeSingle();
    if (!ap || ap.review_status !== 'approved') throw notFound('Artisan not found');
    if (ap.bookings_paused || ap.available === false || ap.availability_status === 'unavailable') throw badRequest('This artisan is not taking new jobs right now. Post your job to all matching artisans instead.', 'ARTISAN_UNAVAILABLE');
    invited = ap;
  }
  const row: Record<string, any> = {
    property_id: b.propertyId ?? null, landlord_id: req.user.id, tenant_id: null, title: b.title, category: cat?.parent_code ? rows.find((c) => c.code === cat.parent_code)?.name ?? b.category : cat?.name ?? b.category,
    description: b.description, urgency: b.urgency, budget_min_kobo: min, budget_max_kobo: max, access_notes: b.accessNotes ?? null, created_by: 'customer', payer: 'customer',
    service_code: cat?.code ?? null, service_id: b.serviceId ?? null, invited_artisan_id: b.artisanId ?? null, address: b.address ?? null, area: b.area, city: b.city ?? null,
    state: b.state ?? null, lga: b.lga ?? null, lat: b.lat ?? null, lng: b.lng ?? null, requested_date: b.requestedDate ? b.requestedDate.toISOString().slice(0, 10) : null,
    preferred_time: b.preferredTime ?? null, inspection_required: b.inspectionRequired, materials_required: b.materialsRequired ?? null, high_risk: !!cat?.high_risk,
  };
  const ins = await db.from('jobs').insert(row).select().single();
  if (ins.error) throw badRequest('Posting jobs needs the latest update on our side. Please try again shortly.', 'NOT_READY'); // before 051
  const job = ins.data;
  if (b.mediaUrls.length) await db.from('job_media').insert(b.mediaUrls.map((url) => ({ job_id: job.id, kind: 'issue', url })));
  res.status(201).json({ job, invited: !!invited });
  // Alerts after the response: the chosen artisan only, or the best matches.
  void (async () => {
    try {
      const where = b.area ? ` in ${b.area}` : '';
      if (invited) return void notify(invited.user_id, 'job_alert', `New request for you${where}`, `${b.title}. ${name(req.user)} asked you directly.`, { jobId: job.id });
      const ranked = await matchArtisans({ ...row, id: job.id } as any, [req.user.id], 30);
      await Promise.all(ranked.map((a) => notify(a.id, 'job_alert', b.urgency === 'urgent' ? `Urgent ${row.category} job${where}` : `New ${row.category} job${where}`, b.title, { jobId: job.id })));
    } catch { /* best effort */ }
  })();
});

/** A direct request the artisan declined (or didn't answer): open it to every matching artisan. */
r.post('/:id/open-to-all', async (req, res) => {
  const job = await loadJob(String(req.params.id));
  if (job.landlord_id !== req.user.id) throw forbidden();
  if (job.status !== 'open' || !job.invited_artisan_id) throw badRequest('This job is already open to all artisans', 'BAD_STATE');
  await db.from('jobs').update({ invited_artisan_id: null }).eq('id', job.id);
  res.json({ ok: true });
  void matchArtisans({ ...job, area: job.properties.area, lat: job.properties.lat, lng: job.properties.lng }, [req.user.id], 30)
    .then((ranked) => Promise.all(ranked.map((a) => notify(a.id, 'job_alert', `New ${job.category} job`, job.title, { jobId: job.id })))).catch(() => null);
});

// ───────── AI-assisted diagnosis (suggests; never replaces an inspection) ─────────
r.post('/diagnose', async (req, res) => {
  const b = z.object({ description: z.string().trim().min(10).max(1500), photoUrls: z.array(z.string().url()).max(3).default([]) }).parse(req.body);
  const rows = await categories();
  const mains = rows.filter((c) => !c.parent_code);
  const fallback = () => {
    const text = b.description.toLowerCase();
    const hit = mains.find((c) => text.includes(c.name.toLowerCase().split(' ')[0])) ?? null;
    return { category: hit?.name ?? null, serviceCode: hit?.code ?? null, questions: ['When did the problem start?', 'Can you share a clear photo?', 'Is it getting worse?'], professional: hit ? `${hit.name} artisan` : 'General repair artisan', highRisk: !!hit?.high_risk, ai: false };
  };
  if (!aiEnabled() || !(await takeAiQuota(req.user.id, 'job_diagnose', 20))) return res.json({ ...fallback(), note: 'Suggestion only. An artisan confirms the cause on inspection.' });
  const list = rows.map((c) => `${c.code}: ${c.name}`).join('; ');
  const raw = await aiChat([
    { role: 'system', content: 'You help Nigerian home owners describe repair jobs. Reply ONLY with JSON: {"serviceCode": one code from the list or null, "questions": [3 short questions an artisan would ask], "professional": "type of tradesperson", "safety": "one short safety tip or empty"}. Never diagnose with certainty.' },
    { role: 'user', content: [{ type: 'text', text: `Services: ${list}\n\nProblem: ${b.description}` }, ...b.photoUrls.map((url) => ({ type: 'image_url' as const, image_url: { url } }))] },
  ], { maxTokens: 400, interactive: true, timeoutMs: 25_000 });
  const j = parseJsonObject<any>(raw);
  const c = j?.serviceCode ? rows.find((x) => x.code === j.serviceCode) : null;
  if (!j || !c) return res.json({ ...fallback(), note: 'Suggestion only. An artisan confirms the cause on inspection.' });
  const main = c.parent_code ? rows.find((x) => x.code === c.parent_code) : c;
  res.json({ category: main?.name ?? c.name, serviceCode: c.code, service: c.name, questions: (j.questions ?? []).slice(0, 4), professional: String(j.professional ?? `${main?.name} artisan`).slice(0, 80),
    safety: String(j.safety ?? '').slice(0, 200) || null, highRisk: !!c.high_risk || !!main?.high_risk, ai: true, note: 'Suggestion only. An artisan confirms the cause on inspection.' });
});

// ───────── Saved jobs ─────────
r.get('/saved', async (req, res) => {
  const { data } = await db.from('saved_jobs').select('created_at, jobs(*, properties(area, lat, lng))').eq('artisan_id', req.user.id).order('created_at', { ascending: false });
  res.json({ jobs: (data ?? []).map((x: any) => x.jobs && withPlace(x.jobs)).filter((j: any) => j && j.status === 'open').map((j: any) => ({ ...j, address: undefined, saved: true })) });
});
r.post('/:id/save', async (req, res) => {
  const { error } = await db.from('saved_jobs').upsert({ artisan_id: req.user.id, job_id: uuid.parse(req.params.id) });
  if (error?.code === '23503') throw notFound('Job not found'); // the job doesn't exist (any more)
  if (error) throw error;
  res.json({ saved: true });
});
r.delete('/:id/save', async (req, res) => { await db.from('saved_jobs').delete().eq('artisan_id', req.user.id).eq('job_id', uuid.parse(req.params.id)); res.json({ saved: false }); });

// ───────── Quotations: revise, send draft, withdraw, counter-offers, printable ─────────
r.patch('/:id/quotes/mine', async (req, res) => {
  const job = await loadJob(String(req.params.id));
  const { data: q } = await db.from('job_quotes').select('*').eq('job_id', job.id).eq('artisan_id', req.user.id).maybeSingle();
  if (!q) throw notFound('Quote not found');
  if (!['draft', 'pending'].includes(q.status) || job.status !== 'open') throw badRequest('Only quotes awaiting the customer can be changed', 'BAD_STATE');
  const b = QUOTE.parse(req.body);
  checkQuote(job, b);
  const send = q.status === 'draft' && !b.draft;
  const { data } = await db.from('job_quotes').update({ ...quoteRow(b), status: b.draft && q.status === 'draft' ? 'draft' : 'pending', revised_at: q.status === 'pending' ? new Date().toISOString() : null, counter_status: null })
    .eq('id', q.id).select().single();
  if (send || q.status === 'pending') await notify(payerOf(job), 'new_quote', send ? 'New quote received' : 'Quote updated', `${job.title}: ${naira(b.amountKobo)}`, { jobId: job.id, quoteId: q.id });
  res.json({ quote: data });
});
r.post('/:id/quotes/mine/withdraw', async (req, res) => {
  const { data } = await db.from('job_quotes').update({ status: 'withdrawn' }).eq('job_id', uuid.parse(req.params.id)).eq('artisan_id', req.user.id).in('status', ['draft', 'pending']).select('id').maybeSingle();
  if (!data) throw badRequest('Nothing to withdraw', 'BAD_STATE');
  res.json({ ok: true });
});
/** Customer (payer) proposes a lower price on a quote. */
r.post('/quotes/:quoteId/counter', async (req, res) => {
  const b = z.object({ amountKobo: kobo, note: z.string().max(500).optional() }).parse(req.body);
  const { data: q } = await db.from('job_quotes').select('*, jobs(*)').eq('id', uuid.parse(req.params.quoteId)).maybeSingle();
  if (!q) throw notFound('Quote not found');
  const job = (q as any).jobs;
  if (payerOf(job) !== req.user.id) throw forbidden();
  if (q.status !== 'pending' || job.status !== 'open') throw badRequest('This quote can no longer be countered', 'BAD_STATE');
  if (b.amountKobo >= Number(q.amount_kobo)) throw badRequest('A counter-offer should be lower than the quote: accept it instead');
  await db.from('job_quotes').update({ counter_amount_kobo: b.amountKobo, counter_note: b.note ?? null, counter_status: 'pending' }).eq('id', q.id);
  await notify(q.artisan_id, 'report_countered', 'Counter-offer on your quote', `${job.title}: the customer offered ${naira(b.amountKobo)}.${b.note ? ` “${b.note}”` : ''}`, { jobId: job.id });
  res.json({ counterStatus: 'pending' });
});
/** Artisan answers: accepting sets the quote to the counter amount (a discount line keeps the breakdown honest). */
r.post('/quotes/:quoteId/counter/:decision', async (req, res) => {
  const accept = z.enum(['accept', 'decline']).parse(req.params.decision) === 'accept';
  const { data: q } = await db.from('job_quotes').select('*, jobs(id, title, landlord_id, tenant_id, payer)').eq('id', uuid.parse(req.params.quoteId)).maybeSingle();
  if (!q || q.artisan_id !== req.user.id) throw notFound('Quote not found');
  if (q.counter_status !== 'pending') throw badRequest('There is no counter-offer to answer', 'BAD_STATE');
  const job = (q as any).jobs;
  if (accept) {
    const diff = Number(q.amount_kobo) - Number(q.counter_amount_kobo);
    const breakdown = (q.breakdown ?? []).length ? [...q.breakdown, { item: 'Agreed discount', amountKobo: diff, kind: 'discount' }] : [];
    await db.from('job_quotes').update({ amount_kobo: q.counter_amount_kobo, breakdown, counter_status: 'accepted', revised_at: new Date().toISOString() }).eq('id', q.id);
  } else await db.from('job_quotes').update({ counter_status: 'declined' }).eq('id', q.id);
  await notify(payerOf(job), 'new_quote', accept ? 'Counter-offer accepted' : 'Counter-offer declined', `${job.title}: ${accept ? `the artisan agreed to ${naira(q.counter_amount_kobo)}. You can accept and pay now.` : 'the original quote stands.'}`, { jobId: job.id, quoteId: q.id });
  res.json({ counterStatus: accept ? 'accepted' : 'declined' });
});
/** Printable quotation (Save as PDF): the artisan who wrote it, or the customer on that job. */
r.get('/quotes/:quoteId/html', async (req, res) => {
  const { data: q } = await db.from('job_quotes').select('*').eq('id', uuid.parse(req.params.quoteId)).maybeSingle();
  if (!q) throw notFound('Quote not found');
  const job = await loadJob(q.job_id);
  if (q.artisan_id !== req.user.id && !isParty(job, req.user.id)) throw forbidden();
  if (q.status === 'draft' && q.artisan_id !== req.user.id) throw notFound('Quote not found');
  const [{ data: a }, { data: ap }] = await Promise.all([db.from('profiles').select('first_name, last_name').eq('id', q.artisan_id).maybeSingle(), db.from('artisan_profiles').select('business_name, account_type').eq('user_id', q.artisan_id).maybeSingle()]);
  res.type('html').send(quoteHtml(q, job, a, ap));
});

// ───────── Clarification before quoting (in-app chat; no contact details shared) ─────────
r.post('/:id/ask', async (req, res) => {
  const { message } = z.object({ message: z.string().trim().min(3).max(1000) }).parse(req.body);
  const job = await loadJob(String(req.params.id));
  if (req.user.role !== 'artisan' || job.status !== 'open' || (job.invited_artisan_id && job.invited_artisan_id !== req.user.id)) throw forbidden();
  const convo = await ensureConversation('job', job.id, job.landlord_id, req.user.id);
  if (!convo) throw conflict('Could not open a chat. Please try again.');
  await db.from('messages').insert({ conversation_id: convo.id, sender_id: req.user.id, body: message });
  await notify(job.landlord_id, 'message', 'An artisan has a question', `${job.title}: “${message.slice(0, 120)}”`, { conversationId: convo.id, jobId: job.id });
  res.status(201).json({ conversationId: convo.id });
});

// ───────── Scheduling ─────────
/** The hired artisan (or their team) confirms the visit date and who is going. */
r.post('/:id/schedule', async (req, res) => {
  const b = z.object({ scheduledAt: z.coerce.date(), technicianId: uuid.nullable().optional(), deadlineAt: z.coerce.date().optional() }).parse(req.body);
  const job = await loadJob(String(req.params.id));
  if (!(await isWorker(job, req.user.id))) throw forbidden();
  if (!['assigned', 'diagnosing', 'approved', 'in_progress', 'awaiting_approval'].includes(job.status)) throw badRequest('This job can’t be scheduled now', 'BAD_STATE');
  if (b.scheduledAt.getTime() < Date.now() - 3600_000) throw badRequest('Pick a time in the future');
  const clash = await overlapping(job.artisan_id, b.scheduledAt, job.id);
  await db.from('jobs').update({ scheduled_at: b.scheduledAt.toISOString(), ...(b.technicianId !== undefined ? { assigned_technician_id: b.technicianId } : {}), ...(b.deadlineAt ? { deadline_at: b.deadlineAt.toISOString() } : {}), reminder_sent_at: null }).eq('id', job.id);
  await tellCustomer(job, req.user.id, 'Visit scheduled', `${job.title}: ${b.scheduledAt.toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' })}.`);
  if (b.technicianId) void notify(b.technicianId, 'job_alert', 'New assignment', `${job.title} on ${b.scheduledAt.toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' })}`, { jobId: job.id });
  res.json({ ok: true, warning: clash ? `You already have “${clash}” within 2 hours of this time.` : null });
});
async function overlapping(artisanId: string, at: Date, exceptJobId: string) {
  const { data } = await db.from('jobs').select('id, title, scheduled_at').eq('artisan_id', artisanId).neq('id', exceptJobId).in('status', ACTIVE)
    .gte('scheduled_at', new Date(at.getTime() - 2 * 3600_000).toISOString()).lte('scheduled_at', new Date(at.getTime() + 2 * 3600_000).toISOString()).limit(1);
  return data?.[0]?.title ?? null;
}
/** Either side proposes a new time; the other accepts or declines. A confirmed booking never moves without consent. */
r.post('/:id/reschedule', async (req, res) => {
  const b = z.object({ proposedAt: z.coerce.date(), reason: z.string().max(300).optional() }).parse(req.body);
  const job = await loadJob(String(req.params.id));
  const worker = await isWorker(job, req.user.id);
  if (!worker && !isParty(job, req.user.id)) throw forbidden();
  if (!ACTIVE.includes(job.status)) throw badRequest('This job can’t be rescheduled now', 'BAD_STATE');
  await db.from('job_reschedules').update({ status: 'withdrawn' }).eq('job_id', job.id).eq('status', 'pending');
  const row = unwrap(await db.from('job_reschedules').insert({ job_id: job.id, requested_by: req.user.id, proposed_at: b.proposedAt.toISOString(), reason: b.reason ?? null }).select().single());
  const when = b.proposedAt.toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' });
  if (worker) await tellCustomer(job, null, 'New time proposed', `${job.title}: the artisan asked to move the visit to ${when}.${b.reason ? ` “${b.reason}”` : ''}`);
  else await notify(job.artisan_id, 'maintenance_update', 'New time proposed', `${job.title}: the customer asked to move the visit to ${when}.${b.reason ? ` “${b.reason}”` : ''}`, { jobId: job.id });
  res.status(201).json({ reschedule: row });
});
r.post('/:id/reschedule/:rid/:decision', async (req, res) => {
  const accept = z.enum(['accept', 'decline']).parse(req.params.decision) === 'accept';
  const job = await loadJob(String(req.params.id));
  const { data: rs } = await db.from('job_reschedules').select('*').eq('id', uuid.parse(req.params.rid)).eq('job_id', job.id).eq('status', 'pending').maybeSingle();
  if (!rs) throw notFound('Request not found');
  const byWorker = await isWorker(job, rs.requested_by);
  const canDecide = byWorker ? isParty(job, req.user.id) : await isWorker(job, req.user.id);
  if (!canDecide) throw forbidden('The other side answers this request');
  await db.from('job_reschedules').update({ status: accept ? 'accepted' : 'declined', decided_at: new Date().toISOString() }).eq('id', rs.id);
  if (accept) await db.from('jobs').update({ scheduled_at: rs.proposed_at, reminder_sent_at: null }).eq('id', job.id);
  await notify(rs.requested_by, 'maintenance_update', accept ? 'New time accepted' : 'New time declined', `${job.title}${accept ? `: now ${new Date(rs.proposed_at).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' })}` : ': the original time stands'}.`, { jobId: job.id });
  res.json({ ok: true });
});
r.get('/:id/reschedules', async (req, res) => {
  const job = await loadJob(String(req.params.id));
  if (!isParty(job, req.user.id) && !(await isWorker(job, req.user.id))) throw forbidden();
  const { data } = await db.from('job_reschedules').select('*').eq('job_id', job.id).order('created_at', { ascending: false }).limit(10);
  res.json({ reschedules: data ?? [] });
});

// ───────── On site: check-in, pause, resume, progress ─────────
r.post('/:id/check-in', async (req, res) => {
  const b = z.object({ lat: z.number().optional(), lng: z.number().optional(), method: z.enum(['gps', 'manual']).default('gps') }).parse(req.body ?? {});
  const job = await loadJob(String(req.params.id));
  await mustWork(job, req.user.id);
  if (!['assigned', 'approved', 'diagnosing', 'in_progress'].includes(job.status)) throw badRequest('This job isn’t ready for check-in', 'BAD_STATE');
  const now = new Date().toISOString();
  // Location is recorded once, at check-in only (no tracking).
  await db.from('jobs').update({ checked_in_at: now, check_in_lat: b.lat ?? null, check_in_lng: b.lng ?? null, check_in_method: b.lat != null ? 'gps' : 'manual' }).eq('id', job.id);
  await db.from('job_updates').insert({ job_id: job.id, author_id: req.user.id, kind: 'check_in', body: b.lat != null ? 'Checked in on site (location recorded)' : 'Checked in on site', lat: b.lat ?? null, lng: b.lng ?? null });
  await tellCustomer(job, null, 'The artisan has arrived', job.title);
  res.json({ checkedInAt: now });
});
r.post('/:id/pause', async (req, res) => {
  const { reason } = z.object({ reason: z.string().trim().min(3).max(300) }).parse(req.body);
  const job = await loadJob(String(req.params.id));
  await mustWork(job, req.user.id);
  if (!['diagnosing', 'approved', 'in_progress'].includes(job.status) || job.paused_at) throw badRequest('This job can’t be paused now', 'BAD_STATE');
  await db.from('jobs').update({ paused_at: new Date().toISOString(), pause_reason: reason }).eq('id', job.id);
  await db.from('job_updates').insert({ job_id: job.id, author_id: req.user.id, kind: 'pause', body: reason });
  await tellCustomer(job, null, 'Work paused', `${job.title}: “${reason}”`);
  res.json({ ok: true });
});
r.post('/:id/resume', async (req, res) => {
  const job = await loadJob(String(req.params.id));
  await mustWork(job, req.user.id);
  if (!job.paused_at) throw badRequest('This job isn’t paused', 'BAD_STATE');
  await db.from('jobs').update({ paused_at: null, pause_reason: null }).eq('id', job.id);
  await db.from('job_updates').insert({ job_id: job.id, author_id: req.user.id, kind: 'resume', body: 'Work resumed' });
  await tellCustomer(job, null, 'Work resumed', job.title);
  res.json({ ok: true });
});
r.get('/:id/updates', async (req, res) => {
  const job = await loadJob(String(req.params.id));
  const worker = await isWorker(job, req.user.id);
  if (!worker && !isParty(job, req.user.id)) throw forbidden();
  const { data } = await db.from('job_updates').select('*, author:profiles!job_updates_author_id_fkey(first_name, last_name, avatar_url)').eq('job_id', job.id).order('created_at', { ascending: false }).limit(100);
  // Customers don't see internal approvals or the check-in coordinates.
  res.json({ updates: (data ?? []).filter((u: any) => worker || u.kind !== 'internal_approval').map((u: any) => (worker ? u : { ...u, lat: null, lng: null })) });
});
r.post('/:id/updates', async (req, res) => {
  const b = z.object({ body: z.string().trim().min(2).max(1000), photos: z.array(z.string().url()).max(6).default([]) }).parse(req.body);
  const job = await loadJob(String(req.params.id));
  await mustWork(job, req.user.id);
  const u = unwrap(await db.from('job_updates').insert({ job_id: job.id, author_id: req.user.id, kind: 'progress', body: b.body, photos: b.photos }).select().single());
  await tellCustomer(job, null, 'Progress update', `${job.title}: ${b.body.slice(0, 100)}`);
  if (job.assigned_technician_id === req.user.id && job.artisan_id !== req.user.id) void notify(job.artisan_id, 'maintenance_update', 'Technician posted progress', `${job.title}: ${b.body.slice(0, 100)}`, { jobId: job.id });
  res.status(201).json({ update: u });
});

// ───────── Variation orders: extra work needs the customer's approval and payment first ─────────
r.get('/:id/variations', async (req, res) => {
  const job = await loadJob(String(req.params.id));
  if (!isParty(job, req.user.id) && !(await isWorker(job, req.user.id))) throw forbidden();
  const { data } = await db.from('job_variations').select('*').eq('job_id', job.id).order('created_at', { ascending: false });
  res.json({ variations: data ?? [] });
});
r.post('/:id/variations', async (req, res) => {
  const b = z.object({
    description: z.string().trim().min(5).max(1000), reason: z.string().trim().min(5).max(500),
    materials: z.array(z.object({ item: z.string().trim().min(1).max(120), qty: z.number().positive(), costKobo: z.number().int().min(0) })).max(20).default([]),
    labourKobo: z.number().int().min(0).default(0), extraDays: z.number().int().min(0).max(60).default(0), photos: z.array(z.string().url()).max(6).default([]),
  }).parse(req.body);
  const job = await loadJob(String(req.params.id));
  await mustWork(job, req.user.id);
  if (!['diagnosing', 'awaiting_approval', 'approved', 'in_progress'].includes(job.status)) throw badRequest('Variations are for jobs in progress', 'BAD_STATE');
  const amount = b.materials.reduce((s, m) => s + Math.round(m.qty * m.costKobo), 0) + b.labourKobo;
  if (amount <= 0) throw badRequest('Add the extra labour or materials');
  const { data: open } = await db.from('job_variations').select('id').eq('job_id', job.id).in('status', ['pending', 'awaiting_payment']).limit(1);
  if (open?.length) throw conflict('There is already a variation waiting for the customer', 'VARIATION_PENDING');
  const v = unwrap(await db.from('job_variations').insert({ job_id: job.id, artisan_id: job.artisan_id, description: b.description, reason: b.reason, materials: b.materials, labour_kobo: b.labourKobo, amount_kobo: amount, extra_days: b.extraDays, photos: b.photos }).select().single());
  await notify(payerOf(job), 'revision_requested', 'Extra work needs your approval', `${job.title}: ${b.description.slice(0, 80)} (${naira(amount)}). Nothing extra is charged unless you approve.`, { jobId: job.id });
  res.status(201).json({ variation: v });
});
r.post('/:id/variations/:vid/:decision', requireVerified, moneyLimit, async (req, res) => {
  const decision = z.enum(['approve', 'reject']).parse(req.params.decision);
  const { note, callbackUrl } = z.object({ note: z.string().max(300).optional(), callbackUrl: z.string().max(500).refine(isWebUrl, 'Unsupported callback URL').optional() }).parse(req.body ?? {});
  const job = await loadJob(String(req.params.id));
  if (payerOf(job) !== req.user.id) throw forbidden('Whoever pays for the job decides on extra work', 'NOT_PAYER');
  const { data: v } = await db.from('job_variations').select('*').eq('id', uuid.parse(req.params.vid)).eq('job_id', job.id).maybeSingle();
  if (!v) throw notFound('Variation not found');
  if (decision === 'reject') {
    if (v.status !== 'pending') throw badRequest('Already decided', 'BAD_STATE');
    await db.from('job_variations').update({ status: 'rejected', decided_at: new Date().toISOString(), decision_note: note ?? null }).eq('id', v.id);
    await notify(job.artisan_id, 'revision_rejected', 'Extra work declined', `${job.title}: continue with the agreed scope.${note ? ` “${note}”` : ''}`, { jobId: job.id });
    return res.json({ status: 'rejected' });
  }
  if (!['pending', 'awaiting_payment'].includes(v.status)) throw badRequest('Already decided', 'BAD_STATE');
  const { data: e } = await db.from('escrows').select('id').eq('job_id', job.id).eq('kind', 'job').eq('status', 'held').maybeSingle();
  if (!e) throw conflict('There is no protected payment on this job to add to. Contact support.', 'NO_ESCROW');
  await db.from('job_variations').update({ status: 'awaiting_payment', decided_at: new Date().toISOString(), decision_note: note ?? null }).eq('id', v.id);
  const payment = await createPayment(req.user, 'job_topup', Number(v.amount_kobo), { job_id: job.id, variation_id: v.id }, { callbackUrl });
  res.status(201).json({ status: 'awaiting_payment', payment });
});
r.post('/:id/variations/:vid/withdraw', async (req, res) => {
  const job = await loadJob(String(req.params.id));
  await mustWork(job, req.user.id);
  const { data } = await db.from('job_variations').update({ status: 'withdrawn' }).eq('id', uuid.parse(req.params.vid)).eq('job_id', job.id).eq('status', 'pending').select('id').maybeSingle();
  if (!data) throw badRequest('Nothing to withdraw', 'BAD_STATE');
  res.json({ ok: true });
});

// ───────── Team: assign, auto-dispatch, internal approval ─────────
async function teamOf(ownerId: string) {
  const { data } = await db.from('team_members').select('user_id, artisan_role, skills, permissions, teams!inner(owner_id), member:profiles!team_members_user_id_fkey(id, first_name, last_name)')
    .eq('teams.owner_id', ownerId).eq('status', 'active');
  return (data ?? []) as any[];
}
async function canManageJobs(job: any, userId: string) {
  if (job.artisan_id === userId) return true;
  const team = await teamOf(job.artisan_id);
  return team.some((m) => m.user_id === userId && ['admin', 'operations', 'supervisor'].includes(m.artisan_role));
}
r.post('/:id/assign', async (req, res) => {
  const b = z.object({ technicianId: uuid.nullable(), supervisorId: uuid.nullable().optional(), deadlineAt: z.coerce.date().optional() }).parse(req.body);
  const job = await loadJob(String(req.params.id));
  if (!(await canManageJobs(job, req.user.id))) throw forbidden('Only the business owner, admins, operations or supervisors assign jobs');
  const team = await teamOf(job.artisan_id);
  for (const id of [b.technicianId, b.supervisorId].filter(Boolean) as string[])
    if (id !== job.artisan_id && !team.some((m) => m.user_id === id)) throw badRequest('Assign someone on your team', 'NOT_ON_TEAM');
  if (b.technicianId && b.technicianId !== job.artisan_id && !(await artisanPlan(job.artisan_id)).business) throw forbidden('Assigning technicians is part of the Artisan Business plan', 'PLAN_REQUIRED');
  await db.from('jobs').update({ assigned_technician_id: b.technicianId, ...(b.supervisorId !== undefined ? { supervisor_id: b.supervisorId } : {}), ...(b.deadlineAt ? { deadline_at: b.deadlineAt.toISOString() } : {}), internal_approved_at: null }).eq('id', job.id);
  const tech = team.find((m) => m.user_id === b.technicianId);
  await db.from('job_updates').insert({ job_id: job.id, author_id: req.user.id, kind: 'assignment', body: b.technicianId ? `Assigned to ${name(tech?.member)}` : 'Assignment cleared' });
  if (b.technicianId && b.technicianId !== req.user.id) void notify(b.technicianId, 'job_alert', 'New assignment', job.title, { jobId: job.id });
  res.json({ ok: true });
});
/** Rule-based dispatch: the technician whose skills fit and who has the fewest active jobs. */
r.post('/:id/auto-assign', async (req, res) => {
  const job = await loadJob(String(req.params.id));
  if (!(await canManageJobs(job, req.user.id))) throw forbidden();
  if (!(await artisanPlan(job.artisan_id)).business) throw forbidden('Automatic dispatch is part of the Artisan Business plan', 'PLAN_REQUIRED');
  const techs = (await teamOf(job.artisan_id)).filter((m) => m.user_id && ['technician', 'supervisor'].includes(m.artisan_role));
  if (!techs.length) throw badRequest('Add technicians to your team first', 'NO_TECHNICIANS');
  const want = String(job.category ?? '').toLowerCase();
  const { data: busy } = await db.from('jobs').select('assigned_technician_id').in('assigned_technician_id', techs.map((t) => t.user_id)).in('status', ACTIVE);
  const load = new Map<string, number>(); for (const x of busy ?? []) load.set(x.assigned_technician_id, (load.get(x.assigned_technician_id) ?? 0) + 1);
  const pick = techs.map((t) => ({ t, fit: (t.skills ?? []).some((s: string) => want.includes(String(s).toLowerCase()) || String(s).toLowerCase().includes(want.split(' ')[0])) ? 1 : 0, load: load.get(t.user_id) ?? 0 }))
    .sort((a, b) => b.fit - a.fit || a.load - b.load)[0].t;
  await db.from('jobs').update({ assigned_technician_id: pick.user_id, internal_approved_at: null }).eq('id', job.id);
  await db.from('job_updates').insert({ job_id: job.id, author_id: req.user.id, kind: 'assignment', body: `Auto-assigned to ${name(pick.member)}` });
  void notify(pick.user_id, 'job_alert', 'New assignment', job.title, { jobId: job.id });
  res.json({ technicianId: pick.user_id, name: name(pick.member) });
});
r.post('/:id/internal-approve', async (req, res) => {
  const job = await loadJob(String(req.params.id));
  const ok = job.artisan_id === req.user.id || job.supervisor_id === req.user.id || (await canManageJobs(job, req.user.id));
  if (!ok) throw forbidden('Only the owner or a supervisor approves work internally');
  await db.from('jobs').update({ internal_approved_at: new Date().toISOString() }).eq('id', job.id);
  await db.from('job_updates').insert({ job_id: job.id, author_id: req.user.id, kind: 'internal_approval', body: 'Work approved internally: ready to send to the customer' });
  if (job.assigned_technician_id && job.assigned_technician_id !== req.user.id) void notify(job.assigned_technician_id, 'maintenance_update', 'Work approved', `${job.title}: submit completion to the customer.`, { jobId: job.id });
  res.json({ ok: true });
});

// ───────── Materials ─────────
r.get('/:id/materials', async (req, res) => {
  const job = await loadJob(String(req.params.id));
  if (!isParty(job, req.user.id) && !(await isWorker(job, req.user.id))) throw forbidden();
  const { data } = await db.from('job_materials').select('*').eq('job_id', job.id).order('created_at');
  res.json({ materials: data ?? [] });
});
const MATERIAL = z.object({ item: z.string().trim().min(1).max(120), qty: z.number().positive().max(100000), unitCostKobo: z.number().int().min(0), suppliedBy: z.enum(['artisan', 'customer']).default('artisan'),
  supplier: z.string().max(120).optional(), receiptUrl: z.string().url().optional(), purchased: z.boolean().optional(), delivered: z.boolean().optional(), unusedQty: z.number().min(0).optional() });
const matRow = (b: Partial<z.infer<typeof MATERIAL>>) => Object.fromEntries(Object.entries({ item: b.item, qty: b.qty, unit_cost_kobo: b.unitCostKobo, supplied_by: b.suppliedBy, supplier: b.supplier, receipt_url: b.receiptUrl, purchased: b.purchased, delivered: b.delivered, unused_qty: b.unusedQty }).filter(([, v]) => v !== undefined));
r.post('/:id/materials', async (req, res) => {
  const b = MATERIAL.parse(req.body);
  const job = await loadJob(String(req.params.id));
  await mustWork(job, req.user.id);
  res.status(201).json({ material: unwrap(await db.from('job_materials').insert({ job_id: job.id, ...matRow(b) }).select().single()) });
});
r.patch('/:id/materials/:mid', async (req, res) => {
  const b = MATERIAL.partial().parse(req.body);
  const job = await loadJob(String(req.params.id));
  await mustWork(job, req.user.id);
  const { data } = await db.from('job_materials').update(matRow(b)).eq('id', uuid.parse(req.params.mid)).eq('job_id', job.id).select().maybeSingle();
  if (!data) throw notFound('Item not found');
  res.json({ material: data });
});
r.delete('/:id/materials/:mid', async (req, res) => {
  const job = await loadJob(String(req.params.id));
  await mustWork(job, req.user.id);
  await db.from('job_materials').delete().eq('id', uuid.parse(req.params.mid)).eq('job_id', job.id);
  res.status(204).end();
});

// ───────── Invoices ─────────
r.get('/:id/invoices', async (req, res) => {
  const job = await loadJob(String(req.params.id));
  const artisan = job.artisan_id === req.user.id || (job.artisan_id && (await teamAccess(req.user.id, job.artisan_id, 'finance')));
  if (!artisan && !isParty(job, req.user.id)) throw forbidden();
  const { data } = await db.from('job_invoices').select('*').eq('job_id', job.id).order('issued_at');
  res.json({ invoices: (data ?? []).map((i: any) => (artisan ? i : { ...i, commission_kobo: undefined })) });
});
r.get('/invoices/:invId/html', async (req, res) => {
  const { data: inv } = await db.from('job_invoices').select('*').eq('id', uuid.parse(req.params.invId)).maybeSingle();
  if (!inv) throw notFound('Invoice not found');
  const forArtisan = inv.artisan_id === req.user.id || (await teamAccess(req.user.id, inv.artisan_id, 'finance'));
  if (!forArtisan && inv.customer_id !== req.user.id) throw forbidden();
  const job = await loadJob(inv.job_id);
  const [{ data: a }, { data: c }, { data: ap }] = await Promise.all([
    db.from('profiles').select('first_name, last_name, email').eq('id', inv.artisan_id).maybeSingle(),
    db.from('profiles').select('first_name, last_name, email').eq('id', inv.customer_id).maybeSingle(),
    db.from('artisan_profiles').select('business_name, business_reg_no, account_type').eq('user_id', inv.artisan_id).maybeSingle(),
  ]);
  res.type('html').send(invoiceHtml(inv, job, a, c, ap, forArtisan));
});

// ───────── Disputes (spec §18) ─────────
const DISPUTE_CATS = ['poor_workmanship', 'incomplete_work', 'property_damage', 'unauthorised_charges', 'no_show', 'delays', 'wrong_materials', 'misrepresentation', 'payment', 'conduct', 'safety', 'fraud', 'other'] as const;
const EVIDENCE = z.array(z.object({ kind: z.enum(['photo', 'video', 'document', 'message', 'note']).default('photo'), url: z.string().url().optional(), note: z.string().max(500).optional() })).max(10).default([]);
r.post('/:id/disputes', async (req, res) => {
  const b = z.object({ category: z.enum(DISPUTE_CATS), description: z.string().trim().min(10).max(3000), evidence: EVIDENCE }).parse(req.body);
  const job = await loadJob(String(req.params.id));
  const worker = await isWorker(job, req.user.id);
  if (!isParty(job, req.user.id) && !worker) throw forbidden();
  if (!job.artisan_id || ['open', 'cancelled'].includes(job.status)) throw badRequest('Disputes are for jobs with a hired artisan', 'BAD_STATE');
  if (job.status === 'completed' && job.completed_at && Date.parse(job.completed_at) < Date.now() - 30 * 864e5) throw badRequest('This job was completed over 30 days ago. Use a warranty claim or contact support.', 'TOO_LATE');
  const ins = await db.from('job_disputes').insert({ job_id: job.id, opened_by: req.user.id, category: b.category, description: b.description, respond_by: new Date(Date.now() + 72 * 3600_000).toISOString() }).select().single();
  if (ins.error) throw conflict(ins.error.code === '23505' ? 'There is already an open dispute on this job' : 'Could not open the dispute', 'DISPUTE_OPEN');
  const d = ins.data;
  if (b.evidence.length) await db.from('job_dispute_evidence').insert(b.evidence.map((e) => ({ dispute_id: d.id, author_id: req.user.id, kind: e.kind, url: e.url ?? null, note: e.note ?? null })));
  const other = worker ? approverOf(job) : job.artisan_id;
  await notify(other, 'dispute', 'Dispute opened: response required', `${job.title}: please respond within 72 hours with your side and any evidence. The payment stays protected until it is resolved.`, { jobId: job.id, disputeId: d.id });
  await notify(req.user.id, 'dispute', 'Dispute opened', `${job.title}: RentCreeb will review both sides. The payment stays protected until it is resolved.`, { jobId: job.id, disputeId: d.id });
  res.status(201).json({ dispute: d });
});
r.get('/:id/disputes', async (req, res) => {
  const job = await loadJob(String(req.params.id));
  if (!isParty(job, req.user.id) && !(await isWorker(job, req.user.id))) throw forbidden();
  const { data } = await db.from('job_disputes').select('*, job_dispute_evidence(*)').eq('job_id', job.id).order('created_at', { ascending: false });
  res.json({ disputes: data ?? [] });
});
async function disputeFor(id: string, userId: string) {
  const { data: d } = await db.from('job_disputes').select('*').eq('id', uuid.parse(id)).maybeSingle();
  if (!d) throw notFound('Dispute not found');
  const job = await loadJob(d.job_id);
  const worker = await isWorker(job, userId);
  if (!isParty(job, userId) && !worker) throw forbidden();
  return { d, job, worker };
}
r.post('/disputes/:did/respond', async (req, res) => {
  const b = z.object({ response: z.string().trim().min(5).max(3000), evidence: EVIDENCE, mediation: z.boolean().default(false) }).parse(req.body);
  const { d, job } = await disputeFor(String(req.params.did), req.user.id);
  if (d.opened_by === req.user.id) throw badRequest('The other side responds to this dispute');
  if (!['open', 'responded'].includes(d.status)) throw badRequest('This dispute is with RentCreeb now', 'BAD_STATE');
  await db.from('job_disputes').update({ response: b.response, responded_at: new Date().toISOString(), status: 'under_review', mediation_requested: b.mediation }).eq('id', d.id);
  if (b.evidence.length) await db.from('job_dispute_evidence').insert(b.evidence.map((e) => ({ dispute_id: d.id, author_id: req.user.id, kind: e.kind, url: e.url ?? null, note: e.note ?? null })));
  await notify(d.opened_by, 'dispute', 'Response received', `${job.title}: the other side responded. RentCreeb is reviewing the dispute.`, { jobId: job.id, disputeId: d.id });
  res.json({ status: 'under_review' });
});
r.post('/disputes/:did/evidence', async (req, res) => {
  const b = z.object({ evidence: EVIDENCE }).parse(req.body);
  const { d } = await disputeFor(String(req.params.did), req.user.id);
  if (['resolved', 'closed'].includes(d.status)) throw badRequest('This dispute is closed', 'BAD_STATE');
  if (b.evidence.length) await db.from('job_dispute_evidence').insert(b.evidence.map((e) => ({ dispute_id: d.id, author_id: req.user.id, kind: e.kind, url: e.url ?? null, note: e.note ?? null })));
  res.status(201).json({ ok: true });
});
r.post('/disputes/:did/appeal', async (req, res) => {
  const { reason } = z.object({ reason: z.string().trim().min(10).max(2000) }).parse(req.body);
  const { d, job } = await disputeFor(String(req.params.did), req.user.id);
  if (d.status !== 'resolved' || !d.resolved_at || Date.parse(d.resolved_at) < Date.now() - 7 * 864e5) throw badRequest('Appeals are open for 7 days after a decision', 'BAD_STATE');
  await db.from('job_disputes').update({ status: 'appealed', appeal_reason: reason, appealed_by: req.user.id, appealed_at: new Date().toISOString() }).eq('id', d.id);
  for (const uid of [approverOf(job), job.artisan_id].filter((x) => x && x !== req.user.id)) await notify(uid, 'dispute', 'Decision appealed', `${job.title}: the decision was appealed and will be reviewed again.`, { jobId: job.id, disputeId: d.id });
  res.json({ status: 'appealed' });
});

// ───────── Warranties ─────────
r.get('/warranties/mine', async (req, res) => {
  const { data, error } = await db.from('job_warranties').select('*, jobs(id, title, area), warranty_claims(*)').or(`customer_id.eq.${req.user.id},artisan_id.eq.${req.user.id}`).order('ends_on', { ascending: false });
  if (error) return res.json({ warranties: [] });
  const today = new Date().toISOString().slice(0, 10);
  res.json({ warranties: (data ?? []).map((w: any) => ({ ...w, active: w.status === 'active' && w.ends_on >= today, role: w.artisan_id === req.user.id ? 'artisan' : 'customer' })) });
});
r.post('/warranties/:wid/claims', async (req, res) => {
  const b = z.object({ description: z.string().trim().min(10).max(2000), photos: z.array(z.string().url()).max(6).default([]) }).parse(req.body);
  const { data: w } = await db.from('job_warranties').select('*, jobs(title)').eq('id', uuid.parse(req.params.wid)).maybeSingle();
  if (!w || w.customer_id !== req.user.id) throw notFound('Warranty not found');
  if (w.status !== 'active' || w.ends_on < new Date().toISOString().slice(0, 10)) throw badRequest('This warranty has ended', 'EXPIRED');
  const { data: open } = await db.from('warranty_claims').select('id').eq('warranty_id', w.id).in('status', ['open', 'accepted']).limit(1);
  if (open?.length) throw conflict('You already have an open claim on this warranty');
  const c = unwrap(await db.from('warranty_claims').insert({ warranty_id: w.id, claimant_id: req.user.id, description: b.description, photos: b.photos }).select().single());
  await notify(w.artisan_id, 'maintenance_update', 'Warranty claim', `${(w as any).jobs?.title ?? 'A job'}: the customer reported a problem covered by your warranty. Please respond.`, { jobId: w.job_id, claimId: c.id });
  res.status(201).json({ claim: c });
});
r.post('/warranty-claims/:cid/:decision', async (req, res) => {
  const decision = z.enum(['accept', 'fixed', 'reject', 'escalate']).parse(req.params.decision);
  const { response } = z.object({ response: z.string().trim().max(1000).optional() }).parse(req.body ?? {});
  const { data: c } = await db.from('warranty_claims').select('*, job_warranties(*, jobs(title))').eq('id', uuid.parse(req.params.cid)).maybeSingle();
  if (!c) throw notFound('Claim not found');
  const w = (c as any).job_warranties;
  if (decision === 'escalate') {
    if (c.claimant_id !== req.user.id || !['rejected', 'accepted'].includes(c.status)) throw badRequest('You can escalate a rejected or unfixed claim', 'BAD_STATE');
    await db.from('warranty_claims').update({ status: 'escalated' }).eq('id', c.id);
    await notify(w.artisan_id, 'maintenance_update', 'Warranty claim escalated', `${w.jobs?.title}: RentCreeb Support will review it.`, { jobId: w.job_id });
    return res.json({ status: 'escalated' });
  }
  if (w.artisan_id !== req.user.id) throw forbidden();
  if (decision === 'reject' && !response) throw badRequest('Explain why the claim isn’t covered');
  const status = decision === 'accept' ? 'accepted' : decision === 'fixed' ? 'fixed' : 'rejected';
  await db.from('warranty_claims').update({ status, response: response ?? null, responded_at: new Date().toISOString() }).eq('id', c.id);
  await notify(c.claimant_id, 'maintenance_update', status === 'fixed' ? 'Warranty repair done' : status === 'accepted' ? 'Warranty claim accepted' : 'Warranty claim declined', `${w.jobs?.title}${response ? `: “${response}”` : ''}${status === 'rejected' ? ' You can escalate it to RentCreeb.' : ''}`, { jobId: w.job_id });
  res.json({ status });
});

export default r;
