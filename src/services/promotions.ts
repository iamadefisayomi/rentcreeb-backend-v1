import { db, unwrap } from '../lib/supabase';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { logger } from '../lib/logger';
import { notify } from './notify';
import { entitlements } from './plans';

/**
 * Paid promotions (migration 047, master plan §7/§8/§6/§12). Sold separately from plans: listing boosts, featured and
 * premium listings, homepage spotlight, area top placement, developer project campaigns and featured artisan profiles.
 * Shortlets are listings, so hosts promote them with the listing products.
 *
 * Placement rules (search, homepage, quotes) live here so every surface agrees, and every promoted item carries
 * `sponsored: true` so clients always label it "Sponsored".
 */
export type Target = 'listing' | 'project' | 'artisan';
export type Kind = 'boost' | 'featured' | 'premium' | 'spotlight' | 'area_top' | 'campaign' | 'credits';
export type Product = {
  id: string; code: string; target: Target; kind: Kind; name: string; description: string | null; price_kobo: number; duration_days: number;
  credits: number; on_homepage: boolean; contact_sales: boolean; rank: number; active: boolean; sort_order: number;
};
export type Live = { kind: Kind; rank: number; endsAt: string; area: string | null; onHomepage: boolean };
const DAY = 86_400_000;

export async function products(target?: Target) {
  let q = db.from('promotion_products').select('*').eq('active', true).order('sort_order');
  if (target) q = q.eq('target', target);
  const { data } = await q;
  return (data ?? []) as Product[];
}

/** Active promotions for some targets: the best one per target (highest rank). */
export async function liveFor(target: Target, ids: string[]): Promise<Map<string, Live>> {
  const out = new Map<string, Live>();
  if (!ids.length) return out;
  const { data, error } = await db.from('promotions').select('target_id, area, ends_at, promotion_products(kind, rank, on_homepage)')
    .eq('target', target).eq('status', 'active').gt('ends_at', new Date().toISOString()).in('target_id', ids);
  if (error) return out; // before migration 047: nothing is promoted
  for (const p of (data ?? []) as any[]) {
    const pr = p.promotion_products; if (!pr) continue;
    const cur = out.get(p.target_id);
    if (!cur || pr.rank > cur.rank) out.set(p.target_id, { kind: pr.kind, rank: pr.rank, endsAt: p.ends_at, area: p.area, onHomepage: !!pr.on_homepage });
  }
  return out;
}

/**
 * Target ids that may take sponsored slots, best first. Listings: premium, area top (only when the search is about that
 * area), featured, boosts. Spotlight-only promotions are for the homepage and not search.
 */
export async function sponsoredIds(target: Target, opts: { area?: string | null; homepage?: boolean } = {}): Promise<string[]> {
  const { data, error } = await db.from('promotions').select('target_id, area, created_at, promotion_products(kind, rank, on_homepage)')
    .eq('target', target).eq('status', 'active').gt('ends_at', new Date().toISOString()).limit(500);
  if (error) return [];
  const area = opts.area?.trim().toLowerCase();
  const rows = ((data ?? []) as any[]).filter((p) => {
    const k = p.promotion_products?.kind as Kind | undefined;
    if (!k) return false;
    if (opts.homepage) return k === 'spotlight' || !!p.promotion_products?.on_homepage;
    if (k === 'spotlight' || k === 'credits') return false;
    if (k === 'area_top') return !!area && !!p.area && (area.includes(p.area.toLowerCase()) || p.area.toLowerCase().includes(area));
    return true;
  });
  // Best rank first; equal ranks rotate by day so the same few don't always win.
  const seed = Math.floor(Date.now() / DAY);
  rows.sort((a, b) => (b.promotion_products.rank - a.promotion_products.rank) || ((hash(a.target_id) + seed) % 97) - ((hash(b.target_id) + seed) % 97));
  return [...new Set(rows.map((r) => r.target_id as string))];
}
const hash = (s: string) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); };

// ───────── Boost credits ─────────
export async function creditBalance(userId: string) {
  const { data } = await db.from('promo_credit_ledger').select('delta').eq('user_id', userId);
  return (data ?? []).reduce((s, x: any) => s + Number(x.delta), 0);
}
const monthStart = () => { const d = new Date(Date.now() + 3600e3); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - 3600e3).toISOString(); };
/** Boosts included in the user's plan this month (Agent Pro 3, Business 10) that are still unused. */
export async function planCreditsLeft(user: { id: string; role: string }) {
  const ent = await entitlements(user);
  if (!ent.promoCredits) return 0;
  const { count } = await db.from('promotions').select('id', { count: 'exact', head: true }).eq('user_id', user.id).eq('paid_with', 'plan_credit').gte('created_at', monthStart());
  return Math.max(0, ent.promoCredits - (count ?? 0));
}

// ───────── Buying ─────────
/** The thing being promoted must belong to the buyer and be live. Returns a label for messages. */
async function assertTarget(user: { id: string; role: string }, target: Target, targetId: string): Promise<string> {
  if (target === 'listing') {
    const { data: p } = await db.from('properties').select('owner_id, status, title').eq('id', targetId).maybeSingle();
    if (!p || p.owner_id !== user.id) throw notFound('Listing not found');
    if (p.status !== 'approved') throw badRequest('Only live listings can be promoted', 'NOT_LIVE');
    return p.title;
  }
  if (target === 'project') {
    const { data: p } = await db.from('dev_projects').select('developer_id, published, name').eq('id', targetId).maybeSingle();
    if (!p || p.developer_id !== user.id) throw notFound('Project not found');
    if (!p.published) throw badRequest('Publish the project before promoting it', 'NOT_LIVE');
    return p.name;
  }
  if (targetId !== user.id || user.role !== 'artisan') throw forbidden('Only artisans can feature their own profile');
  const { data: a } = await db.from('artisan_profiles').select('review_status').eq('user_id', user.id).maybeSingle();
  if (!a || a.review_status !== 'approved') throw badRequest('Your artisan profile must be approved first', 'NOT_APPROVED');
  return 'your profile';
}

/** When a new promotion of the same kind on the same target starts: after the current one ends (time is added). */
async function startFor(productKind: Kind, target: Target, targetId: string) {
  const { data } = await db.from('promotions').select('ends_at, promotion_products!inner(kind)').eq('target', target).eq('target_id', targetId)
    .eq('status', 'active').eq('promotion_products.kind', productKind).gt('ends_at', new Date().toISOString()).order('ends_at', { ascending: false }).limit(1).maybeSingle();
  return data?.ends_at ? new Date(data.ends_at) : new Date();
}

async function activate(promotionId: string) {
  const { data: p } = await db.from('promotions').select('*, promotion_products(*)').eq('id', promotionId).maybeSingle();
  if (!p || p.status !== 'pending') return null;
  const pr = p.promotion_products as Product;
  if (pr.kind === 'credits') {
    await db.from('promo_credit_ledger').insert({ user_id: p.user_id, delta: pr.credits, reason: `Bought ${pr.name}`, ref: `promo:${p.id}` });
    await db.from('promotions').update({ status: 'expired', starts_at: new Date().toISOString(), ends_at: new Date().toISOString() }).eq('id', p.id).eq('status', 'pending');
    void notify(p.user_id, 'payment_success', 'Boosts added', `${pr.credits} boosts were added to your account. Use them on any live listing.`, { promotionId: p.id });
    return p;
  }
  const start = await startFor(pr.kind, p.target, p.target_id);
  const ends = new Date(start.getTime() + pr.duration_days * DAY);
  const { data: done } = await db.from('promotions').update({ status: 'active', starts_at: start.toISOString(), ends_at: ends.toISOString() })
    .eq('id', p.id).eq('status', 'pending').select('id').maybeSingle();
  if (!done) return null;
  void notify(p.user_id, 'payment_success', `${pr.name} is live`, `Your promotion runs until ${ends.toLocaleDateString('en-NG', { day: 'numeric', month: 'long' })}. It is shown with a "Sponsored" label.`, { promotionId: p.id });
  return p;
}

/**
 * Buy a promotion. Boosts can use a credit (plan allowance first, then bought credits) and start straight away;
 * everything else is paid with Paystack and starts when the payment is confirmed (paymentProcessor → onPromotionPaid).
 */
export async function buy(user: { id: string; role: string }, b: { productId: string; targetId?: string; area?: string; useCredit?: boolean }) {
  const { data: pr } = await db.from('promotion_products').select('*').eq('id', b.productId).eq('active', true).maybeSingle();
  if (!pr) throw notFound('Promotion not found');
  const product = pr as Product;
  if (product.contact_sales) throw badRequest('This campaign is arranged with our team. Contact RentCreeb to set it up.', 'CONTACT_SALES');
  const isPack = product.kind === 'credits';
  const targetId = isPack ? user.id : b.targetId;
  if (!targetId) throw badRequest('Choose what to promote', 'NO_TARGET');
  if (!isPack) await assertTarget(user, product.target, targetId);
  else if (!['agent', 'landlord', 'estate_manager'].includes(user.role)) throw forbidden('Boosts are for listings');
  if (product.kind === 'area_top' && !b.area?.trim()) throw badRequest('Choose the area to top', 'NO_AREA');

  let paidWith: 'card' | 'credit' | 'plan_credit' = 'card';
  if (b.useCredit && product.kind === 'boost') {
    if ((await planCreditsLeft(user)) > 0) paidWith = 'plan_credit';
    else if ((await creditBalance(user.id)) > 0) paidWith = 'credit';
    else throw badRequest('You have no boosts left. Buy a boost pack or pay for this boost.', 'NO_CREDITS');
  }
  const promo = unwrap(await db.from('promotions').insert({
    user_id: user.id, product_id: product.id, target: isPack ? 'listing' : product.target, target_id: targetId, area: b.area?.trim() || null,
    paid_with: paidWith, price_kobo: paidWith === 'card' ? product.price_kobo : 0,
  }).select().single());
  if (paidWith !== 'card') {
    if (paidWith === 'credit') {
      const { error } = await db.from('promo_credit_ledger').insert({ user_id: user.id, delta: -1, reason: 'Used a boost', ref: `use:${promo.id}` });
      if (error) { await db.from('promotions').update({ status: 'cancelled' }).eq('id', promo.id); throw conflict('Could not use your boost. Please try again.'); }
    }
    await activate(promo.id);
    return { promotion: { ...promo, status: 'active' }, product, payment: null as null };
  }
  return { promotion: promo, product, payment: 'pay' as const };
}

/** Paystack confirmed a promotion payment. */
export async function onPromotionPaid(p: { id: string; promotion_id?: string | null }) {
  if (!p.promotion_id) { logger.error({ payment: p.id }, 'PROMOTION PAYMENT WITHOUT PROMOTION'); return; }
  await db.from('promotions').update({ payment_id: p.id }).eq('id', p.promotion_id).is('payment_id', null);
  await activate(p.promotion_id);
}

/** Cron: end promotions whose time is up. */
export async function runPromotionExpiry() {
  try {
    const now = new Date().toISOString();
    await db.from('promotions').update({ status: 'expired' }).eq('status', 'active').lt('ends_at', now);
    // Unpaid checkouts older than a day are dropped.
    await db.from('promotions').update({ status: 'cancelled' }).eq('status', 'pending').lt('created_at', new Date(Date.now() - DAY).toISOString());
  } catch (err) { logger.error({ err }, 'promotion expiry failed'); }
}
