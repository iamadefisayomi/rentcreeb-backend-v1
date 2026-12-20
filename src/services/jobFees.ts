import { db } from '../lib/supabase';
import { feeOn, feesNow, getFees, type Fee } from './fees';

/**
 * Artisan marketplace commission (master plan §6): 8% of the eligible labour/service amount on completed, paid jobs.
 * Separately itemised materials are excluded, so the fee base is the job amount minus materials:
 *   - after a site inspection: the report's materials list (qty × cost);
 *   - otherwise: quote lines marked kind "materials".
 * Disclosed to the artisan before they quote and to the payer before they accept.
 */
/** Materials on approved / paid variations (migration 051) are pass-through too. */
async function variationMaterialsKobo(jobId: string): Promise<number> {
  const { data, error } = await db.from('job_variations').select('materials').eq('job_id', jobId).in('status', ['approved', 'awaiting_payment', 'paid']);
  if (error) return 0;
  return (data ?? []).flatMap((v: any) => v.materials ?? []).reduce((s: number, m: any) => s + Number(m.qty ?? 1) * Number(m.costKobo ?? 0), 0);
}
export async function materialsKobo(jobId: string, quote?: { breakdown?: any[] | null } | null): Promise<number> {
  return (await baseMaterialsKobo(jobId, quote)) + (await variationMaterialsKobo(jobId));
}
async function baseMaterialsKobo(jobId: string, quote?: { breakdown?: any[] | null } | null): Promise<number> {
  const { data: rep } = await db.from('job_reports').select('materials, status, created_at').eq('job_id', jobId).neq('status', 'rejected').order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (rep?.materials?.length) return (rep.materials as any[]).reduce((s, m) => s + Number(m.qty ?? 1) * Number(m.costKobo ?? 0), 0);
  let lines = quote?.breakdown ?? null;
  if (!lines) {
    const { data: j } = await db.from('jobs').select('accepted_quote_id').eq('id', jobId).maybeSingle();
    if (j?.accepted_quote_id) lines = (await db.from('job_quotes').select('breakdown').eq('id', j.accepted_quote_id).maybeSingle()).data?.breakdown ?? [];
  }
  // Pass-through costs (materials and equipment rental) are not commissioned (spec §13.3).
  return (lines ?? []).filter((l: any) => l?.kind === 'materials' || l?.kind === 'equipment').reduce((s: number, l: any) => s + Number(l.amountKobo ?? 0), 0);
}

/** RentCreeb's fee on a job amount: the artisan job commission (Admin → Fees & commissions) of (amount − materials), or a flat amount per job payment that never exceeds it. */
export const jobFeeOn = (amountKobo: number, materials: number, fee: Fee | number = feesNow().artisanJob) =>
  feeOn(typeof fee === 'number' ? { mode: 'pct', value: fee } : fee, Math.max(0, amountKobo - Math.min(materials, amountKobo)));

export async function jobFee(jobId: string, amountKobo: number, quote?: { breakdown?: any[] | null } | null) {
  return jobFeeOn(amountKobo, await materialsKobo(jobId, quote), (await getFees()).artisanJob);
}
