import { Router } from 'express';
import { z } from 'zod';
import { db } from '../lib/supabase';
import { uuid } from '../lib/common';
import { authenticate, requireVerified } from '../middleware/auth';
import { moneyLimit } from '../middleware/moneyLimit';
import { isWebUrl } from '../lib/webAuth';
import { createPayment } from '../services/payments';
import { buy, creditBalance, planCreditsLeft, products, sponsoredIds, type Target } from '../services/promotions';

/**
 * Paid promotions (migration 047). Products by target, buying (card or boost credit), my promotions and credits,
 * and the homepage spotlight. Placement in search lives in the search routes (properties, shortlets, developments).
 */
const r = Router();
const TARGET = z.enum(['listing', 'project', 'artisan']);
const CARD = 'id, title, area, city, state, slug, price_kobo, price_period, listed_in, bedrooms, bathrooms, property_type, size_sqm, parking, is_verified, property_media(url, media_type, position)';

r.get('/products', async (req, res) => {
  const { target } = z.object({ target: TARGET.optional() }).parse(req.query);
  res.json({ products: await products(target as Target | undefined) });
});

/** Homepage: spotlight listings and homepage project campaigns (all labelled Sponsored). */
r.get('/spotlight', async (_req, res) => {
  const [lids, pids] = await Promise.all([sponsoredIds('listing', { homepage: true }), sponsoredIds('project', { homepage: true })]);
  const [{ data: listings }, { data: projects }] = await Promise.all([
    lids.length ? db.from('properties').select(CARD).in('id', lids.slice(0, 12)).eq('status', 'approved') : Promise.resolve({ data: [] as any[] }),
    pids.length ? db.from('dev_projects').select('id, name, city, area, images, status, units:dev_unit_types(price_kobo)').in('id', pids.slice(0, 6)).eq('published', true) : Promise.resolve({ data: [] as any[] }),
  ]);
  const order = (ids: string[]) => (a: any, b: any) => ids.indexOf(a.id) - ids.indexOf(b.id);
  res.json({
    listings: (listings ?? []).sort(order(lids)).map((p: any) => ({ ...p, sponsored: true, promotion: 'spotlight' })),
    projects: (projects ?? []).sort(order(pids)).map((p: any) => ({ id: p.id, name: p.name, city: p.city, area: p.area, cover: p.images?.[0] ?? null, status: p.status,
      fromKobo: Math.min(...(p.units ?? []).map((u: any) => Number(u.price_kobo)).filter((n: number) => n > 0), Infinity), sponsored: true })).map((p: any) => ({ ...p, fromKobo: Number.isFinite(p.fromKobo) ? p.fromKobo : null })),
  });
});

/** My promotions, boost credits and the boosts my plan includes this month. */
r.get('/mine', authenticate, async (req, res) => {
  const [{ data }, credits, planLeft] = await Promise.all([
    db.from('promotions').select('id, target, target_id, area, status, paid_with, starts_at, ends_at, price_kobo, created_at, promotion_products(code, kind, name, duration_days)')
      .eq('user_id', req.user.id).in('status', ['active', 'expired', 'pending']).order('created_at', { ascending: false }).limit(100),
    creditBalance(req.user.id), planCreditsLeft(req.user).catch(() => 0),
  ]);
  const rows = (data ?? []) as any[];
  // Titles of what was promoted.
  const ids = (t: string) => rows.filter((x) => x.target === t).map((x) => x.target_id);
  const [{ data: props }, { data: projs }] = await Promise.all([
    ids('listing').length ? db.from('properties').select('id, title').in('id', ids('listing')) : Promise.resolve({ data: [] as any[] }),
    ids('project').length ? db.from('dev_projects').select('id, name').in('id', ids('project')) : Promise.resolve({ data: [] as any[] }),
  ]);
  const title = new Map<string, string>([...(props ?? []).map((p: any) => [p.id, p.title] as [string, string]), ...(projs ?? []).map((p: any) => [p.id, p.name] as [string, string])]);
  res.json({
    promotions: rows.filter((x) => x.promotion_products?.kind !== 'credits').map((x) => ({ ...x, targetTitle: x.target === 'artisan' ? 'Your profile' : title.get(x.target_id) ?? null })),
    credits, planCreditsLeft: planLeft,
  });
});

/** Buy: boosts can use a credit and start now; everything else is paid with Paystack and starts on confirmation. */
r.post('/', authenticate, requireVerified, moneyLimit, async (req, res) => {
  const b = z.object({
    productId: uuid, targetId: uuid.optional(), area: z.string().trim().max(80).optional(), useCredit: z.boolean().default(false),
    callbackUrl: z.string().max(500).refine(isWebUrl, 'Unsupported callback URL').optional(),
  }).parse(req.body);
  const r1 = await buy(req.user, b);
  if (!r1.payment) return res.status(201).json({ promotion: r1.promotion, payment: null });
  const payment = await createPayment(req.user, 'promotion', Number(r1.product.price_kobo), { promotion_id: r1.promotion.id }, { callbackUrl: b.callbackUrl });
  res.status(201).json({ promotion: r1.promotion, payment });
});

export default r;
