import type { Router } from 'express';
import { z } from 'zod';
import { db, dbError } from '../../lib/supabase';
import { badRequest, notFound } from '../../lib/errors';
import { aiJson } from '../../lib/ai';
import { env } from '../../config/env';
import { uuid } from '../../lib/common';
import { audit } from './shared';
import { clearSeoCache, DEFAULT_SETTINGS, getSettings, healthReport, slug as toSlug } from '../../services/seo';
import { searchConsoleReport, searchConsoleStatus } from '../../services/searchConsole';
import { report } from '../../services/webAnalytics';

/** Internal site paths only: an absolute or protocol-relative URL here would turn the site into an open redirect. */
const sitePath = z.string().trim().max(300).regex(/^\/(?!\/)[A-Za-z0-9/_\-.]*$/, 'Use a path on this site, like /for-rent/lagos');
/** Image hosts the website's image optimiser accepts (website next.config.ts remotePatterns). */
const IMAGE_HOSTS = ['rentcreeb.b-cdn.net', 'storage.googleapis.com', 'ik.imagekit.io', 'images.unsplash.com'];
const PROTECTED = /^\/($|api\/|dashboard|signin|signup|admin|_next\/)/;
const notReady = (e: any) => e && ['42P01', 'PGRST205', '42703', 'PGRST204'].includes(e.code);
const ready = (e: any) => { if (notReady(e)) throw badRequest('Run migration 067 first', 'NOT_READY'); if (e) throw dbError(e); };

const articleBody = z.object({
  title: z.string().trim().min(5).max(160), slug: z.string().trim().max(100).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).optional(),
  seoTitle: z.string().trim().max(70).nullable().optional(), description: z.string().trim().max(320).nullable().optional(),
  excerpt: z.string().trim().max(600).nullable().optional(), bodyMd: z.string().max(100_000).default(''),
  coverUrl: z.string().trim().url().refine((u) => IMAGE_HOSTS.includes(new URL(u).hostname) && u.startsWith('https://'), 'Upload the cover to RentCreeb media first (the site only shows images from its own media hosts)').nullable().optional(), coverAlt: z.string().trim().max(200).nullable().optional(),
  authorName: z.string().trim().min(2).max(80).default('RentCreeb team'), category: z.string().trim().min(2).max(40).default('guides'),
  tags: z.array(z.string().trim().min(1).max(40)).max(12).default([]), noindex: z.boolean().default(false),
  canonicalUrl: z.string().trim().url().startsWith('https://').nullable().optional(), relatedPaths: z.array(sitePath).max(12).default([]),
  aiAssisted: z.boolean().default(false),
});
const toRow = (b: z.infer<typeof articleBody>) => ({
  title: b.title, slug: b.slug ?? toSlug(b.title), seo_title: b.seoTitle ?? null, description: b.description ?? null, excerpt: b.excerpt ?? null,
  body_md: b.bodyMd, cover_url: b.coverUrl ?? null, cover_alt: b.coverAlt ?? null, author_name: b.authorName, category: toSlug(b.category),
  tags: b.tags, noindex: b.noindex, canonical_url: b.canonicalUrl ?? null, related_paths: b.relatedPaths, ai_assisted: b.aiAssisted,
});

export function mountSeo(r: Router) {
  r.get('/seo/health', async (_req, res) => res.json(await healthReport()));

  // ── settings ──
  r.get('/seo/settings', async (_req, res) => res.json({ settings: await getSettings(true), defaults: DEFAULT_SETTINGS }));
  r.put('/seo/settings', async (req, res) => {
    const b = z.object({
      indexThreshold: z.number().int().min(1).max(50), organizationSameAs: z.array(z.string().url().startsWith('https://')).max(10),
      gscVerification: z.string().trim().regex(/^[A-Za-z0-9_-]{10,100}$/).nullable(), bingVerification: z.string().trim().regex(/^[A-Za-z0-9]{10,64}$/).nullable(),
      ga4Id: z.string().trim().regex(/^G-[A-Z0-9]{4,15}$/).nullable(), extraDisallow: z.array(sitePath).max(30),
      homeTitle: z.string().trim().max(70).nullable(), homeDescription: z.string().trim().max(170).nullable(),
    }).partial().parse(req.body);
    const rows = Object.entries(b).map(([key, value]) => ({ key, value, updated_by: req.user.id, updated_at: new Date().toISOString() }));
    if (!rows.length) return res.json({ ok: true });
    const { error } = await db.from('seo_settings').upsert(rows, { onConflict: 'key' });
    ready(error);
    clearSeoCache();
    await audit(req, 'seo.settings', 'seo', null, b);
    res.json({ settings: await getSettings(true) });
  });

  // ── per-page overrides ──
  r.get('/seo/pages', async (_req, res) => {
    const { data, error } = await db.from('seo_pages').select('*').order('path');
    if (notReady(error)) return res.json({ pages: [], notReady: true });
    res.json({ pages: data ?? [] });
  });
  r.put('/seo/pages', async (req, res) => {
    const b = z.object({ path: sitePath, title: z.string().trim().min(10).max(120).nullable(), description: z.string().trim().min(50).max(320).nullable(),
      ogImage: z.string().trim().url().startsWith('https://').nullable(), noindex: z.boolean(), intro: z.string().trim().max(4000).nullable() }).parse(req.body);
    const { error } = await db.from('seo_pages').upsert({ path: b.path.replace(/\/+$/, '') || '/', title: b.title, description: b.description, og_image: b.ogImage,
      noindex: b.noindex, intro: b.intro, updated_by: req.user.id, updated_at: new Date().toISOString() }, { onConflict: 'path' });
    ready(error);
    await audit(req, 'seo.page', 'seo_page', null, b);
    res.json({ ok: true });
  });
  r.delete('/seo/pages', async (req, res) => {
    const path = sitePath.parse(req.query.path);
    const { error } = await db.from('seo_pages').delete().eq('path', path);
    ready(error);
    await audit(req, 'seo.page.delete', 'seo_page', null, { path });
    res.json({ ok: true });
  });

  // ── redirects ──
  r.get('/seo/redirects', async (_req, res) => {
    const { data, error } = await db.from('seo_redirects').select('*').order('created_at', { ascending: false });
    if (notReady(error)) return res.json({ redirects: [], notReady: true });
    res.json({ redirects: data ?? [] });
  });
  r.post('/seo/redirects', async (req, res) => {
    const b = z.object({ fromPath: sitePath, toPath: z.string().trim().max(300).regex(/^\/(?!\/)[A-Za-z0-9/_\-.?=&]*$/).nullable(), status: z.union([z.literal(301), z.literal(302), z.literal(410)]), note: z.string().trim().max(300).optional() }).parse(req.body);
    const from = b.fromPath.replace(/\/+$/, '') || '/';
    if (PROTECTED.test(from)) throw badRequest('That address cannot be redirected');
    if (b.status !== 410 && !b.toPath) throw badRequest('Give the new address');
    if (b.toPath && b.toPath.split('?')[0].replace(/\/+$/, '') === from) throw badRequest('An address cannot redirect to itself');
    const { data: chain } = await db.from('seo_redirects').select('from_path').eq('active', true).eq('from_path', (b.toPath ?? '').split('?')[0]).maybeSingle();
    if (chain) throw badRequest('The new address is itself redirected: point straight at the final address');
    const { data, error } = await db.from('seo_redirects').insert({ from_path: from, to_path: b.status === 410 ? null : b.toPath, status: b.status, note: b.note ?? null, created_by: req.user.id }).select().single();
    if (error?.code === '23505') throw badRequest('That address already has a redirect');
    ready(error);
    await audit(req, 'seo.redirect.create', 'seo_redirect', data.id, b);
    res.status(201).json({ redirect: data });
  });
  r.patch('/seo/redirects/:id', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { active } = z.object({ active: z.boolean() }).parse(req.body);
    const { data, error } = await db.from('seo_redirects').update({ active }).eq('id', id).select('id').maybeSingle();
    ready(error); if (!data) throw notFound('Redirect not found');
    await audit(req, active ? 'seo.redirect.enable' : 'seo.redirect.disable', 'seo_redirect', id);
    res.json({ ok: true });
  });
  r.delete('/seo/redirects/:id', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { error } = await db.from('seo_redirects').delete().eq('id', id);
    ready(error);
    await audit(req, 'seo.redirect.delete', 'seo_redirect', id);
    res.json({ ok: true });
  });

  // ── listings kept out of search ──
  r.patch('/seo/listings/:id', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { exclude } = z.object({ exclude: z.boolean() }).parse(req.body);
    const { data, error } = await db.from('properties').update({ seo_exclude: exclude }).eq('id', id).select('id').maybeSingle();
    ready(error); if (!data) throw notFound('Listing not found');
    clearSeoCache();
    await audit(req, exclude ? 'seo.listing.exclude' : 'seo.listing.include', 'property', id);
    res.json({ ok: true });
  });

  // ── guides (articles) ──
  r.get('/seo/articles', async (_req, res) => {
    const { data, error } = await db.from('articles').select('id, slug, title, category, status, publish_at, published_at, updated_at, ai_assisted, reviewed_by, noindex').order('updated_at', { ascending: false });
    if (notReady(error)) return res.json({ articles: [], notReady: true });
    res.json({ articles: data ?? [] });
  });
  r.get('/seo/articles/:id', async (req, res) => {
    const { data, error } = await db.from('articles').select('*').eq('id', uuid.parse(req.params.id)).maybeSingle();
    ready(error); if (!data) throw notFound('Article not found');
    res.json({ article: data });
  });
  r.post('/seo/articles', async (req, res) => {
    const b = articleBody.parse(req.body);
    const { data, error } = await db.from('articles').insert({ ...toRow(b), created_by: req.user.id, updated_by: req.user.id }).select('id, slug').single();
    if (error?.code === '23505') throw badRequest('Another guide already uses that address (slug)');
    ready(error);
    await audit(req, 'seo.article.create', 'article', data!.id, { title: b.title });
    res.status(201).json({ article: data! });
  });
  r.patch('/seo/articles/:id', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const b = articleBody.parse(req.body);
    const { data, error } = await db.from('articles').update({ ...toRow(b), updated_by: req.user.id, updated_at: new Date().toISOString() }).eq('id', id).select('id').maybeSingle();
    if (error?.code === '23505') throw badRequest('Another guide already uses that address (slug)');
    ready(error); if (!data) throw notFound('Article not found');
    await audit(req, 'seo.article.update', 'article', id, { title: b.title });
    res.json({ ok: true });
  });
  /** publish now, schedule, unpublish (back to draft) or archive. AI-assisted guides must be marked reviewed first. */
  r.post('/seo/articles/:id/status', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const b = z.object({ action: z.enum(['publish', 'schedule', 'unpublish', 'archive', 'reviewed']), at: z.string().datetime().optional() }).parse(req.body);
    const { data: a, error: e0 } = await db.from('articles').select('id, ai_assisted, reviewed_by, published_at, description, body_md').eq('id', id).maybeSingle();
    ready(e0); if (!a) throw notFound('Article not found');
    const now = new Date().toISOString();
    let patch: Record<string, unknown>;
    if (b.action === 'reviewed') patch = { reviewed_by: req.user.id };
    else if (b.action === 'publish' || b.action === 'schedule') {
      if (a.ai_assisted && !a.reviewed_by) throw badRequest('This guide was written with AI help: a person must read and mark it reviewed before it is published');
      if (String(a.body_md ?? '').trim().length < 600) throw badRequest('Too short to publish: guides need at least a few paragraphs of genuinely useful content');
      if (!a.description) throw badRequest('Add a meta description first');
      const at = b.action === 'schedule' ? b.at : now;
      if (!at || (b.action === 'schedule' && Date.parse(at) <= Date.now())) throw badRequest('Choose a time in the future');
      patch = { status: b.action === 'schedule' ? 'scheduled' : 'published', publish_at: at, published_at: a.published_at ?? at };
    } else patch = { status: b.action === 'archive' ? 'archived' : 'draft' };
    const { error } = await db.from('articles').update({ ...patch, updated_by: req.user.id, updated_at: now }).eq('id', id);
    ready(error);
    await audit(req, `seo.article.${b.action}`, 'article', id, b);
    res.json({ ok: true });
  });

  /**
   * Writing help: suggestions only. Nothing is saved or published from here; anything used must be checked by a person,
   * and guides drafted with it are flagged ai_assisted so they cannot be published until marked reviewed.
   */
  r.post('/seo/ai', async (req, res) => {
    const b = z.object({ task: z.enum(['topics', 'outline', 'meta', 'improve']), input: z.string().trim().min(3).max(20_000) }).parse(req.body);
    const rules = 'You help the content team of RentCreeb, a Nigerian property platform (rentals, sales, short-lets, co-tenancy, artisans, rent savings). '
      + 'Write in plain British/Nigerian English. Never invent statistics, prices, laws, quotes or facts; where a fact is needed write [CHECK: what to verify]. No keyword stuffing.';
    const ask: Record<typeof b.task, string> = {
      topics: 'Suggest 10 guide topics for this theme, each with a working title, the search intent (informational/commercial/transactional/local), who it helps, and why it is useful. JSON: {"items":[{"title","intent","audience","why"}]}',
      outline: 'Write an outline for a genuinely useful guide on this topic: H2/H3 headings with 1-2 lines on what each section must cover, and facts the writer must verify. JSON: {"title","sections":[{"heading","covers","verify"}]}',
      meta: 'Suggest 3 SEO titles (under 60 characters, end with "| RentCreeb") and 3 meta descriptions (140-155 characters) that accurately describe this page. JSON: {"titles":[],"descriptions":[]}',
      improve: 'Review this guide: list concrete improvements (accuracy risks to verify, missing sections, unclear wording, internal links to RentCreeb pages such as /for-rent, /short-let, /co-tenancy, /artisans, /rentkeepa). Do not rewrite it. JSON: {"issues":[{"where","problem","suggestion"}]}',
    };
    const out = await aiJson([{ role: 'system', content: rules }, { role: 'user', content: `${ask[b.task]}\n\n---\n${b.input}` }], { maxTokens: 1800, temperature: 0.4, timeoutMs: 60_000 });
    if (!out) throw badRequest('The writing assistant is not available right now', 'AI_UNAVAILABLE');
    await audit(req, 'seo.ai', 'seo', null, { task: b.task });
    res.json({ suggestion: out, note: 'Suggestions only: check every fact before using them.' });
  });

  // ── performance: real data only, each figure labelled with where it came from ──
  /** First-party website analytics, Organic search channel only (sessions that arrived from a search engine). */
  r.get('/seo/organic', async (req, res) => {
    const { days } = z.object({ days: z.coerce.number().int().min(1).max(365).default(28) }).parse(req.query);
    const to = new Date(); const from = new Date(Date.now() - days * 864e5);
    const f = { channel: 'Organic search' };
    const [overview, pages, audience, events] = await Promise.all([report('overview', from, to, f), report('pages', from, to, f), report('audience', from, to, f), report('events', from, to, f)]);
    res.json({ source: 'RentCreeb website analytics (first-party)', days, overview, pages, audience, events });
  });
  r.get('/seo/search-console', async (req, res) => {
    const { days } = z.object({ days: z.coerce.number().int().min(3).max(480).default(28) }).parse(req.query);
    const status = searchConsoleStatus();
    if (!status.connected) return res.json({ source: 'Google Search Console', connected: false, setup: status.setup });
    res.json({ source: 'Google Search Console', connected: true, days, ...(await searchConsoleReport(days)) });
  });
  /** Lab test from Google PageSpeed Insights for one public page of the website. */
  r.post('/seo/pagespeed', async (req, res) => {
    const { url, strategy } = z.object({ url: z.string().url(), strategy: z.enum(['mobile', 'desktop']).default('mobile') }).parse(req.body);
    if (new URL(url).origin !== env.WEB_BASE_URL) throw badRequest('Only pages of the RentCreeb website can be tested');
    const q = new URLSearchParams({ url, strategy }); for (const c of ['performance', 'seo', 'accessibility', 'best-practices']) q.append('category', c);
    if (env.PSI_API_KEY) q.set('key', env.PSI_API_KEY);
    const r0 = await fetch(`https://www.googleapis.com/pagespeedonline/v5/runPagespeed?${q}`, { signal: AbortSignal.timeout(90_000) }).catch(() => null);
    const j: any = r0 ? await r0.json().catch(() => null) : null;
    if (!r0?.ok || !j?.lighthouseResult) throw badRequest(j?.error?.status === 'RESOURCE_EXHAUSTED' ? 'PageSpeed daily quota used up: set PSI_API_KEY on the server' : 'PageSpeed Insights did not answer', 'PSI_FAILED');
    const a = j.lighthouseResult.audits; const c = j.lighthouseResult.categories;
    const field = j.loadingExperience?.metrics ?? null;
    res.json({
      source: 'Google PageSpeed Insights', url, strategy, fetchedAt: j.analysisUTCTimestamp,
      scores: Object.fromEntries(Object.entries(c).map(([k, v]: any) => [k, Math.round(v.score * 100)])),
      lab: { lcp: a['largest-contentful-paint']?.displayValue, cls: a['cumulative-layout-shift']?.displayValue, tbt: a['total-blocking-time']?.displayValue, fcp: a['first-contentful-paint']?.displayValue },
      field: field ? { lcpMs: field.LARGEST_CONTENTFUL_PAINT_MS?.percentile, inpMs: field.INTERACTION_TO_NEXT_PAINT?.percentile, cls: field.CUMULATIVE_LAYOUT_SHIFT_SCORE?.percentile != null ? field.CUMULATIVE_LAYOUT_SHIFT_SCORE.percentile / 100 : null } : null,
    });
  });
}
