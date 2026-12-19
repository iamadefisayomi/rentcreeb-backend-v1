import { db } from '../lib/supabase';
import { logger } from '../lib/logger';

/**
 * Search engine optimisation (migration 067): which listings may appear in search, the inventory behind location and
 * category pages, admin settings and the SEO health report. The website reads the public parts through /seo.
 *
 * A listing is indexable only when it is genuinely available to the public: approved, public, not paused for staleness,
 * not excluded by staff, and not owned by a demo account (@rentcreeb.test sample data must never be indexed).
 */

export const DEMO_EMAIL = /@rentcreeb\.test$/i;

/** Same rules as the website's lib/seoPaths.ts slug(): keep the two in step. */
export function slug(s: string | null | undefined) {
  return String(s ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
}

export type SeoSettings = {
  indexThreshold: number;          // live listings needed before a location/category page is indexed
  organizationSameAs: string[];    // official social profiles (https URLs)
  gscVerification: string | null;  // Google Search Console HTML-tag token
  bingVerification: string | null;
  ga4Id: string | null;            // G-XXXX: loaded only after analytics consent
  extraDisallow: string[];         // extra robots.txt Disallow paths
  homeTitle: string | null; homeDescription: string | null;
};
export const DEFAULT_SETTINGS: SeoSettings = {
  indexThreshold: 3, organizationSameAs: [], gscVerification: null, bingVerification: null, ga4Id: null, extraDisallow: [], homeTitle: null, homeDescription: null,
};
const missing = (e: any) => e && ['42P01', 'PGRST205', '42703', 'PGRST204'].includes(e.code);

let cache: { at: number; settings: SeoSettings } | null = null;
export async function getSettings(fresh = false): Promise<SeoSettings> {
  if (!fresh && cache && Date.now() - cache.at < 60_000) return cache.settings;
  const { data, error } = await db.from('seo_settings').select('key, value');
  const s: any = { ...DEFAULT_SETTINGS };
  if (!error) for (const r of data ?? []) if (r.key in DEFAULT_SETTINGS) s[r.key] = r.value;
  cache = { at: Date.now(), settings: s };
  return s;
}
export function clearSeoCache() { cache = null; demo = null; inv = null; }

let demo: { at: number; ids: Set<string> } | null = null;
/** Owners whose listings are sample data. Refreshed every 10 minutes. */
export async function demoOwnerIds() {
  if (demo && Date.now() - demo.at < 600_000) return demo.ids;
  const { data } = await db.from('profiles').select('id').ilike('email', '%@rentcreeb.test');
  demo = { at: Date.now(), ids: new Set((data ?? []).map((p: any) => p.id)) };
  return demo.ids;
}

/** Whether one listing (a row from properties) may be indexed, and if not, why. */
export async function listingIndexability(p: any): Promise<{ indexable: boolean; reason: string | null }> {
  if (p.status !== 'approved') return { indexable: false, reason: p.status === 'rented' ? 'no_longer_available' : 'not_live' };
  if ((p.listing_visibility ?? 'public') !== 'public') return { indexable: false, reason: 'not_public' };
  if (p.availability_paused_at) return { indexable: false, reason: 'availability_unconfirmed' };
  if (p.seo_exclude) return { indexable: false, reason: 'excluded_by_staff' };
  if ((await demoOwnerIds()).has(p.owner_id)) return { indexable: false, reason: 'sample_listing' };
  return { indexable: true, reason: null };
}

export type InvListing = {
  id: string; title: string; listedIn: string; type: string; state: string | null; area: string | null; city: string | null; lga: string | null;
  beds: number | null; priceKobo: number; period: string | null; updatedAt: string; images: string[];
};
let inv: { at: number; rows: InvListing[] } | null = null;

/** Every indexable listing, with what location/category pages and sitemaps need. Cached for 10 minutes. */
export async function indexableListings(): Promise<InvListing[]> {
  if (inv && Date.now() - inv.at < 600_000) return inv.rows;
  const cols = 'id, title, owner_id, listed_in, property_type, state, area, bedrooms, price_kobo, price_period, updated_at, created_at, web_details, availability_paused_at, seo_exclude, property_media(url, media_type, position)';
  let { data, error }: { data: any[] | null; error: any } = await db.from('properties').select(cols).eq('status', 'approved').eq('listing_visibility', 'public').limit(10000);
  if (missing(error)) ({ data, error } = await db.from('properties').select(cols.replace(', seo_exclude', '')).eq('status', 'approved').eq('listing_visibility', 'public').limit(10000));
  if (error) { logger.warn({ err: error.message }, 'seo inventory failed'); return inv?.rows ?? []; }
  const demoIds = await demoOwnerIds();
  const rows = ((data ?? []) as any[])
    .filter((p) => !p.availability_paused_at && !p.seo_exclude && !demoIds.has(p.owner_id))
    .map((p) => ({
      id: p.id, title: p.title, listedIn: p.listed_in ?? (p.price_period === 'outright' ? 'for-sale' : 'for-rent'), type: p.property_type,
      state: p.state ?? null, area: p.area ?? null, city: p.web_details?.city ?? p.area ?? null, lga: p.web_details?.lga ?? null, beds: p.bedrooms ?? null,
      priceKobo: Number(p.price_kobo) || 0, period: p.price_period ?? null, updatedAt: p.updated_at ?? p.created_at,
      images: ((p.property_media ?? []) as any[]).filter((m) => (m.media_type ?? 'image') === 'image').sort((a, b) => a.position - b.position).slice(0, 5).map((m) => m.url),
    }));
  inv = { at: Date.now(), rows };
  return rows;
}

/** Facets for location and category pages: counts and real price figures per combination of filters. */
export type Facet = { listedIn: string; type: string | null; beds: number | null; state: string | null; area: string | null; count: number; minKobo: number; medianKobo: number; maxKobo: number; lastmod: string };
export function facets(rows: InvListing[]): Facet[] {
  const groups = new Map<string, { key: Omit<Facet, 'count' | 'minKobo' | 'medianKobo' | 'maxKobo' | 'lastmod'>; count: number; prices: number[]; lastmod: string }>();
  for (const r of rows) {
    const beds = r.beds && r.beds > 0 && r.beds <= 6 ? r.beds : null;
    const combos: [string | null, number | null][] = [[null, null], [r.type, null], ...(beds ? [[r.type, beds] as [string, number]] : [])];
    const places: [string | null, string | null][] = [[null, null], [r.state, null], ...(r.state && r.area ? [[r.state, r.area] as [string, string]] : [])];
    for (const [type, b] of combos) for (const [state, area] of places) {
      const key = { listedIn: r.listedIn, type, beds: b, state, area };
      const id = JSON.stringify(key);
      const g = groups.get(id) ?? { key, count: 0, prices: [], lastmod: r.updatedAt };
      g.count++;
      if (r.priceKobo > 0) g.prices.push(r.priceKobo);
      if (r.updatedAt > g.lastmod) g.lastmod = r.updatedAt;
      groups.set(id, g);
    }
  }
  return [...groups.values()].map(({ key, count, prices, lastmod }) => {
    const p = prices.sort((x, y) => x - y);
    return { ...key, count, minKobo: p[0] ?? 0, medianKobo: p[Math.floor(p.length / 2)] ?? 0, maxKobo: p[p.length - 1] ?? 0, lastmod };
  });
}

/** Published guides visible to the public now (scheduled ones appear once their time has come). */
export async function liveArticles(opts: { slug?: string; limit?: number } = {}) {
  let q = db.from('articles').select('id, slug, title, seo_title, description, excerpt, body_md, cover_url, cover_alt, author_name, category, tags, publish_at, published_at, updated_at, noindex, canonical_url, related_paths')
    .in('status', ['published', 'scheduled']).lte('publish_at', new Date().toISOString()).order('publish_at', { ascending: false });
  if (opts.slug) q = q.eq('slug', opts.slug);
  const { data, error } = await q.limit(opts.limit ?? 200);
  if (error) return [];
  return data ?? [];
}

/** Health checks for Admin → SEO. Only facts from the database: nothing estimated. */
export async function healthReport() {
  const settings = await getSettings(true);
  const { data: all } = await db.from('properties').select('id, title, description, status, listing_visibility, owner_id, area, state, property_media(url, media_type)').in('status', ['approved', 'rented']).limit(10000);
  const demoIds = await demoOwnerIds();
  const live = (all ?? []).filter((p: any) => p.status === 'approved' && p.listing_visibility === 'public');
  const real = live.filter((p: any) => !demoIds.has(p.owner_id));
  const titles = new Map<string, string[]>();
  for (const p of real as any[]) { const k = String(p.title ?? '').trim().toLowerCase(); titles.set(k, [...(titles.get(k) ?? []), p.id]); }
  const issues: { severity: 'critical' | 'warning' | 'info'; check: string; detail: string; ids?: string[] }[] = [];
  const push = (severity: 'critical' | 'warning' | 'info', check: string, detail: string, ids?: string[]) => issues.push({ severity, check, detail, ids: ids?.slice(0, 50) });
  const sample = live.filter((p: any) => demoIds.has(p.owner_id));
  if (sample.length) push('warning', 'sample_listings_live', `${sample.length} public listings belong to demo (@rentcreeb.test) accounts. They are kept out of search and sitemaps, but visitors can still see them on the site.`, sample.map((p: any) => p.id));
  const thin = real.filter((p: any) => String(p.description ?? '').trim().length < 120);
  if (thin.length) push('warning', 'thin_description', `${thin.length} indexable listings have a description under 120 characters.`, thin.map((p: any) => p.id));
  const fewPhotos = real.filter((p: any) => (p.property_media ?? []).filter((m: any) => (m.media_type ?? 'image') === 'image').length < 3);
  if (fewPhotos.length) push('warning', 'few_photos', `${fewPhotos.length} indexable listings have fewer than 3 photos.`, fewPhotos.map((p: any) => p.id));
  const noPlace = real.filter((p: any) => !p.area || !p.state);
  if (noPlace.length) push('critical', 'missing_location', `${noPlace.length} indexable listings have no area or state, so they can't appear on location pages.`, noPlace.map((p: any) => p.id));
  const dupes = [...titles.values()].filter((ids) => ids.length > 1);
  if (dupes.length) push('warning', 'duplicate_titles', `${dupes.length} titles are used by more than one indexable listing (page titles add the area, but distinct titles rank better).`, dupes.flat());

  const rows = await indexableListings();
  const pages = facets(rows).filter((f) => f.state || f.type);
  const indexed = pages.filter((f) => f.count >= settings.indexThreshold);
  push('info', 'landing_pages', `${indexed.length} of ${pages.length} possible location/category pages have at least ${settings.indexThreshold} live listings and are indexed; the rest show but are marked noindex.`);

  const { data: arts, error: artErr } = await db.from('articles').select('id, slug, title, description, cover_url, cover_alt, status, updated_at, ai_assisted, reviewed_by');
  if (!artErr) {
    const pub = (arts ?? []).filter((a: any) => a.status === 'published');
    const noDesc = pub.filter((a: any) => !a.description); if (noDesc.length) push('warning', 'article_no_description', `${noDesc.length} published guides have no meta description.`, noDesc.map((a: any) => a.id));
    const noAlt = pub.filter((a: any) => a.cover_url && !a.cover_alt); if (noAlt.length) push('warning', 'article_missing_alt', `${noAlt.length} guide cover images have no alt text.`, noAlt.map((a: any) => a.id));
    const stale = pub.filter((a: any) => Date.now() - Date.parse(a.updated_at) > 365 * 864e5); if (stale.length) push('info', 'article_stale', `${stale.length} guides were last updated over a year ago: check they are still accurate.`, stale.map((a: any) => a.id));
    const unreviewed = (arts ?? []).filter((a: any) => a.ai_assisted && !a.reviewed_by && a.status !== 'archived'); if (unreviewed.length) push('warning', 'ai_unreviewed', `${unreviewed.length} AI-assisted guides have not been marked as reviewed by a person.`, unreviewed.map((a: any) => a.id));
  } else push('critical', 'migration', 'Run migration 067 to enable guides, page overrides and redirects.');

  const { data: pagesRows } = await db.from('seo_pages').select('path, title, description');
  const seen = new Map<string, string[]>();
  for (const p of pagesRows ?? []) if (p.title) seen.set(p.title.toLowerCase(), [...(seen.get(p.title.toLowerCase()) ?? []), p.path]);
  const dupOverride = [...seen.values()].filter((x) => x.length > 1);
  if (dupOverride.length) push('warning', 'duplicate_override_titles', `${dupOverride.length} page titles set in Admin are used on more than one address.`, dupOverride.flat());

  const { data: reds } = await db.from('seo_redirects').select('from_path, to_path, active').eq('active', true);
  const from = new Set((reds ?? []).map((r: any) => r.from_path));
  const chains = (reds ?? []).filter((r: any) => r.to_path && from.has(r.to_path.split('?')[0]));
  if (chains.length) push('critical', 'redirect_chain', `${chains.length} redirects lead to another redirect (chain or loop). Point them at the final address.`, chains.map((r: any) => r.from_path));

  // Broken links people actually hit: the website records a not_found event on every 404 (first-party analytics).
  const since = new Date(Date.now() - 30 * 864e5).toISOString();
  const { data: nf } = await db.from('web_events').select('path, referrer_host').eq('type', 'event').eq('name', 'not_found').gte('ts', since).limit(5000);
  const nfCount = new Map<string, number>();
  for (const e of nf ?? []) nfCount.set(e.path, (nfCount.get(e.path) ?? 0) + 1);
  const notFound = [...nfCount].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([path, hits]) => ({ path, hits }));
  if (notFound.length) push('warning', 'not_found_hits', `${notFound.length} addresses returned "page not found" to visitors in the last 30 days. Add a redirect where a genuine replacement exists.`);

  return {
    generatedAt: new Date().toISOString(), settings,
    counts: { liveListings: live.length, indexableListings: rows.length, sampleListings: sample.length, landingPages: pages.length, indexedLandingPages: indexed.length },
    issues, notFound,
  };
}
