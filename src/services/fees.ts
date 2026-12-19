import { env } from '../config/env';
import { db } from '../lib/supabase';
import { logger } from '../lib/logger';

/**
 * RentCreeb's own fees and commissions (Admin → Money → Fees & commissions). Stored in app_settings under `fees`
 * (no migration). Anything an admin has not set falls back to the Render setting, so nothing changes until someone
 * edits a value. A change applies to new transactions only: escrows, bookings and campaigns keep the fee they started with.
 *
 * Plan prices, host plan commissions and ad prices are edited on their own pages (Subscriptions, Promotions);
 * the ID check fee on Control centre → ID check pricing.
 */
export type FeeKey =
  | 'shortletHostPct' | 'shortletGuestPct' | 'inspectionPct' | 'artisanJobPct' | 'agentDealPct' | 'developerPct' | 'rentCollectionPct'
  | 'utilityFeeKobo' | 'cotenancyPlacementKobo' | 'smsPriceKobo';
export type FeeDef = { key: FeeKey; label: string; unit: 'pct' | 'kobo'; max: number; about: string; envDefault: () => number };

export const FEE_DEFS: FeeDef[] = [
  { key: 'shortletHostPct', label: 'Shortlet host commission (no host plan rate)', unit: 'pct', max: 30, envDefault: () => env.SHORTLET_COMMISSION_PCT,
    about: 'Taken from the host’s payout when the host has no paid host plan. Paid host plans set their own lower rate on the Subscriptions page.' },
  { key: 'shortletGuestPct', label: 'Shortlet guest service fee', unit: 'pct', max: 30, envDefault: () => env.SHORTLET_GUEST_FEE_PCT,
    about: 'Added on top of the stay price the guest pays (accommodation and extra guests, never cleaning or the deposit).' },
  { key: 'inspectionPct', label: 'Inspection fee commission', unit: 'pct', max: 50, envDefault: () => env.INSPECTION_PLATFORM_FEE_PCT,
    about: 'Share of each paid inspection fee kept when it is released to the landlord or agent.' },
  { key: 'artisanJobPct', label: 'Artisan job commission', unit: 'pct', max: 30, envDefault: () => env.JOB_PLATFORM_FEE_PCT,
    about: 'Taken from the artisan’s payout, on labour only. Materials and equipment are never charged.' },
  { key: 'agentDealPct', label: 'Agent deal commission', unit: 'pct', max: 30, envDefault: () => env.AGENT_COMMISSION_FEE_PCT,
    about: 'Taken pro rata from every agent’s share when a deal commission is paid through RentCreeb.' },
  { key: 'developerPct', label: 'Developer buyer payment fee', unit: 'pct', max: 30, envDefault: () => Number(process.env.DEV_PLATFORM_FEE_PCT ?? 0) || 0,
    about: 'Taken from each buyer instalment paid to a developer through RentCreeb.' },
  { key: 'rentCollectionPct', label: 'Rent collection fee', unit: 'pct', max: 10, envDefault: () => 0,
    about: 'Taken from rent paid through RentCreeb before it reaches the owner. Tell landlords before switching this on.' },
  { key: 'utilityFeeKobo', label: 'Bill payment convenience fee', unit: 'kobo', max: 500_000, envDefault: () => env.UTILITY_FEE_KOBO,
    about: 'Added to electricity, TV, internet and exam PIN payments. Airtime and data are always free.' },
  { key: 'cotenancyPlacementKobo', label: 'Co-tenancy placement fee', unit: 'kobo', max: 100_000_000, envDefault: () => Math.round(Number(env.COTENANCY_PLACEMENT_FEE ?? 0) * 100),
    about: 'Charged once to each new co-tenant who joins a household. Not refundable.' },
  { key: 'smsPriceKobo', label: 'SMS campaign price (per SMS)', unit: 'kobo', max: 10_000, envDefault: () => Math.max(0, Number(process.env.SMS_PRICE_KOBO ?? 500)),
    about: 'Charged from the sender’s wallet for each SMS part sent in a campaign.' },
];
export type Fees = Record<FeeKey, number>;
export const isFeeKey = (k: string): k is FeeKey => FEE_DEFS.some((d) => d.key === k);

const defaults = (): Fees => Object.fromEntries(FEE_DEFS.map((d) => [d.key, d.envDefault()])) as Fees;
const clamp = (d: FeeDef, v: unknown) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  const x = Math.min(d.max, Math.max(0, n));
  return d.unit === 'kobo' ? Math.round(x) : Math.round(x * 100) / 100;
};

let cache: { at: number; value: Fees; saved: Partial<Record<FeeKey, boolean>> } | null = null;
let loading: Promise<Fees> | null = null;

async function load(): Promise<Fees> {
  const value = defaults(); const saved: Partial<Record<FeeKey, boolean>> = {};
  const { data, error } = await db.from('app_settings').select('value').eq('key', 'fees').maybeSingle();
  if (error) logger.debug({ err: error.message }, 'fees: using Render defaults');
  const v = (data?.value ?? {}) as Record<string, unknown>;
  for (const d of FEE_DEFS) {
    if (!(d.key in v)) continue;
    const c = clamp(d, v[d.key]);
    if (c != null) { value[d.key] = c; saved[d.key] = true; }
  }
  cache = { at: Date.now(), value, saved };
  return value;
}

/** The current fees (cached 30 s). Use this anywhere money moves. */
export async function getFees(fresh = false): Promise<Fees> {
  if (!fresh && cache && Date.now() - cache.at < 30_000) return cache.value;
  loading ??= load().finally(() => { loading = null; });
  return loading;
}
/** Last loaded fees without waiting (Render defaults before the first load); refreshes in the background. Display only. */
export function feesNow(): Fees {
  if (!cache || Date.now() - cache.at >= 30_000) void getFees().catch(() => null);
  return cache?.value ?? defaults();
}
export const savedFees = async () => { await getFees(true); return cache?.saved ?? {}; };
export const forgetFees = () => { cache = null; };
/** Clamp a patch to each fee's limits; unknown keys are refused by the caller. */
export const cleanFee = (key: FeeKey, v: unknown) => clamp(FEE_DEFS.find((d) => d.key === key)!, v);
export const renderDefaults = defaults;

/** The rates the app and website show next to prices (part of the public GET /config). Hosts without a paid plan pay the free host plan's rate. */
export async function publicRates() {
  const f = await getFees();
  const { data } = await db.from('subscription_plans').select('commission_pct, price_kobo, contact_sales').eq('audience', 'host').eq('active', true);
  const rows = (data ?? []) as { commission_pct: number | null; price_kobo: number; contact_sales: boolean }[];
  const free = rows.find((p) => !Number(p.price_kobo) && !p.contact_sales && p.commission_pct != null);
  const hostPlanPcts = [...new Set(rows.filter((p) => Number(p.price_kobo) > 0 && p.commission_pct != null).map((p) => Number(p.commission_pct)))].sort((a, b) => b - a);
  return {
    shortletHostPct: free ? Number(free.commission_pct) : f.shortletHostPct, hostPlanPcts, shortletGuestPct: f.shortletGuestPct,
    inspectionPct: f.inspectionPct, artisanJobPct: f.artisanJobPct, agentDealPct: f.agentDealPct, developerPct: f.developerPct,
    rentCollectionPct: f.rentCollectionPct, utilityFeeKobo: f.utilityFeeKobo, cotenancyPlacementKobo: f.cotenancyPlacementKobo, smsPriceKobo: f.smsPriceKobo,
  };
}
