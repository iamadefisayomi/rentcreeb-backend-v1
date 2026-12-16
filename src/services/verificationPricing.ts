import { env } from '../config/env';
import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import { bytidNinCostKobo, ninProvider } from '../lib/bytid';

/**
 * What users pay for an identity check: ninja.ng's price for that check + RentCreeb's fee (₦500 by default).
 * Users only ever see the total. The whole payment lands in RentCreeb's Paystack balance; ninja.ng takes its part from
 * the ninja.ng wallet (topped up by RentCreeb), so RentCreeb keeps the fee.
 *
 * ninja.ng does not publish prices through its API, so its price per check is a setting (app_settings key
 * `verification_pricing`, edited in Admin → Control centre → ID check pricing). Change it when ninja.ng changes theirs.
 * A check with no ninja.ng price set is not offered.
 */
export const CHECK_KINDS = {
  // With Bytid (the default when its key is set) the NIN cost comes from Bytid's own price list: liveness + NIN face match.
  nin: { label: 'NIN (NIN, liveness and face match)', defaultCostKobo: 30_000 },
  bvn: { label: 'BVN', defaultCostKobo: null },
  cac: { label: 'CAC (business registration)', defaultCostKobo: null },
} as const;
export type CheckKind = keyof typeof CHECK_KINDS;
export const isCheckKind = (k: string): k is CheckKind => k in CHECK_KINDS;

export type PricingSettings = { markupKobo: number; costs: Record<CheckKind, number | null>; saved?: Partial<Record<CheckKind, boolean>> };
export type Price = { kind: CheckKind; providerKobo: number; markupKobo: number; totalKobo: number };

const defaults = (): PricingSettings => ({
  markupKobo: Math.round(env.VERIFICATION_MARKUP * 100),
  costs: Object.fromEntries(Object.entries(CHECK_KINDS).map(([k, v]) => [k, v.defaultCostKobo])) as PricingSettings['costs'],
});

let cache: { at: number; value: PricingSettings } | null = null;
export async function getPricing(fresh = false): Promise<PricingSettings> {
  if (!fresh && cache && Date.now() - cache.at < 30_000) return cache.value;
  const value = defaults();
  const { data, error } = await db.from('app_settings').select('value').eq('key', 'verification_pricing').maybeSingle();
  if (error) logger.debug({ err: error.message }, 'verification pricing: using defaults');
  const v = (data?.value ?? {}) as Partial<PricingSettings>;
  if (Number.isFinite(v.markupKobo)) value.markupKobo = Math.max(0, Math.round(v.markupKobo!));
  for (const k of Object.keys(CHECK_KINDS) as CheckKind[]) {
    const c = v.costs?.[k];
    if (c === null) value.costs[k] = null;
    else if (Number.isFinite(c)) value.costs[k] = Math.max(0, Math.round(c as number));
    if (c !== undefined) (value.saved ??= {})[k] = true;
  }
  // NIN through Bytid, with no price saved by an admin: Bytid's published price (₦200 if it can't be read).
  if (ninProvider() === 'bytid' && !value.saved?.nin) value.costs.nin = (await bytidNinCostKobo()) ?? 20_000;
  cache = { at: Date.now(), value };
  return value;
}
export const forgetPricing = () => { cache = null; };

/** The price of one check, or null when that check is not offered (no ninja.ng price set). */
export async function priceOf(kind: CheckKind): Promise<Price | null> {
  const p = await getPricing();
  const providerKobo = p.costs[kind];
  if (providerKobo == null) return null;
  return { kind, providerKobo, markupKobo: p.markupKobo, totalKobo: providerKobo + p.markupKobo };
}
