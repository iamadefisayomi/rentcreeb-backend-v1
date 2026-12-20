import type { Router as R } from 'express';
import { z } from 'zod';
import { db } from '../../lib/supabase';
import { badRequest } from '../../lib/errors';
import { setSetting } from '../../services/settings';
import { FEE_DEFS, describeFee, forgetFees, getFees, isFeeKey, readSaved, renderDefaults, savedFees, type Fee, type FeeKey, type Fees } from '../../services/fees';
import { getPricing } from '../../services/verificationPricing';
import { clearPlanCache, freePlan } from '../../services/plans';
import { audit } from './shared';

/**
 * Fees & commissions (dashboard → Money → Fees & commissions). Full admins only (not on the manager allow-list).
 *   GET /fees   every RentCreeb income source: editable fees, plus host plan commissions, plan and ad prices and the
 *               ID check fee, which are edited on their own pages
 *   PUT /fees   { values: { <key>: { mode: 'pct' | 'flat', value } | null } }; value in % or naira; null = back to the default
 *
 * Each fee is a percentage or a flat amount, switchable. The no-plan host commission, when a percentage, lives on the
 * free host plan (Casual Host), because that plan's rate wins over the default: editing it here edits that plan too.
 */
const unwrapPlan = (x: { error: any }) => { if (x.error) throw x.error; return x; };
/** Fee → what the page shows and edits (percentages as is, flat amounts in naira). */
const show = (key: FeeKey, f: Fee) => ({ mode: f.mode, value: f.mode === 'flat' ? f.value / 100 : f.value, text: describeFee(key, f) });

export function mountFees(r: R) {
  r.get('/fees', async (_req, res) => {
    const [fees, saved, pricing, plans, products, casual] = await Promise.all([
      getFees(true), savedFees(), getPricing().catch(() => null),
      db.from('subscription_plans').select('id, audience, name, price_kobo, yearly_price_kobo, commission_pct, active, contact_sales').order('audience').order('sort_order'),
      db.from('promotion_products').select('id, target, kind, name, price_kobo, duration_days, credits, active, contact_sales').order('target').order('sort_order'),
      freePlan('host').catch(() => null),
    ]);
    const defs = renderDefaults();
    res.json({
      fees: FEE_DEFS.map((d) => {
        let cur = fees[d.key];
        const onPlan = d.key === 'shortletHost' && cur.mode === 'pct' && casual?.commission_pct != null;
        if (onPlan) cur = { mode: 'pct', value: Number(casual!.commission_pct) };
        const def = defs[d.key];
        return {
          key: d.key, label: d.label, about: d.about, group: d.group, modes: d.modes, pctOf: d.pctOf, flatPer: d.flatPer,
          pctMax: d.pctMax, flatMax: d.flatMaxKobo / 100,
          ...show(d.key, cur), default: show(d.key, def), custom: cur.mode !== def.mode || cur.value !== def.value,
          source: onPlan ? `${casual!.name} plan` : saved[d.key] ? 'Changed by admin' : 'Default',
        };
      }),
      idCheckFeeKobo: pricing?.markupKobo ?? null,
      plans: plans.error ? [] : plans.data ?? [],
      products: products.error ? [] : products.data ?? [],
    });
  });

  r.put('/fees', async (req, res) => {
    const b = z.object({
      values: z.record(z.string(), z.object({ mode: z.enum(['pct', 'flat']), value: z.number().finite() }).nullable()),
    }).parse(req.body ?? {});
    const before = await getFees(true);
    const { data: row } = await db.from('app_settings').select('value').eq('key', 'fees').maybeSingle();
    const next: Partial<Fees> = readSaved(row?.value); // also rewrites saves from the first version in the new shape
    for (const [k, v] of Object.entries(b.values)) {
      if (!isFeeKey(k)) throw badRequest(`Unknown fee: ${k}`);
      const d = FEE_DEFS.find((x) => x.key === k)!;
      if (v == null) { delete next[k]; continue; }
      if (!d.modes.includes(v.mode)) throw badRequest(`${d.label} can only be a flat amount`);
      if (v.mode === 'pct') {
        if (v.value < 0 || v.value > d.pctMax) throw badRequest(`${d.label} must be between 0% and ${d.pctMax}%`);
        next[k] = { mode: 'pct', value: Math.round(v.value * 100) / 100 };
      } else {
        const kobo = Math.round(v.value * 100);
        if (kobo < 0 || kobo > d.flatMaxKobo) throw badRequest(`${d.label} must be between ₦0 and ₦${(d.flatMaxKobo / 100).toLocaleString('en-NG')}`);
        next[k] = { mode: 'flat', value: kobo };
      }
    }
    try { await setSetting('fees', Object.keys(next).length ? next : null, req.user.id); }
    catch (err: any) {
      if (/app_settings|relation|schema cache/i.test(err?.message ?? '')) throw badRequest('Apply migration 013_admin_tools.sql in Supabase to enable runtime settings', 'MIGRATION_REQUIRED');
      throw err;
    }
    forgetFees();
    const after = await getFees(true);
    // Hosts without a paid plan are charged the free host plan's percentage: keep it the same number.
    let planChange: { plan: string; from: number | null; to: number } | null = null;
    if ('shortletHost' in b.values && after.shortletHost.mode === 'pct') {
      const casual = await freePlan('host').catch(() => null);
      if (casual && casual.commission_pct != null && Number(casual.commission_pct) !== after.shortletHost.value) {
        unwrapPlan(await db.from('subscription_plans').update({ commission_pct: after.shortletHost.value }).eq('id', casual.id).select('id').single());
        clearPlanCache();
        planChange = { plan: casual.name, from: Number(casual.commission_pct), to: after.shortletHost.value };
      }
    }
    const changed = FEE_DEFS.filter((d) => before[d.key].mode !== after[d.key].mode || before[d.key].value !== after[d.key].value)
      .map((d) => ({ fee: d.key, from: describeFee(d.key, before[d.key]), to: describeFee(d.key, after[d.key]) }));
    if (changed.length || planChange) await audit(req, 'fees.update', 'app_settings', 'fees', { changed, hostPlan: planChange ?? undefined });
    res.json({ ok: true, changed });
  });
}
