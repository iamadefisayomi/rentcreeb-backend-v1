import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import { addPeriod, dayBefore, daysBetween, iso, logActivity, paymentReminderDue, refreshGroup, refreshListing, tell } from './coTenancy';

/**
 * Co-Tenancy daily jobs (migration 058). Each step is independent and fails softly before the migration runs.
 *  - payment reminders 7/3/1/0 days before a due date, then weekly while overdue (to the person who owes it only);
 *  - the next rent period is added 30 days ahead for each active person, only within the agreed term;
 *  - renewal reminders 90/60/30 days before the term ends (nothing renews by itself);
 *  - applications idle for 30 days expire; unverified ones after 14; their held rooms are released;
 *  - listings past their 90-day run expire (the lister can reopen);
 *  - on a departure date the person's place closes (what they owe stays owed); at the end of the term the household completes.
 */
export async function runCoTenancyDaily(now = new Date()) {
  const step = async (name: string, fn: () => Promise<void>) => { try { await fn(); } catch (e) { logger.warn({ err: e, step: name }, 'co-tenancy cron step failed'); } };
  const t = iso(now);
  const touched = new Set<string>();

  await step('payment reminders', async () => {
    await db.from('co_tenancy_obligations').update({ status: 'overdue' }).in('status', ['due', 'partially_paid']).lt('due_date', t);
    const horizon = iso(new Date(now.getTime() + 7 * 864e5));
    const { data, error } = await db.from('co_tenancy_obligations').select('id, user_id, group_id, label, amount_kobo, paid_kobo, due_date, status, reminders_sent').in('status', ['due', 'partially_paid', 'overdue']).lte('due_date', horizon).limit(3000);
    if (error) return;
    for (const o of data ?? []) {
      const d = daysBetween(t, o.due_date); // >0 before due, <0 overdue
      const sent: number[] = o.reminders_sent ?? [];
      const mark = paymentReminderDue(d, sent);
      if (mark == null) continue;
      const { error: e2 } = await db.from('co_tenancy_obligations').update({ reminders_sent: [...sent, mark] }).eq('id', o.id);
      if (e2) continue;
      const left = `₦${((Number(o.amount_kobo) - Number(o.paid_kobo)) / 100).toLocaleString('en-NG')}`;
      void tell(o.user_id, d >= 0 ? (d === 0 ? 'Payment due today' : `Payment due in ${d} day${d === 1 ? '' : 's'}`) : 'Payment overdue', `${o.label}: ${left}${d < 0 ? `, ${-d} days late` : ''}. Pay in your household’s Payments.`, { coGroupId: o.group_id }, 'cotenancy_payment');
    }
  });

  await step('next rent periods', async () => {
    const { data: groups, error } = await db.from('co_tenancy_groups').select('id, name, frequency, end_date, landlord_id, lead_id, listing_id').in('status', ['active', 'exit_requested', 'replacement_pending', 'notice_period']).eq('kind', 'household').limit(2000);
    if (error) return;
    const soon = iso(new Date(now.getTime() + 30 * 864e5));
    for (const g of groups ?? []) {
      const { data: members } = await db.from('co_tenancy_members').select('id, user_id, share_kobo, status').eq('group_id', g.id).eq('status', 'active');
      const { data: listing } = g.listing_id ? await db.from('co_tenancy_listings').select('rent_payee, creator_id').eq('id', g.listing_id).maybeSingle() : { data: null as any };
      for (const m of members ?? []) {
        const { data: last } = await db.from('co_tenancy_obligations').select('period_end, payee_id').eq('member_id', m.id).eq('kind', 'rent').neq('status', 'cancelled').order('period_end', { ascending: false }).limit(1).maybeSingle();
        if (!last?.period_end || !Number(m.share_kobo)) continue; // nobody's first period is invented here
        const start = iso(new Date(Date.parse(last.period_end + 'T00:00:00Z') + 864e5));
        if (start > soon || (g.end_date && start > g.end_date)) continue;
        const payee = last.payee_id ?? (listing?.rent_payee === 'primary_tenant' ? g.lead_id : g.landlord_id);
        if (!payee || payee === m.user_id) continue;
        let end = dayBefore(addPeriod(start, g.frequency));
        if (g.end_date && end > g.end_date) end = g.end_date;
        const { error: e2 } = await db.from('co_tenancy_obligations').insert({ group_id: g.id, member_id: m.id, user_id: m.user_id, payee_id: payee, kind: 'rent', label: `Rent ${start} to ${end}`, amount_kobo: Number(m.share_kobo), due_date: start, period_start: start, period_end: end });
        if (!e2) void tell(m.user_id, 'Next rent added', `${g.name}: your share for ${start} to ${end} is in Payments.`, { coGroupId: g.id }, 'cotenancy_payment');
      }
    }
  });

  await step('renewal reminders', async () => {
    const horizon = iso(new Date(now.getTime() + 91 * 864e5));
    const { data, error } = await db.from('co_tenancy_groups').select('id, name, end_date, landlord_id, renewal_reminders_sent').eq('status', 'active').not('end_date', 'is', null).gte('end_date', t).lte('end_date', horizon).limit(2000);
    if (error) return;
    for (const g of data ?? []) {
      const d = daysBetween(t, g.end_date);
      const sent: number[] = g.renewal_reminders_sent ?? [];
      const mark = [90, 60, 30].find((m) => d <= m && !sent.includes(m));
      if (mark == null) continue;
      await db.from('co_tenancy_groups').update({ renewal_reminders_sent: [...sent, ...[90, 60, 30].filter((x) => x >= mark)] }).eq('id', g.id);
      const { data: ms } = await db.from('co_tenancy_members').select('user_id').eq('group_id', g.id).in('status', ['active', 'exiting']);
      for (const u of [...(ms ?? []).map((m: any) => m.user_id), g.landlord_id].filter(Boolean)) void tell(u, `Term ends in ${d} days`, `${g.name} ends on ${g.end_date}. Propose or answer a renewal in the household, or plan your move.`, { coGroupId: g.id });
    }
  });

  await step('application expiry', async () => {
    const idle = new Date(now.getTime() - 30 * 864e5).toISOString(), unverified = new Date(now.getTime() - 14 * 864e5).toISOString();
    const open = ['submitted', 'under_review', 'viewing_requested', 'viewing_completed', 'pending_landlord_approval'];
    const [{ data: a1 }, { data: a2 }] = await Promise.all([
      db.from('co_tenancy_applications').update({ status: 'expired', updated_at: now.toISOString() }).in('status', open).lt('last_activity_at', idle).lt('updated_at', idle).select('id, applicant_id, listing_id, room_id, status'),
      db.from('co_tenancy_applications').update({ status: 'expired', updated_at: now.toISOString() }).eq('status', 'pending_verification').lt('created_at', unverified).select('id, applicant_id, listing_id, room_id, status'),
    ]);
    for (const a of [...(a1 ?? []), ...(a2 ?? [])]) {
      await db.from('co_tenancy_approvals').update({ status: 'cancelled' }).eq('application_id', a.id).eq('status', 'pending');
      if (a.room_id) await db.from('co_tenancy_rooms').update({ status: 'available' }).eq('id', a.room_id).eq('status', 'reserved');
      void tell(a.applicant_id, 'Application expired', 'A co-tenancy application had no decision for a while and has expired. You can apply again.', { coApplicationId: a.id });
      touched.add(a.listing_id);
    }
  });

  await step('listing expiry', async () => {
    const { data } = await db.from('co_tenancy_listings').update({ status: 'expired', status_note: 'Ran for 90 days', updated_at: now.toISOString() }).in('status', ['published', 'application_in_progress']).lt('expires_at', now.toISOString()).select('id, creator_id, title');
    for (const l of data ?? []) void tell(l.creator_id, 'Listing expired', `${l.title} ran for 90 days. Reopen it if the room is still available.`, { coListingId: l.id });
  });

  await step('departures', async () => {
    const { data } = await db.from('co_tenancy_exit_requests').select('id, group_id, member_id, user_id, departure_date, status, co_tenancy_replacements(status)').in('status', ['submitted', 'notice_period', 'replacement_search', 'replacement_pending']).lt('departure_date', t).limit(1000);
    for (const e of data ?? []) {
      const inProgress = ((e as any).co_tenancy_replacements ?? []).some((x: any) => ['landlord_pending', 'agreement_pending', 'candidate'].includes(x.status));
      const { data: m } = await db.from('co_tenancy_members').update({ status: 'left', left_on: e.departure_date }).eq('id', e.member_id).in('status', ['exiting', 'active']).select('room_id').maybeSingle();
      if (m?.room_id && !inProgress) await db.from('co_tenancy_rooms').update({ status: 'available' }).eq('id', m.room_id).eq('status', 'occupied');
      if (!inProgress) {
        for (const x of (e as any).co_tenancy_replacements ?? []) if (x.status === 'searching') await db.from('co_tenancy_replacements').update({ status: 'cancelled' }).eq('exit_request_id', e.id).eq('status', 'searching');
        await db.from('co_tenancy_exit_requests').update({ status: 'completed', closed_at: now.toISOString() }).eq('id', e.id);
      }
      void tell(e.user_id, 'Your co-tenancy record is closed', 'Your departure date has passed. Anything still owed under the agreement stays on your record until it’s settled.', { coGroupId: e.group_id });
      await logActivity({ groupId: e.group_id, action: 'member.left', detail: { exitId: e.id, replacementInProgress: inProgress } });
      touched.add(`g:${e.group_id}`);
    }
  });

  await step('end of term', async () => {
    const { data } = await db.from('co_tenancy_groups').select('id, name, renewal').eq('status', 'active').eq('kind', 'household').lt('end_date', t).limit(1000);
    for (const g of data ?? []) {
      if (g.renewal && !g.renewal.declinedBy) continue; // a renewal is still being agreed
      const { data: ms } = await db.from('co_tenancy_members').update({ status: 'left', left_on: dayBefore(t) }).eq('group_id', g.id).in('status', ['active', 'exiting']).select('user_id');
      await db.from('co_tenancy_groups').update({ status: 'completed', closed_at: now.toISOString() }).eq('id', g.id);
      for (const m of ms ?? []) void tell(m.user_id, 'Co-tenancy completed', `${g.name} reached the end of its term. Your agreement and receipts stay in the household.`, { coGroupId: g.id });
      await logActivity({ groupId: g.id, action: 'group.completed' });
    }
  });

  for (const k of touched) await (k.startsWith('g:') ? refreshGroup(k.slice(2)) : refreshListing(k)).catch(() => null);
}
