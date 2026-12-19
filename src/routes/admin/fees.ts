import { Router, type Router as R } from 'express';
import { z } from 'zod';
import { db } from '../../lib/supabase';
import { badRequest } from '../../lib/errors';
import { setSetting } from '../../services/settings';
import { FEE_DEFS, forgetFees, getFees, isFeeKey, renderDefaults, savedFees, type Fees } from '../../services/fees';
import { getPricing } from '../../services/verificationPricing';
import { audit } from './shared';

/**
 * Fees & commissions (dashboard → Money → Fees & commissions). Full admins only (not on the manager allow-list).
 *   GET /fees   every RentCreeb income source: editable fees, plus host plan commissions, plan and ad prices and the
 *               ID check fee, which are edited on their own pages
 *   PUT /fees   { values: { <key>: number | null } } in % or naira; null = back to the Render setting
 */
const toDisplay = (unit: 'pct' | 'kobo', v: number) => (unit === 'kobo' ? v / 100 : v);

export function mountFees(r: R) {
  r.get('/fees', async (_req, res) => {
    const [fees, saved, defs, pricing, plans, products] = await Promise.all([
      getFees(true), savedFees(), Promise.resolve(renderDefaults()), getPricing().catch(() => null),
      db.from('subscription_plans').select('id, audience, name, price_kobo, yearly_price_kobo, commission_pct, active, contact_sales').order('audience').order('sort_order'),
      db.from('promotion_products').select('id, target, kind, name, price_kobo, duration_days, credits, active, contact_sales').order('target').order('sort_order'),
    ]);
    res.json({
      fees: FEE_DEFS.map((d) => ({
        key: d.key, label: d.label, about: d.about, unit: d.unit === 'pct' ? '%' : '₦', max: toDisplay(d.unit, d.max),
        value: toDisplay(d.unit, fees[d.key]), renderDefault: toDisplay(d.unit, defs[d.key]), custom: !!saved[d.key],
      })),
      idCheckFeeKobo: pricing?.markupKobo ?? null,
      plans: plans.error ? [] : plans.data ?? [],
      products: products.error ? [] : products.data ?? [],
    });
  });

  r.put('/fees', async (req, res) => {
    const b = z.object({ values: z.record(z.string(), z.number().finite().nullable()) }).parse(req.body ?? {});
    const before = await getFees(true);
    const saved = await savedFees();
    const { data: row } = await db.from('app_settings').select('value').eq('key', 'fees').maybeSingle();
    const next: Partial<Fees> = { ...((row?.value ?? {}) as Partial<Fees>) };
    for (const [k, v] of Object.entries(b.values)) {
      if (!isFeeKey(k)) throw badRequest(`Unknown fee: ${k}`);
      const d = FEE_DEFS.find((x) => x.key === k)!;
      if (v == null) { delete next[k]; continue; }
      const stored = d.unit === 'kobo' ? Math.round(v * 100) : Math.round(v * 100) / 100;
      if (stored < 0 || stored > d.max) throw badRequest(`${d.label} must be between 0 and ${d.unit === 'kobo' ? `₦${(d.max / 100).toLocaleString('en-NG')}` : `${d.max}%`}`);
      next[k] = stored;
    }
    try { await setSetting('fees', Object.keys(next).length ? next : null, req.user.id); }
    catch (err: any) {
      if (/app_settings|relation|schema cache/i.test(err?.message ?? '')) throw badRequest('Apply migration 013_admin_tools.sql in Supabase to enable runtime settings', 'MIGRATION_REQUIRED');
      throw err;
    }
    forgetFees();
    const after = await getFees(true);
    const changed = FEE_DEFS.filter((d) => before[d.key] !== after[d.key] || !!saved[d.key] !== (d.key in next))
      .map((d) => ({ fee: d.key, from: toDisplay(d.unit, before[d.key]), to: toDisplay(d.unit, after[d.key]) }));
    if (changed.length) await audit(req, 'fees.update', 'app_settings', 'fees', { changed });
    res.json({ ok: true, changed });
  });
}

/** Public, read-only: the rates the app and website show next to prices (GET /api/v1/fees). */
export const publicFees = Router();
publicFees.get('/', async (_req, res) => {
  const f = await getFees();
  const { data } = await db.from('subscription_plans').select('commission_pct, price_kobo').eq('audience', 'host').eq('active', true);
  const hostPlanPcts = [...new Set((data ?? []).filter((p: any) => Number(p.price_kobo) > 0 && p.commission_pct != null).map((p: any) => Number(p.commission_pct)))].sort((a, b) => b - a);
  const free = (data ?? []).find((p: any) => !Number(p.price_kobo) && p.commission_pct != null);
  res.set('Cache-Control', 'public, max-age=60');
  res.json({
    shortletHostPct: free ? Number((free as any).commission_pct) : f.shortletHostPct, hostPlanPcts, shortletGuestPct: f.shortletGuestPct,
    inspectionPct: f.inspectionPct, artisanJobPct: f.artisanJobPct, agentDealPct: f.agentDealPct, developerPct: f.developerPct,
    rentCollectionPct: f.rentCollectionPct, utilityFeeKobo: f.utilityFeeKobo, cotenancyPlacementKobo: f.cotenancyPlacementKobo, smsPriceKobo: f.smsPriceKobo,
  });
});
