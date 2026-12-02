import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import { notify } from './notify';
import { leaseReminderDue } from './tenantOS';

/**
 * Tenant OS daily jobs (migration 053). Every step is independent and fails softly before the migration:
 *  - lease expiry reminders at the tenancy's own marks (default 90/60/30/14/7 days), to tenant and landlord, once each;
 *  - applications nobody decided within 30 days expire; unanswered offers expire after 14 days;
 *  - visitor passes more than a day past their time expire.
 * Nothing renews a tenancy or changes rent automatically.
 */
export async function runTenantDaily(now = new Date()) {
  const step = async (name: string, fn: () => Promise<void>) => { try { await fn(); } catch (e) { logger.warn({ err: e, step: name }, 'tenant cron step failed'); } };

  await step('lease reminders', async () => {
    const horizon = new Date(now.getTime() + 91 * 864e5).toISOString().slice(0, 10);
    const { data, error } = await db.from('tenancies').select('id, tenant_id, landlord_id, lease_end, status, terminates_on, lease_reminder_days, lease_reminders_sent, properties(title)')
      .eq('status', 'active').not('lease_end', 'is', null).lte('lease_end', horizon).is('terminates_on', null).limit(2000);
    if (error) return;
    for (const t of data ?? []) {
      const mark = leaseReminderDue(t as any, now);
      if (mark == null) continue;
      const sent = [...((t as any).lease_reminders_sent ?? []), ...((t as any).lease_reminder_days ?? []).filter((d: number) => d > mark)];
      const { error: e2 } = await db.from('tenancies').update({ lease_reminders_sent: [...new Set([...sent, mark])] }).eq('id', t.id);
      if (e2) continue;
      const title = (t as any).properties?.title ?? 'your home';
      if (t.tenant_id) void notify(t.tenant_id, 'lease_expiry', `Your lease ends in ${mark} days`, `${title}: lease ends ${t.lease_end}. Talk to your landlord about renewing, or plan your move.`, { tenancyId: t.id });
      void notify(t.landlord_id, 'lease_expiry', `Lease ending in ${mark} days`, `${title} (${t.lease_end}). Send renewal terms or confirm the move-out.`, { tenancyId: t.id });
    }
  });

  await step('application expiry', async () => {
    const iso = now.toISOString();
    const { data } = await db.from('rental_applications').select('id, tenant_id, owner_id, status, properties(title)').in('status', ['submitted', 'under_review', 'approved']).lt('expires_at', iso).limit(500);
    for (const a of data ?? []) {
      await db.from('rental_applications').update({ status: 'expired', updated_at: iso }).eq('id', a.id).eq('status', a.status);
      await db.from('application_events').insert({ application_id: a.id, kind: 'expired', body: a.status === 'approved' ? 'The offer was not answered in time' : 'No decision within 30 days' });
      const title = (a as any).properties?.title ?? 'a property';
      void notify(a.tenant_id, 'application', a.status === 'approved' ? 'Offer expired' : 'Application expired', `Your application for ${title} has expired.`, { applicationId: a.id });
      if (a.status === 'approved') void notify(a.owner_id, 'application', 'Offer expired', `The applicant didn’t answer your offer for ${title}.`, { applicationId: a.id });
    }
  });

  await step('visitor passes', async () => {
    await db.from('visitor_passes').update({ status: 'expired' }).eq('status', 'active').lt('expected_at', new Date(now.getTime() - 864e5).toISOString());
  });
}
