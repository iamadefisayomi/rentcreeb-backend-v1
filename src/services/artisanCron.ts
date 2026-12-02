import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import { notify } from './notify';
import { approverOf, payerOf, tellParties } from './jobOrders';
import { artisanPlan, refreshLevel } from './artisanMarket';

/**
 * Artisan marketplace automation (migration 051). Each step is independent and best effort; a missing table (before
 * the migration runs) just skips that step. Service messages only: nothing promotional is sent from here.
 *
 *   hourly: quote expiry · appointment reminders (24h ahead) · dispute response nudges · Pro quote follow-ups (24h)
 *   daily:  credential expiry (30 days ahead, then expired) · warranty ending (7 days) · satisfaction request ·
 *           maintenance-contract visits (jobs created 3 days ahead) · performance levels
 */
const H = 3600_000, D = 24 * H;
const step = async (name: string, fn: () => Promise<void>) => { try { await fn(); } catch (err) { logger.warn({ err, step: name }, 'artisan automation step failed'); } };

export async function runArtisanHourly() {
  const now = Date.now();
  await step('quote expiry', async () => {
    await db.from('job_quotes').update({ status: 'expired' }).eq('status', 'pending').lt('valid_until', new Date(now).toISOString());
  });
  await step('appointment reminders', async () => {
    const { data } = await db.from('jobs').select('id, title, scheduled_at, artisan_id, assigned_technician_id, landlord_id, tenant_id').is('reminder_sent_at', null)
      .gte('scheduled_at', new Date(now + 20 * H).toISOString()).lte('scheduled_at', new Date(now + 26 * H).toISOString()).in('status', ['assigned', 'approved', 'diagnosing', 'in_progress']).limit(500);
    for (const j of data ?? []) {
      const when = new Date(j.scheduled_at).toLocaleString('en-NG', { weekday: 'short', hour: 'numeric', minute: '2-digit' });
      await notify(j.assigned_technician_id ?? j.artisan_id, 'maintenance_update', 'Visit tomorrow', `${j.title}: ${when}. Check in on the app when you arrive.`, { jobId: j.id });
      await tellParties(j, null, 'maintenance_update', 'Artisan visit tomorrow', `${j.title}: ${when}.`, { jobId: j.id });
      await db.from('jobs').update({ reminder_sent_at: new Date().toISOString() }).eq('id', j.id);
    }
  });
  await step('dispute nudges', async () => {
    const { data } = await db.from('job_disputes').select('id, opened_by, respond_by, jobs(id, title, artisan_id, landlord_id, tenant_id, created_by)').eq('status', 'open')
      .gte('respond_by', new Date(now).toISOString()).lte('respond_by', new Date(now + H).toISOString());
    for (const d of data ?? []) {
      const job: any = (d as any).jobs; if (!job) continue;
      const other = d.opened_by === job.artisan_id ? approverOf(job) : job.artisan_id;
      await notify(other, 'dispute', 'Dispute response due within the hour', `${job.title}: add your side now, or RentCreeb decides on the evidence it has.`, { jobId: job.id, disputeId: d.id });
    }
  });
  await step('quote follow-ups (Pro)', async () => {
    const { data } = await db.from('job_quotes').select('id, artisan_id, amount_kobo, jobs(id, title, status, landlord_id, tenant_id, payer)').eq('status', 'pending').is('followup_sent_at', null)
      .lte('created_at', new Date(now - D).toISOString()).gte('created_at', new Date(now - 3 * D).toISOString()).limit(300);
    const seen = new Set<string>();
    for (const q of data ?? []) {
      const job: any = (q as any).jobs; if (!job || job.status !== 'open') continue;
      if (!(await artisanPlan(q.artisan_id)).pro) continue;
      if (!seen.has(job.id)) await notify(payerOf(job), 'new_quote', 'Quotes are waiting for you', `${job.title}: compare your quotes and hire when you’re ready.`, { jobId: job.id });
      seen.add(job.id);
      await db.from('job_quotes').update({ followup_sent_at: new Date().toISOString() }).eq('id', q.id);
    }
  });
}

export async function runArtisanDaily() {
  const today = new Date().toISOString().slice(0, 10);
  const inDays = (n: number) => new Date(Date.now() + n * D).toISOString().slice(0, 10);
  await step('credential expiry', async () => {
    const { data: soon } = await db.from('artisan_credentials').select('id, artisan_id, title, expires_on').eq('status', 'verified').is('expiry_notified_at', null).lte('expires_on', inDays(30)).gte('expires_on', today);
    for (const c of soon ?? []) {
      await notify(c.artisan_id, 'verification', 'Certificate expiring soon', `${c.title} expires on ${c.expires_on}. Upload the renewed one in Business → Credentials to keep your verification.`);
      await db.from('artisan_credentials').update({ expiry_notified_at: new Date().toISOString() }).eq('id', c.id);
    }
    const { data: gone } = await db.from('artisan_credentials').update({ status: 'expired' }).eq('status', 'verified').lt('expires_on', today).select('artisan_id, title, category_codes');
    for (const c of gone ?? []) {
      // Drop high-risk clearance that relied only on this document.
      const { data: still } = await db.from('artisan_credentials').select('category_codes').eq('artisan_id', c.artisan_id).eq('status', 'verified');
      const keep = new Set((still ?? []).flatMap((x: any) => x.category_codes ?? []));
      const { data: ap } = await db.from('artisan_profiles').select('professional_categories').eq('user_id', c.artisan_id).maybeSingle();
      const next = (ap?.professional_categories ?? []).filter((x: string) => keep.has(x) || !(c.category_codes ?? []).includes(x));
      await db.from('artisan_profiles').update({ professional_categories: next, ...(next.length ? {} : { professional_status: 'none' }) }).eq('user_id', c.artisan_id);
      await notify(c.artisan_id, 'verification', 'Certificate expired', `${c.title} has expired. Safety-critical jobs it covered are paused until you upload a valid one.`);
    }
  });
  await step('warranty ending', async () => {
    const { data } = await db.from('job_warranties').select('id, customer_id, ends_on, jobs(title)').eq('status', 'active').is('expiry_notified_at', null).eq('ends_on', inDays(7));
    for (const w of data ?? []) {
      await notify(w.customer_id, 'maintenance_update', 'Warranty ends in 7 days', `${(w as any).jobs?.title ?? 'Your job'}: if anything covered isn’t right, make a claim before ${w.ends_on}.`);
      await db.from('job_warranties').update({ expiry_notified_at: new Date().toISOString() }).eq('id', w.id);
    }
    await db.from('job_warranties').update({ status: 'expired' }).eq('status', 'active').lt('ends_on', today);
  });
  await step('satisfaction request', async () => {
    const from = new Date(Date.now() - 3 * D).toISOString(), to = new Date(Date.now() - 2 * D).toISOString();
    const { data } = await db.from('jobs').select('id, title, artisan_id, landlord_id, tenant_id, created_by').eq('status', 'completed').gte('completed_at', from).lt('completed_at', to).limit(500);
    for (const j of data ?? []) {
      const who = approverOf(j as any);
      const { count } = await db.from('job_reviews').select('id', { count: 'exact', head: true }).eq('job_id', j.id).eq('reviewer_id', who);
      if (!count) await notify(who, 'review_request', 'How did it go?', `Rate the work on “${j.title}”. Your review helps other customers.`, { jobId: j.id });
    }
  });
  await step('contract visits', async () => {
    const { data } = await db.from('maintenance_contracts').select('*').eq('status', 'active').lte('next_visit_on', inDays(3));
    const step = { monthly: 1, quarterly: 3, biannual: 6, yearly: 12 } as const;
    for (const c of data ?? []) {
      if (c.ends_on && c.next_visit_on > c.ends_on) { await db.from('maintenance_contracts').update({ status: 'ended' }).eq('id', c.id); continue; }
      const { data: job } = await db.from('jobs').insert({ property_id: c.property_id, landlord_id: c.customer_id, title: `${c.title} (scheduled visit)`, category: c.category_code ?? 'Facility maintenance',
        description: c.scope, budget_min_kobo: c.price_kobo, budget_max_kobo: c.price_kobo, created_by: 'customer', payer: 'customer', invited_artisan_id: c.artisan_id, area: c.area, address: c.address,
        requested_date: c.next_visit_on, contract_id: c.id }).select('id').single();
      const next = new Date(c.next_visit_on); next.setMonth(next.getMonth() + step[c.frequency as keyof typeof step]);
      await db.from('maintenance_contracts').update({ next_visit_on: next.toISOString().slice(0, 10) }).eq('id', c.id);
      if (job) {
        await notify(c.artisan_id, 'job_alert', 'Contract visit due', `${c.title} on ${c.next_visit_on}. Send your quote (the agreed price) so the customer can pay.`, { jobId: job.id });
        await notify(c.customer_id, 'maintenance_update', 'Maintenance visit coming up', `${c.title} on ${c.next_visit_on}. You’ll approve and pay the visit in the app.`, { jobId: job.id });
      }
    }
  });
  await step('levels', async () => {
    const { data } = await db.from('artisan_profiles').select('user_id').eq('review_status', 'approved').limit(5000);
    for (const a of data ?? []) await refreshLevel(a.user_id);
  });
}
