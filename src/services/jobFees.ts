import { db } from '../lib/supabase';
import { env } from '../config/env';

/**
 * Artisan marketplace commission (master plan §6): 8% of the eligible labour/service amount on completed, paid jobs.
 * Separately itemised materials are excluded, so the fee base is the job amount minus materials:
 *   - after a site inspection: the report's materials list (qty × cost);
 *   - otherwise: quote lines marked kind "materials".
 * Disclosed to the artisan before they quote and to the payer before they accept.
 */
export async function materialsKobo(jobId: string, quote?: { breakdown?: any[] | null } | null): Promise<number> {
  const { data: rep } = await db.from('job_reports').select('materials, status, created_at').eq('job_id', jobId).neq('status', 'rejected').order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (rep?.materials?.length) return (rep.materials as any[]).reduce((s, m) => s + Number(m.qty ?? 1) * Number(m.costKobo ?? 0), 0);
  let lines = quote?.breakdown ?? null;
  if (!lines) {
    const { data: j } = await db.from('jobs').select('accepted_quote_id').eq('id', jobId).maybeSingle();
    if (j?.accepted_quote_id) lines = (await db.from('job_quotes').select('breakdown').eq('id', j.accepted_quote_id).maybeSingle()).data?.breakdown ?? [];
  }
  return (lines ?? []).filter((l: any) => l?.kind === 'materials').reduce((s: number, l: any) => s + Number(l.amountKobo ?? 0), 0);
}

/** RentCreeb's fee on a job amount: JOB_PLATFORM_FEE_PCT of (amount − materials), never negative. */
export const jobFeeOn = (amountKobo: number, materials: number) =>
  Math.round((Math.max(0, amountKobo - Math.min(materials, amountKobo)) * env.JOB_PLATFORM_FEE_PCT) / 100);

export async function jobFee(jobId: string, amountKobo: number, quote?: { breakdown?: any[] | null } | null) {
  return jobFeeOn(amountKobo, await materialsKobo(jobId, quote));
}
