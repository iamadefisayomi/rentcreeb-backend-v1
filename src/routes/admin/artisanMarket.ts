import type { Router } from 'express';
import { z } from 'zod';
import { db } from '../../lib/supabase';
import { badRequest, conflict, notFound } from '../../lib/errors';
import { uuid } from '../../lib/common';
import { notify } from '../../services/notify';
import { refundEscrow, reduceEscrow, releaseEscrow } from '../../services/escrow';
import { approverOf } from '../../services/jobOrders';
import { clearCategoryCache, refreshLevel } from '../../services/artisanMarket';
import { issueCreditNote } from '../../services/artisanDocs';
import { audit, PERSON } from './shared';
import { signPrivateUrl } from '../../lib/bunny';

/**
 * Admin: artisan marketplace (migration 051). Professional verification of credentials, account status and
 * restricted categories, disputes (with the protected-payment outcome), review moderation, awards, service
 * categories (incl. which are high-risk), Academy courses, and artisan KPIs. Every change is audited.
 */
export function mountArtisanMarket(r: Router) {
  // ───────── Professional verification ─────────
  r.get('/artisan-credentials', async (req, res) => {
    const { status } = z.object({ status: z.enum(['pending', 'verified', 'rejected', 'expired']).default('pending') }).parse(req.query);
    const { data, error } = await db.from('artisan_credentials').select(`*, artisan:profiles!artisan_credentials_artisan_id_fkey(${PERSON})`).eq('status', status).order('created_at', { ascending: status === 'pending' }).limit(200);
    res.json({ credentials: error ? [] : data ?? [] });
  });
  r.get('/artisan-credentials/:id/url', async (req, res) => {
    const { data: c } = await db.from('artisan_credentials').select('storage_path').eq('id', uuid.parse(req.params.id)).maybeSingle();
    if (!c?.storage_path) throw notFound('No file attached');
    await audit(req, 'artisan.credential_viewed', 'artisan_credential', String(req.params.id));
    res.json({ url: signPrivateUrl(c.storage_path, 300) });
  });
  /** Verify or reject a credential. Verifying with services clears the artisan for that high-risk work. */
  r.post('/artisan-credentials/:id/decision', async (req, res) => {
    const b = z.object({ approve: z.boolean(), reason: z.string().max(500).optional(), categoryCodes: z.array(z.string().max(60)).max(20).default([]) }).parse(req.body);
    const id = uuid.parse(req.params.id);
    const { data: c } = await db.from('artisan_credentials').select('*').eq('id', id).maybeSingle();
    if (!c) throw notFound('Credential not found');
    if (!b.approve && !b.reason) throw badRequest('Say what needs fixing');
    await db.from('artisan_credentials').update({ status: b.approve ? 'verified' : 'rejected', review_note: b.reason ?? null, reviewed_by: req.user.id, reviewed_at: new Date().toISOString(),
      ...(b.approve && b.categoryCodes.length ? { category_codes: b.categoryCodes } : {}) }).eq('id', id);
    const { data: ap } = await db.from('artisan_profiles').select('professional_status, professional_categories').eq('user_id', c.artisan_id).maybeSingle();
    if (b.approve && ['certificate', 'licence', 'association', 'training'].includes(c.kind)) {
      const cats = [...new Set([...(ap?.professional_categories ?? []), ...(b.categoryCodes.length ? b.categoryCodes : c.category_codes ?? [])])];
      await db.from('artisan_profiles').update({ professional_status: 'verified', professional_categories: cats, professional_verified_at: new Date().toISOString(), professional_note: null }).eq('user_id', c.artisan_id);
    } else if (!b.approve) {
      const { count } = await db.from('artisan_credentials').select('id', { count: 'exact', head: true }).eq('artisan_id', c.artisan_id).eq('status', 'pending');
      if (!count && ap?.professional_status === 'submitted') await db.from('artisan_profiles').update({ professional_status: 'rejected', professional_note: b.reason ?? null }).eq('user_id', c.artisan_id);
    }
    await audit(req, b.approve ? 'artisan.credential_verified' : 'artisan.credential_rejected', 'artisan', c.artisan_id, { credential: id, title: c.title, categories: b.categoryCodes, reason: b.reason ?? null });
    await notify(c.artisan_id, 'verification', b.approve ? 'Credential verified' : 'Credential needs attention', b.approve ? `${c.title} was verified.${b.categoryCodes.length ? ' You can now quote on the matching safety-critical jobs.' : ''}` : `${c.title}: ${b.reason}`);
    void refreshLevel(c.artisan_id);
    res.json({ ok: true });
  });
  /** Remove professional clearance for some or all services (e.g. a licence was withdrawn). */
  r.post('/artisans/:id/professional', async (req, res) => {
    const b = z.object({ categories: z.array(z.string().max(60)).max(30), reason: z.string().min(3).max(500) }).parse(req.body);
    const id = uuid.parse(req.params.id);
    const { data: prev } = await db.from('artisan_profiles').select('professional_status, professional_categories').eq('user_id', id).maybeSingle();
    if (!prev) throw notFound('Artisan not found');
    await db.from('artisan_profiles').update({ professional_categories: b.categories, professional_status: b.categories.length ? 'verified' : 'none', professional_note: b.reason }).eq('user_id', id);
    await audit(req, 'artisan.professional_changed', 'artisan', id, { previous: prev.professional_categories, next: b.categories, reason: b.reason });
    await notify(id, 'verification', 'Professional verification updated', b.reason);
    res.json({ ok: true });
  });

  // ───────── Account status and restricted categories ─────────
  r.post('/artisans/:id/status', async (req, res) => {
    const b = z.object({ status: z.enum(['active', 'restricted', 'under_review', 'suspended']), reason: z.string().trim().min(3).max(500), restrictedCategories: z.array(z.string().max(60)).max(30).optional() }).parse(req.body);
    const id = uuid.parse(req.params.id);
    const { data: prev } = await db.from('artisan_profiles').select('account_status, restricted_categories').eq('user_id', id).maybeSingle();
    if (!prev) throw notFound('Artisan not found');
    await db.from('artisan_profiles').update({ account_status: b.status, account_status_reason: b.reason, ...(b.restrictedCategories ? { restricted_categories: b.restrictedCategories } : {}) }).eq('user_id', id);
    await audit(req, 'artisan.status_changed', 'artisan', id, { previous: prev, next: { status: b.status, restricted: b.restrictedCategories ?? prev.restricted_categories }, reason: b.reason });
    const text = b.status === 'active' ? 'Your artisan account is active again.' : b.status === 'suspended' ? `Your artisan account is suspended: ${b.reason}. You can still withdraw money you have already earned.` : b.status === 'restricted' ? `Some work is restricted on your account: ${b.reason}` : `Your account is under review: ${b.reason}`;
    await notify(id, 'announcement', 'Artisan account update', text);
    res.json({ ok: true });
  });

  // ───────── Disputes ─────────
  r.get('/disputes', async (req, res) => {
    const { status } = z.object({ status: z.enum(['active', 'resolved', 'all']).default('active') }).parse(req.query);
    let q = db.from('job_disputes').select(`*, job_dispute_evidence(*), opener:profiles!job_disputes_opened_by_fkey(${PERSON}), jobs(id, title, status, artisan_id, landlord_id, tenant_id, payer, created_by, accepted_quote_id)`).order('created_at', { ascending: false }).limit(200);
    if (status === 'active') q = q.in('status', ['open', 'responded', 'under_review', 'appealed']);
    if (status === 'resolved') q = q.in('status', ['resolved', 'closed']);
    const { data, error } = await q;
    if (error) return res.json({ disputes: [] });
    const jobIds = (data ?? []).map((d: any) => d.job_id);
    const { data: esc } = jobIds.length ? await db.from('escrows').select('job_id, amount_kobo, status').in('job_id', jobIds).eq('kind', 'job') : { data: [] as any[] };
    res.json({ disputes: (data ?? []).map((d: any) => ({ ...d, escrow: (esc ?? []).find((e: any) => e.job_id === d.job_id) ?? null, overdue: d.status === 'open' && d.respond_by && Date.parse(d.respond_by) < Date.now() })) });
  });
  /**
   * Resolve a dispute. Outcomes on the protected payment (when it is still held):
   *   completion → release to the artisan;  correction → job back to in progress, money stays held;
   *   partial_refund → refund `refundKobo` to the payer and release the rest;  full_refund → refund all, job cancelled;
   *   other → no money movement. Already-released money is never clawed back here (finance handles it).
   */
  r.post('/disputes/:id/resolve', async (req, res) => {
    const b = z.object({ resolution: z.enum(['completion', 'correction', 'partial_refund', 'full_refund', 'other']), note: z.string().trim().min(5).max(2000), refundKobo: z.number().int().positive().optional() }).parse(req.body);
    const id = uuid.parse(req.params.id);
    const { data: d } = await db.from('job_disputes').select('*, jobs(*)').eq('id', id).maybeSingle();
    if (!d) throw notFound('Dispute not found');
    if (['resolved', 'closed'].includes(d.status)) throw conflict('Already resolved');
    const job = (d as any).jobs;
    const { data: e } = await db.from('escrows').select('id, amount_kobo, status').eq('job_id', job.id).eq('kind', 'job').eq('status', 'held').maybeSingle();
    let refunded = 0; const now = new Date().toISOString();
    if (b.resolution === 'partial_refund') {
      if (!b.refundKobo) throw badRequest('Enter the refund amount');
      if (!e) throw conflict('The payment is no longer held, so a refund must be handled by finance', 'NOT_HELD');
      if (b.refundKobo >= Number(e.amount_kobo)) throw badRequest('Use a full refund instead');
      await reduceEscrow(e.id, Number(e.amount_kobo) - b.refundKobo); refunded = b.refundKobo;
      await releaseEscrow(e.id);
      await db.from('jobs').update({ status: 'completed', completed_at: now }).eq('id', job.id);
    } else if (b.resolution === 'full_refund') {
      if (!e) throw conflict('The payment is no longer held, so a refund must be handled by finance', 'NOT_HELD');
      const r1 = await refundEscrow(e.id); refunded = r1?.refunded ?? Number(e.amount_kobo);
      await db.from('jobs').update({ status: 'cancelled', cancelled_at: now, cancel_reason: 'Dispute: full refund' }).eq('id', job.id);
    } else if (b.resolution === 'completion') {
      if (e) await releaseEscrow(e.id);
      if (job.status !== 'completed') await db.from('jobs').update({ status: 'completed', completed_at: now }).eq('id', job.id);
    } else if (b.resolution === 'correction') {
      if (['awaiting_confirmation', 'completed'].includes(job.status)) await db.from('jobs').update({ status: 'in_progress' }).eq('id', job.id);
    }
    if (refunded) await issueCreditNote({ jobId: job.id, artisanId: job.artisan_id, customerId: approverOf(job), amountKobo: refunded, reason: `Dispute outcome: ${b.resolution.replace('_', ' ')}` });
    await db.from('job_disputes').update({ status: 'resolved', resolution: b.resolution, resolution_note: b.note, refund_kobo: refunded || null, resolved_by: req.user.id, resolved_at: now }).eq('id', id);
    await audit(req, 'dispute.resolved', 'job_dispute', id, { job: job.id, resolution: b.resolution, refundKobo: refunded, note: b.note, escrowHeld: !!e });
    const line = `${job.title}: ${b.note}${refunded ? ` ₦${(refunded / 100).toLocaleString('en-NG')} refunded.` : ''} You can appeal within 7 days.`;
    for (const uid of [approverOf(job), job.artisan_id].filter(Boolean)) await notify(uid, 'dispute', 'Dispute decided', line, { jobId: job.id, disputeId: id });
    void refreshLevel(job.artisan_id);
    res.json({ ok: true, refundedKobo: refunded });
  });
  r.post('/disputes/:id/close', async (req, res) => {
    const { note } = z.object({ note: z.string().min(3).max(500) }).parse(req.body);
    const id = uuid.parse(req.params.id);
    await db.from('job_disputes').update({ status: 'closed', resolution_note: note, resolved_by: req.user.id, resolved_at: new Date().toISOString() }).eq('id', id);
    await audit(req, 'dispute.closed', 'job_dispute', id, { note });
    res.json({ ok: true });
  });

  // ───────── Review moderation ─────────
  r.get('/reviews/flagged', async (_req, res) => {
    const { data, error } = await db.from('job_reviews').select('*, reviewer:profiles!job_reviews_reviewer_id_fkey(first_name, last_name), reviewee:profiles!job_reviews_reviewee_id_fkey(first_name, last_name), jobs(title)').eq('flagged', true).order('created_at', { ascending: false }).limit(200);
    res.json({ reviews: error ? [] : data ?? [] });
  });
  r.post('/job-reviews/:id/moderate', async (req, res) => {
    const b = z.object({ hide: z.boolean(), reason: z.string().min(3).max(500) }).parse(req.body);
    const id = uuid.parse(req.params.id);
    const { data } = await db.from('job_reviews').update({ hidden: b.hide, flagged: false }).eq('id', id).select('reviewee_id').maybeSingle();
    if (!data) throw notFound('Review not found');
    await audit(req, b.hide ? 'review.hidden' : 'review.kept', 'job_review', id, { reason: b.reason });
    res.json({ ok: true });
  });

  // ───────── Awards (earned, transparent criteria) ─────────
  r.get('/artisan-awards', async (_req, res) => {
    const { data, error } = await db.from('artisan_awards').select(`*, artisan:profiles!artisan_awards_artisan_id_fkey(${PERSON})`).order('created_at', { ascending: false }).limit(200);
    res.json({ awards: error ? [] : data ?? [] });
  });
  r.post('/artisan-awards', async (req, res) => {
    const b = z.object({ artisanId: uuid, award: z.enum(['artisan_of_the_month', 'best_customer_service', 'best_workmanship', 'most_reliable', 'rising_artisan', 'best_business', 'community_impact']),
      period: z.string().regex(/^\d{4}(-\d{2})?$/), note: z.string().min(5).max(500) }).parse(req.body);
    const { data, error } = await db.from('artisan_awards').insert({ artisan_id: b.artisanId, award: b.award, period: b.period, note: b.note, awarded_by: req.user.id }).select().single();
    if (error) throw conflict('That award was already given for this period');
    await audit(req, 'artisan.award_given', 'artisan', b.artisanId, { award: b.award, period: b.period, note: b.note });
    await notify(b.artisanId, 'announcement', 'You won an award 🏆', `${b.award.replace(/_/g, ' ')} (${b.period}). ${b.note}`);
    res.status(201).json({ award: data });
  });
  r.post('/artisan-awards/:id/revoke', async (req, res) => {
    const { reason } = z.object({ reason: z.string().min(3).max(500) }).parse(req.body);
    const id = uuid.parse(req.params.id);
    await db.from('artisan_awards').update({ revoked_at: new Date().toISOString() }).eq('id', id);
    await audit(req, 'artisan.award_revoked', 'artisan_award', id, { reason });
    res.json({ ok: true });
  });

  // ───────── Service categories ─────────
  r.get('/service-categories', async (_req, res) => {
    const { data, error } = await db.from('service_categories').select('*').order('parent_code', { nullsFirst: true }).order('sort_order');
    res.json({ categories: error ? [] : data ?? [] });
  });
  r.post('/service-categories', async (req, res) => {
    const b = z.object({ code: z.string().regex(/^[a-z]+(\.[a-z0-9_]+)?$/), parentCode: z.string().nullable().optional(), name: z.string().min(2).max(80), highRisk: z.boolean().default(false), sortOrder: z.number().int().default(50) }).parse(req.body);
    const { error } = await db.from('service_categories').insert({ code: b.code, parent_code: b.parentCode ?? null, name: b.name, high_risk: b.highRisk, sort_order: b.sortOrder });
    if (error) throw conflict('That code already exists or the parent is unknown');
    clearCategoryCache();
    await audit(req, 'service_category.created', 'service_category', b.code, b);
    res.status(201).json({ ok: true });
  });
  r.patch('/service-categories/:code', async (req, res) => {
    const b = z.object({ name: z.string().min(2).max(80).optional(), highRisk: z.boolean().optional(), active: z.boolean().optional(), sortOrder: z.number().int().optional() }).parse(req.body);
    const code = String(req.params.code);
    const { data: prev } = await db.from('service_categories').select('*').eq('code', code).maybeSingle();
    if (!prev) throw notFound('Category not found');
    const patch = Object.fromEntries(Object.entries({ name: b.name, high_risk: b.highRisk, active: b.active, sort_order: b.sortOrder }).filter(([, v]) => v !== undefined));
    await db.from('service_categories').update(patch).eq('code', code);
    clearCategoryCache();
    await audit(req, 'service_category.updated', 'service_category', code, { previous: prev, next: patch });
    res.json({ ok: true });
  });

  // ───────── Academy ─────────
  r.get('/academy', async (_req, res) => {
    const { data, error } = await db.from('academy_courses').select('*').order('sort_order');
    const { data: done } = await db.from('academy_progress').select('course_id').not('completed_at', 'is', null).then((x) => x, () => ({ data: [] as any[] }));
    const n = new Map<string, number>(); for (const p of done ?? []) n.set(p.course_id, (n.get(p.course_id) ?? 0) + 1);
    res.json({ courses: error ? [] : (data ?? []).map((c: any) => ({ ...c, completions: n.get(c.id) ?? 0 })) });
  });
  const COURSE = z.object({ slug: z.string().regex(/^[a-z0-9-]{3,60}$/), module: z.enum(['customer_service', 'business', 'technical', 'safety', 'digital', 'quotation', 'finance', 'marketing', 'quality', 'compliance']),
    title: z.string().min(3).max(120), summary: z.string().min(5).max(300), body: z.string().min(20).max(20000), videoUrl: z.string().url().nullable().optional(), minutes: z.number().int().min(1).max(240).default(5),
    quiz: z.array(z.object({ q: z.string().min(3).max(300), options: z.array(z.string().min(1).max(200)).min(2).max(6), answer: z.number().int().min(0).max(5) })).max(20).default([]),
    published: z.boolean().default(true), sortOrder: z.number().int().default(50) });
  const courseRow = (b: Partial<z.infer<typeof COURSE>>) => Object.fromEntries(Object.entries({ slug: b.slug, module: b.module, title: b.title, summary: b.summary, body: b.body, video_url: b.videoUrl, minutes: b.minutes, quiz: b.quiz, published: b.published, sort_order: b.sortOrder }).filter(([, v]) => v !== undefined));
  r.post('/academy', async (req, res) => {
    const b = COURSE.parse(req.body);
    const { data, error } = await db.from('academy_courses').insert(courseRow(b)).select().single();
    if (error) throw conflict('A course with that slug already exists');
    await audit(req, 'academy.course_created', 'academy_course', data.id, { slug: b.slug });
    res.status(201).json({ course: data });
  });
  r.patch('/academy/:id', async (req, res) => {
    const b = COURSE.partial().parse(req.body);
    const id = uuid.parse(req.params.id);
    const { data } = await db.from('academy_courses').update(courseRow(b)).eq('id', id).select().maybeSingle();
    if (!data) throw notFound('Course not found');
    await audit(req, 'academy.course_updated', 'academy_course', id, { fields: Object.keys(b) });
    res.json({ course: data });
  });

  // ───────── Artisan KPIs (spec §30) ─────────
  r.get('/artisan-kpis', async (req, res) => {
    const { days } = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }).parse(req.query);
    const since = new Date(Date.now() - days * 864e5).toISOString();
    const safe = async <T>(p: PromiseLike<T>, fb: T): Promise<T> => { try { return await p; } catch { return fb; } };
    const [aps, jobs, quotes, escrows, disputes, subs] = await Promise.all([
      safe(db.from('artisan_profiles').select('user_id, review_status, account_status, available, availability_status, account_type, level, professional_status, categories, created_at').then((x) => x.data ?? []), [] as any[]),
      safe(db.from('jobs').select('id, status, category, landlord_id, artisan_id, created_at, completed_at, created_by, area, properties(area)').gte('created_at', since).then((x) => x.data ?? []), [] as any[]),
      safe(db.from('job_quotes').select('job_id, artisan_id, created_at, status, jobs(created_at)').gte('created_at', since).neq('status', 'draft').then((x) => x.data ?? []), [] as any[]),
      safe(db.from('escrows').select('amount_kobo, fee_kobo, status, released_at, payee_id').eq('kind', 'job').gte('created_at', since).then((x) => x.data ?? []), [] as any[]),
      safe(db.from('job_disputes').select('id, status, category').gte('created_at', since).then((x) => x.data ?? []), [] as any[]),
      safe(db.from('subscriptions').select('status, expires_at, subscription_plans!inner(audience, price_kobo, code)').eq('subscription_plans.audience', 'artisan').eq('status', 'active').then((x) => x.data ?? []), [] as any[]),
    ]);
    const approved = aps.filter((a: any) => a.review_status === 'approved');
    const completed = jobs.filter((j: any) => j.status === 'completed');
    const hired = jobs.filter((j: any) => j.artisan_id);
    const released = escrows.filter((e: any) => e.status === 'released');
    const gmv = released.reduce((s: number, e: any) => s + Number(e.amount_kobo), 0);
    const commission = released.reduce((s: number, e: any) => s + Number(e.fee_kobo ?? 0), 0);
    const activeIds = new Set([...quotes.map((q: any) => q.artisan_id), ...hired.map((j: any) => j.artisan_id)]);
    const firstJobDone = new Set(completed.map((j: any) => j.artisan_id));
    const newcomers = aps.filter((a: any) => a.created_at >= since);
    const responses = quotes.map((q: any) => (Date.parse(q.created_at) - Date.parse(q.jobs?.created_at ?? q.created_at)) / 60000).filter((m: number) => m >= 0).sort((a: number, b: number) => a - b);
    const perCustomer = new Map<string, number>(); for (const j of completed) perCustomer.set(j.landlord_id, (perCustomer.get(j.landlord_id) ?? 0) + 1);
    const by = (xs: any[], key: (x: any) => string | null | undefined) => { const m = new Map<string, number>(); for (const x of xs) { const k = key(x) || 'Unknown'; m.set(k, (m.get(k) ?? 0) + 1); } return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, n]) => ({ key: k, count: n })); };
    const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : 0);
    res.json({
      days,
      supply: { total: aps.length, verified: approved.length, active: activeIds.size, available: approved.filter((a: any) => a.available !== false && (a.availability_status ?? 'available') === 'available').length,
        newRegistrations: newcomers.length, activationRate: pct(newcomers.filter((a: any) => firstJobDone.has(a.user_id)).length, newcomers.length), professionallyVerified: approved.filter((a: any) => a.professional_status === 'verified').length,
        suspended: aps.filter((a: any) => a.account_status === 'suspended').length, byAccountType: by(aps, (a) => a.account_type ?? 'individual'), byLevel: by(approved, (a) => a.level ?? 'none') },
      demand: { jobRequests: jobs.length, customerRequests: jobs.filter((j: any) => j.created_by === 'customer').length, acceptanceRate: pct(hired.length, jobs.length), completionRate: pct(completed.length, hired.length),
        medianResponseMinutes: responses.length ? Math.round(responses[Math.floor(responses.length / 2)]) : null, byCategory: by(jobs, (j) => j.category), byArea: by(jobs, (j) => j.area ?? j.properties?.area) },
      money: { gmvKobo: gmv, commissionKobo: commission, avgJobKobo: released.length ? Math.round(gmv / released.length) : 0,
        subscriptions: subs.length, subscriptionMrrKobo: subs.reduce((s: number, x: any) => s + Number(x.subscription_plans?.price_kobo ?? 0), 0) },
      quality: { disputes: disputes.length, disputeRate: pct(disputes.length, completed.length), repeatCustomerRate: pct([...perCustomer.values()].filter((n) => n > 1).length, perCustomer.size), disputesByCategory: by(disputes, (d) => d.category) },
    });
  });
}
