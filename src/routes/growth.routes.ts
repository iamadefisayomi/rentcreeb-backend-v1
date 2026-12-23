import { env } from '../config/env';
import { Router } from 'express';
import { z } from 'zod';
import { db } from '../lib/supabase';
import { uuid } from '../lib/common';
import { notFound } from '../lib/errors';
import { authenticate } from '../middleware/auth';
import { escapeHtml, sendEmail } from '../lib/email';
import { MONTHLY_CAP, REWARD_CREDITS, claim, codeFor } from '../services/referrals';

/** Referrals (§19) and partner services (§18), migration 050. */
export const referralsRouter = Router();
referralsRouter.use(authenticate);

/** My code, how many joined / rewarded, and the rules. */
referralsRouter.get('/mine', async (req, res) => {
  const code = await codeFor(req.user.id);
  const [{ data: rows }, { data: mine }] = await Promise.all([
    db.from('referrals').select('status, reward_credits, created_at, qualified_at, referee:profiles!referrals_referee_id_fkey(first_name)').eq('referrer_id', req.user.id).order('created_at', { ascending: false }).limit(100),
    db.from('referrals').select('id').eq('referee_id', req.user.id).maybeSingle(),
  ]);
  const list = rows ?? [];
  res.json({
    code, shareText: `Join me on RentCreeb, the verified property app. Sign up with my link (code ${code}): ${env.WEB_BASE_URL}/signup?ref=${code}`,
    joined: list.length, rewarded: list.filter((r: any) => r.status === 'rewarded').length, creditsEarned: list.reduce((s: number, r: any) => s + Number(r.reward_credits ?? 0), 0),
    referrals: list.map((r: any) => ({ name: r.referee?.first_name ?? 'Someone', status: r.status, joinedAt: r.created_at, qualifiedAt: r.qualified_at })),
    canClaim: !mine && Date.now() - Date.parse(req.user.created_at as any) < 14 * 864e5,
    rules: `You earn ${REWARD_CREDITS} boost credits when someone you refer verifies their identity and makes their first payment on RentCreeb (up to ${MONTHLY_CAP} a month). Credits can't be withdrawn as cash.`,
  });
});

referralsRouter.post('/claim', async (req, res) => {
  const { code } = z.object({ code: z.string().trim().min(4).max(20) }).parse(req.body);
  const r = await claim(req.user as any, code);
  res.status(201).json({ message: `Code added. Thanks for joining through ${r.referrerName}!` });
});

export const partnersRouter = Router();
const CATS = ['moving', 'cleaning', 'internet', 'insurance', 'legal', 'valuation', 'furniture', 'security', 'mortgage', 'materials', 'finance', 'training', 'health', 'other'] as const;

/** Partner directory (filter by category / city). */
partnersRouter.get('/', async (req, res) => {
  const f = z.object({ category: z.enum(CATS).optional(), city: z.string().trim().max(60).optional(), audience: z.enum(['everyone', 'artisans']).default('everyone') }).parse(req.query);
  let q = db.from('partners').select('*').eq('active', true).order('sort_order').order('name').limit(200);
  if (f.category) q = q.eq('category', f.category);
  const { data, error } = await q;
  // Artisan partners (suppliers, finance, training: migration 051) show only in the artisans' directory.
  const list = error ? [] : (data ?? []).filter((p: any) => f.audience === 'artisans' || (p.audience ?? 'everyone') === 'everyone').map((p: any) => ({ id: p.id, category: p.category, name: p.name, description: p.description, offer: p.offer, logo_url: p.logo_url, website: p.website, cities: p.cities, audience: p.audience ?? 'everyone' })).filter((p: any) => !f.city || !p.cities?.length || p.cities.some((c: string) => c.toLowerCase().includes(f.city!.toLowerCase())));
  res.json({ partners: list, categories: CATS });
});

/** "Request a quote / contact me": tracked enquiry, forwarded to the partner by email if they have one. */
partnersRouter.post('/:id/enquire', authenticate, async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { note } = z.object({ note: z.string().trim().max(1000).optional() }).parse(req.body ?? {});
  const { data: p } = await db.from('partners').select('id, name, email, active').eq('id', id).maybeSingle();
  if (!p || !p.active) throw notFound('Partner not found');
  await db.from('partner_leads').insert({ partner_id: id, user_id: req.user.id, note: note ?? null, status: p.email ? 'sent' : 'new' });
  if (p.email) {
    const who = [req.user.first_name, req.user.last_name].filter(Boolean).join(' ') || 'A RentCreeb user';
    void sendEmail(p.email, `New enquiry from RentCreeb: ${who}`, `<p>${escapeHtml(who)} asked about your services on RentCreeb.</p>${note ? `<p><b>Their message:</b> ${escapeHtml(note)}</p>` : ''}<p>Phone: ${req.user.phone ?? '—'}<br>Email: ${req.user.email ?? '—'}</p>`, { key: 'email.enquiry' }).catch(() => {});
  }
  res.status(201).json({ message: `${p.name} will contact you. Your phone number and email were shared with them.` });
});
