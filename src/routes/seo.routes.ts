import { Router } from 'express';
import { z } from 'zod';
import { db } from '../lib/supabase';
import { notFound } from '../lib/errors';
import { facets, getSettings, indexableListings, liveArticles } from '../services/seo';

/**
 * Public data the website needs for search: settings, redirects, page overrides, the inventory behind location and
 * category pages, and published guides. Read-only and cacheable; nothing here is private.
 */
const r = Router();
const cache = (res: any, seconds: number) => res.set('Cache-Control', `public, max-age=${seconds}, stale-while-revalidate=${seconds * 5}`);

r.get('/config', async (_req, res) => {
  const s = await getSettings();
  const [{ data: redirects }, { data: pages }] = await Promise.all([
    db.from('seo_redirects').select('from_path, to_path, status').eq('active', true).limit(2000),
    db.from('seo_pages').select('path, title, description, og_image, noindex, intro').limit(2000),
  ]);
  cache(res, 60);
  res.json({
    settings: { indexThreshold: s.indexThreshold, organizationSameAs: s.organizationSameAs, gscVerification: s.gscVerification, bingVerification: s.bingVerification,
      ga4Id: s.ga4Id, extraDisallow: s.extraDisallow, homeTitle: s.homeTitle, homeDescription: s.homeDescription },
    redirects: redirects ?? [], pages: pages ?? [],
  });
});

/** Indexable listings (for the sitemap) and facet counts (for location/category pages). */
r.get('/inventory', async (_req, res) => {
  const rows = await indexableListings();
  cache(res, 300);
  res.json({
    listings: rows.map((x) => ({ id: x.id, title: x.title, city: x.city, listedIn: x.listedIn, type: x.type, state: x.state, area: x.area, beds: x.beds, updatedAt: x.updatedAt, images: x.images })),
    facets: facets(rows),
  });
});

r.get('/articles', async (_req, res) => {
  const rows = await liveArticles();
  cache(res, 120);
  res.json({ articles: rows.map(({ body_md: _b, ...a }: any) => a) });
});
r.get('/articles/:slug', async (req, res) => {
  const slug = z.string().regex(/^[a-z0-9-]{1,100}$/).parse(req.params.slug);
  const [a] = await liveArticles({ slug, limit: 1 });
  if (!a) throw notFound('Article not found');
  cache(res, 120);
  res.json({ article: a });
});

export default r;
