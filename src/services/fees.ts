import { env } from '../config/env';
import { db } from '../lib/supabase';
import { logger } from '../lib/logger';

/**
 * RentCreeb's own fees and commissions (Admin → Money → Fees & commissions). Stored in app_settings under `fees`
 * (no migration). Every fee is either a percentage of something or a flat amount, and the admin can switch between the
 * two (the SMS price is always a flat price per SMS). Anything an admin has not set falls back to the Render setting
 * (the "default"), so nothing changes until someone edits a value. A change applies to new transactions only.
 *
 * Plan prices, host plan commissions and ad prices are edited on their own pages (Subscriptions, Promotions);
 * the ID check fee on Control centre → ID check pricing.
 */
export type FeeKey =
  | 'shortletHost' | 'shortletGuest' | 'inspection' | 'artisanJob' | 'agentDeal' | 'developer' | 'rentCollection'
  | 'utility' | 'cotenancyPlacement' | 'smsPrice';
export type Mode = 'pct' | 'flat';
/** pct: value is a percentage. flat: value is kobo. */
export type Fee = { mode: Mode; value: number };
export type FeeDef = {
  key: FeeKey; label: string; group: 'commission' | 'flat'; about: string; modes: Mode[];
  /** What a percentage is taken of, and what a flat amount is charged per. */
  pctOf: string; flatPer: string;
  pctMax: number; flatMaxKobo: number;
  envDefault: () => Fee;
};
const BOTH: Mode[] = ['pct', 'flat'];
const pctOf = (n: number): Fee => ({ mode: 'pct', value: Number(n) || 0 });
const flat = (kobo: number): Fee => ({ mode: 'flat', value: Math.max(0, Math.round(Number(kobo) || 0)) });

export const FEE_DEFS: FeeDef[] = [
  { key: 'shortletHost', label: 'Shortlet host commission (no paid host plan)', group: 'commission', modes: BOTH, pctOf: 'of the stay', flatPer: 'per booking', pctMax: 30, flatMaxKobo: 50_000_000,
    envDefault: () => pctOf(env.SHORTLET_COMMISSION_PCT),
    about: 'Taken from the host’s payout when the host has no paid host plan. Paid host plans set their own lower percentage on the Subscriptions page.' },
  { key: 'shortletGuest', label: 'Shortlet guest service fee', group: 'commission', modes: BOTH, pctOf: 'of the stay', flatPer: 'per booking', pctMax: 30, flatMaxKobo: 50_000_000,
    envDefault: () => pctOf(env.SHORTLET_GUEST_FEE_PCT),
    about: 'Added on top of what the guest pays. A percentage is of accommodation and extra guests, never cleaning or the deposit.' },
  { key: 'inspection', label: 'Inspection fee commission', group: 'commission', modes: BOTH, pctOf: 'of the inspection fee', flatPer: 'per inspection', pctMax: 50, flatMaxKobo: 10_000_000,
    envDefault: () => pctOf(env.INSPECTION_PLATFORM_FEE_PCT),
    about: 'Kept from each paid inspection fee when it is released to the landlord or agent. A flat amount never exceeds the fee.' },
  { key: 'artisanJob', label: 'Artisan job commission', group: 'commission', modes: BOTH, pctOf: 'of labour', flatPer: 'per job payment', pctMax: 30, flatMaxKobo: 100_000_000,
    envDefault: () => pctOf(env.JOB_PLATFORM_FEE_PCT),
    about: 'Taken from the artisan’s payout, on labour only. Materials and equipment are never charged.' },
  { key: 'agentDeal', label: 'Agent deal commission', group: 'commission', modes: BOTH, pctOf: 'of the deal commission', flatPer: 'per deal payment', pctMax: 30, flatMaxKobo: 500_000_000,
    envDefault: () => pctOf(env.AGENT_COMMISSION_FEE_PCT),
    about: 'Taken pro rata from every agent’s share when a deal commission is paid through RentCreeb.' },
  { key: 'developer', label: 'Developer buyer payment fee', group: 'commission', modes: BOTH, pctOf: 'of each instalment', flatPer: 'per instalment', pctMax: 30, flatMaxKobo: 500_000_000,
    envDefault: () => pctOf(Number(process.env.DEV_PLATFORM_FEE_PCT ?? 0)),
    about: 'Taken from each buyer instalment paid to a developer through RentCreeb.' },
  { key: 'rentCollection', label: 'Rent collection fee', group: 'commission', modes: BOTH, pctOf: 'of rent paid', flatPer: 'per rent payment', pctMax: 10, flatMaxKobo: 50_000_000,
    envDefault: () => pctOf(0),
    about: 'Taken from rent paid through RentCreeb before it reaches the owner. Tell landlords before switching this on.' },
  { key: 'utility', label: 'Bill payment convenience fee', group: 'flat', modes: BOTH, pctOf: 'of the bill', flatPer: 'per bill', pctMax: 10, flatMaxKobo: 500_000,
    envDefault: () => flat(env.UTILITY_FEE_KOBO),
    about: 'Added to electricity, TV, internet and exam PIN payments. Airtime and data are always free.' },
  { key: 'cotenancyPlacement', label: 'Co-tenancy placement fee', group: 'flat', modes: BOTH, pctOf: 'of the first rent share', flatPer: 'per new co-tenant', pctMax: 30, flatMaxKobo: 100_000_000,
    envDefault: () => flat(Math.round(Number(env.COTENANCY_PLACEMENT_FEE ?? 0) * 100)),
    about: 'Charged once to each new co-tenant who joins a household. Not refundable.' },
  { key: 'smsPrice', label: 'SMS campaign price', group: 'flat', modes: ['flat'], pctOf: '', flatPer: 'per SMS', pctMax: 0, flatMaxKobo: 10_000,
    envDefault: () => flat(Math.max(0, Number(process.env.SMS_PRICE_KOBO ?? 500))),
    about: 'Charged from the sender’s wallet for each SMS part sent in a campaign. Always a flat price.' },
];
export type Fees = Record<FeeKey, Fee>;
export const isFeeKey = (k: string): k is FeeKey => FEE_DEFS.some((d) => d.key === k);
export const defOf = (k: FeeKey) => FEE_DEFS.find((d) => d.key === k)!;

/**
 * RentCreeb's fee on an amount (kobo). `cap`: a flat fee taken out of someone's money never exceeds that money
 * (off for add-on fees paid on top, such as the guest service fee or a bill fee).
 */
export function feeOn(f: Fee, baseKobo: number, cap = true): number {
  const base = Math.max(0, Number(baseKobo) || 0);
  if (f.mode === 'pct') return Math.round((base * f.value) / 100);
  return cap ? Math.min(f.value, base) : f.value;
}
const naira = (k: number) => `₦${(k / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;
/** "12% of the stay" / "₦5,000 per booking" (short: "12%" / "₦5,000"). */
export const describeFee = (k: FeeKey, f: Fee, short = false) => {
  const d = defOf(k);
  if (f.mode === 'pct') return short ? `${f.value}%` : `${f.value}% ${d.pctOf}`;
  return short ? naira(f.value) : `${naira(f.value)} ${d.flatPer}`;
};

/** A stored value, checked against the fee's limits. Older saves were plain numbers in the fee's original unit. */
export function cleanFee(k: FeeKey, v: unknown): Fee | null {
  const d = defOf(k);
  let f: Fee | null = null;
  if (typeof v === 'number') f = { mode: d.envDefault().mode, value: v };
  else if (v && typeof v === 'object' && ((v as any).mode === 'pct' || (v as any).mode === 'flat')) f = { mode: (v as any).mode, value: Number((v as any).value) };
  if (!f || !Number.isFinite(f.value) || !d.modes.includes(f.mode)) return null;
  return f.mode === 'pct'
    ? { mode: 'pct', value: Math.round(Math.min(d.pctMax, Math.max(0, f.value)) * 100) / 100 }
    : { mode: 'flat', value: Math.round(Math.min(d.flatMaxKobo, Math.max(0, f.value))) };
}
/** Saved by the first version of this page, before fees could switch type: old key → new key. */
const LEGACY: Record<string, FeeKey> = {
  shortletHostPct: 'shortletHost', shortletGuestPct: 'shortletGuest', inspectionPct: 'inspection', artisanJobPct: 'artisanJob', agentDealPct: 'agentDeal',
  developerPct: 'developer', rentCollectionPct: 'rentCollection', utilityFeeKobo: 'utility', cotenancyPlacementKobo: 'cotenancyPlacement', smsPriceKobo: 'smsPrice',
};
/** The saved overrides, by fee (legacy keys read too; a new-style save wins). */
export function readSaved(raw: unknown): Partial<Fees> {
  const v = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const out: Partial<Fees> = {};
  for (const [k, x] of Object.entries(v)) {
    const key = LEGACY[k];
    if (!key || key in v) continue;
    const c = cleanFee(key, x); if (c) out[key] = c;
  }
  for (const [k, x] of Object.entries(v)) {
    if (!isFeeKey(k)) continue;
    const c = cleanFee(k, x); if (c) out[k] = c;
  }
  return out;
}

export const renderDefaults = (): Fees => Object.fromEntries(FEE_DEFS.map((d) => [d.key, cleanFee(d.key, d.envDefault()) ?? d.envDefault()])) as Fees;

let cache: { at: number; value: Fees; saved: Partial<Fees> } | null = null;
let loading: Promise<Fees> | null = null;

async function load(): Promise<Fees> {
  const { data, error } = await db.from('app_settings').select('value').eq('key', 'fees').maybeSingle();
  if (error) logger.debug({ err: error.message }, 'fees: using Render defaults');
  const saved = readSaved(data?.value);
  const value = { ...renderDefaults(), ...saved };
  cache = { at: Date.now(), value, saved };
  return value;
}

/** The current fees (cached 30 s). Use this anywhere money moves. */
export async function getFees(fresh = false): Promise<Fees> {
  if (!fresh && cache && Date.now() - cache.at < 30_000) return cache.value;
  loading ??= load().finally(() => { loading = null; });
  return loading;
}
/** Last loaded fees without waiting (defaults before the first load); refreshes in the background. Read after `await getFees()` where money moves. */
export function feesNow(): Fees {
  if (!cache || Date.now() - cache.at >= 30_000) void getFees().catch(() => null);
  return cache?.value ?? renderDefaults();
}
export const savedFees = async () => { await getFees(true); return cache?.saved ?? {}; };
export const forgetFees = () => { cache = null; };

/** The rates the app and website show next to prices (part of the public GET /config). Hosts without a paid plan pay the free host plan's rate. */
export async function publicRates() {
  const f = await getFees();
  const { data } = await db.from('subscription_plans').select('commission_pct, price_kobo, contact_sales').eq('audience', 'host').eq('active', true);
  const rows = (data ?? []) as { commission_pct: number | null; price_kobo: number; contact_sales: boolean }[];
  const free = rows.find((p) => !Number(p.price_kobo) && !p.contact_sales && p.commission_pct != null);
  const hostPlanPcts = [...new Set(rows.filter((p) => Number(p.price_kobo) > 0 && p.commission_pct != null).map((p) => Number(p.commission_pct)))].sort((a, b) => b - a);
  const host: Fee = f.shortletHost.mode === 'pct' && free ? { mode: 'pct', value: Number(free.commission_pct) } : f.shortletHost;
  const pub = (k: FeeKey, x: Fee = f[k]) => ({ ...x, label: describeFee(k, x) });
  return {
    shortletHost: pub('shortletHost', host), hostPlanPcts, shortletGuest: pub('shortletGuest'), inspection: pub('inspection'), artisanJob: pub('artisanJob'),
    agentDeal: pub('agentDeal'), developer: pub('developer'), rentCollection: pub('rentCollection'), utility: pub('utility'),
    cotenancyPlacement: pub('cotenancyPlacement'), smsPrice: pub('smsPrice'),
  };
}
