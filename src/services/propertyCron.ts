import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import { notify } from './notify';
import { buildStatement } from './propertyOS';

/**
 * Property OS + Developer OS scheduled work (migration 054). Each step fails softly (e.g. before the migration).
 * Hourly: expire unpaid/unapproved unit reservations and release the unit.
 * Daily: authorisation expiry (+14-day warning), automatic tasks (overdue rent, renewals at 60 days, long vacancies,
 * asset servicing, expiring project documents), overdue instalments and 3-day reminders; on the 1st, draft owner
 * statements for every active management agreement (the manager reviews before sending).
 */
const step = async (name: string, fn: () => Promise<void>) => { try { await fn(); } catch (e) { logger.warn({ err: e, step: name }, 'property cron step failed'); } };
const day = (d: Date) => d.toISOString().slice(0, 10);
async function task(workspaceId: string, ref: string, row: Record<string, unknown>) {
  // The unique (workspace, source_ref) index for open auto tasks makes this idempotent.
  await db.from('ops_tasks').insert({ workspace_id: workspaceId, source: 'auto', source_ref: ref, ...row }).then(() => null, () => null);
}

export async function runPropertyHourly(now = new Date()) {
  await step('reservation expiry', async () => {
    const { data } = await db.from('dev_reservations').select('id, unit_id, buyer_id, project_id, dev_projects(developer_id, name), dev_units(unit_no)').in('status', ['awaiting_payment', 'pending_approval']).lt('expires_at', now.toISOString()).limit(500);
    for (const r of data ?? []) {
      const { data: done } = await db.from('dev_reservations').update({ status: 'expired', updated_at: now.toISOString() }).eq('id', r.id).in('status', ['awaiting_payment', 'pending_approval']).select('id').maybeSingle();
      if (!done) continue;
      await db.from('dev_units').update({ status: 'available' }).eq('id', r.unit_id).eq('status', 'reserved');
      if (r.buyer_id) void notify(r.buyer_id, 'booking_cancelled', 'Reservation expired', `${(r as any).dev_units?.unit_no ?? 'The unit'} in ${(r as any).dev_projects?.name ?? 'the project'} was released.`, { reservationId: r.id });
    }
  });
}

export async function runPropertyDaily(now = new Date()) {
  const t0 = day(now); const in14 = day(new Date(now.getTime() + 14 * 864e5)); const in60 = day(new Date(now.getTime() + 60 * 864e5)); const in3 = day(new Date(now.getTime() + 3 * 864e5));

  await step('authorisation expiry', async () => {
    const { data: exp } = await db.from('property_authorizations').select('id, owner_id, grantee_id, property_id, role, properties(title)').eq('status', 'active').lt('expires_on', t0).limit(1000);
    for (const a of exp ?? []) {
      await db.from('property_authorizations').update({ status: 'expired' }).eq('id', a.id).eq('status', 'active');
      for (const u of [a.owner_id, a.grantee_id]) void notify(u, 'authorization', 'Authorisation expired', `${(a as any).properties?.title ?? 'A property'}: ${a.role} access has ended. Renew it if it should continue.`, { authorizationId: a.id });
    }
    const { data: soon } = await db.from('property_authorizations').select('id, owner_id, grantee_id, role, properties(title)').eq('status', 'active').eq('expires_on', in14).limit(1000);
    for (const a of soon ?? []) for (const u of [a.owner_id, a.grantee_id]) void notify(u, 'authorization', 'Authorisation ends in 14 days', `${(a as any).properties?.title ?? 'A property'}: ${a.role}.`, { authorizationId: a.id });
  });

  await step('auto tasks: rent and renewals', async () => {
    const { data: overdue } = await db.from('rent_payments').select('id, amount_kobo, due_date, tenancies!inner(id, landlord_id, property_id, status, unit_label)').neq('status', 'paid').lt('due_date', t0).eq('tenancies.status', 'active').limit(2000);
    for (const r of overdue ?? []) { const t = (r as any).tenancies; await task(t.landlord_id, `overdue:${r.id}`, { property_id: t.property_id, title: `Follow up overdue rent (${t.unit_label ?? 'unit'}, due ${r.due_date})`, category: 'rent_followup', priority: 'high', due_on: t0 }); }
    const { data: ending } = await db.from('tenancies').select('id, landlord_id, property_id, lease_end, unit_label').eq('status', 'active').is('terminates_on', null).gte('lease_end', t0).lte('lease_end', in60).limit(2000);
    for (const t of ending ?? []) await task(t.landlord_id, `renewal:${t.id}:${t.lease_end}`, { property_id: t.property_id, title: `Renewal: lease ends ${t.lease_end} (${t.unit_label ?? 'unit'})`, category: 'renewal', due_on: day(new Date(Date.parse(t.lease_end) - 30 * 864e5)) });
  });

  await step('auto tasks: vacancies and assets', async () => {
    const { data: vac } = await db.from('units').select('id, label, property_id, vacant_since, properties!inner(owner_id, title)').eq('status', 'vacant').lte('vacant_since', day(new Date(now.getTime() - 7 * 864e5))).limit(2000);
    for (const u of vac ?? []) await task((u as any).properties.owner_id, `vacant:${u.id}:${u.vacant_since}`, { property_id: u.property_id, unit_id: u.id, title: `Fill vacancy: ${(u as any).properties.title} ${u.label} (vacant since ${u.vacant_since})`, category: 'vacancy' });
    const { data: assets } = await db.from('property_assets').select('id, name, property_id, service_every_days, last_serviced_on, properties!inner(owner_id)').not('service_every_days', 'is', null).not('last_serviced_on', 'is', null).limit(2000);
    for (const a of assets ?? []) {
      const next = day(new Date(Date.parse(a.last_serviced_on) + Number(a.service_every_days) * 864e5));
      if (next <= in14) await task((a as any).properties.owner_id, `asset:${a.id}:${next}`, { property_id: a.property_id, title: `Service ${a.name} (due ${next})`, category: 'maintenance', due_on: next });
    }
    const { data: docs } = await db.from('dev_project_documents').select('id, title, expires_on, project_id, dev_projects!inner(developer_id)').not('expires_on', 'is', null).lte('expires_on', day(new Date(now.getTime() + 30 * 864e5))).limit(1000);
    for (const d of docs ?? []) await task((d as any).dev_projects.developer_id, `doc:${d.id}:${d.expires_on}`, { project_id: d.project_id, title: `Renew document: ${d.title} (expires ${d.expires_on})`, category: 'document', due_on: d.expires_on });
  });

  await step('instalments', async () => {
    const { data: late } = await db.from('dev_installments').select('id, label, sale_id, dev_sales(buyer_id, status, dev_projects(name))').in('status', ['due', 'partially_paid']).lt('due_on', t0).limit(2000);
    for (const i of late ?? []) {
      const { data: x } = await db.from('dev_installments').update({ status: 'overdue' }).eq('id', i.id).in('status', ['due', 'partially_paid']).select('id').maybeSingle();
      const s = (i as any).dev_sales;
      if (x && s?.buyer_id && s.status === 'active') void notify(s.buyer_id, 'rent_reminder', 'Payment overdue', `${i.label} for ${s.dev_projects?.name ?? 'your purchase'} is overdue. Late terms follow your signed agreement.`, { saleId: i.sale_id });
    }
    const { data: soon } = await db.from('dev_installments').select('id, label, sale_id, amount_kobo, paid_kobo, dev_sales(buyer_id, status, dev_projects(name))').in('status', ['due', 'partially_paid']).eq('due_on', in3).limit(2000);
    for (const i of soon ?? []) { const s = (i as any).dev_sales; if (s?.buyer_id && s.status === 'active') void notify(s.buyer_id, 'rent_reminder', 'Payment due in 3 days', `${i.label}: ₦${((Number(i.amount_kobo) - Number(i.paid_kobo)) / 100).toLocaleString('en-NG')}.`, { saleId: i.sale_id }); }
  });

  if (now.getUTCDate() === 1) await step('monthly statements', async () => {
    const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)); const period = prev.toISOString().slice(0, 7);
    const { data: ags } = await db.from('management_agreements').select('*').eq('status', 'active').not('owner_id', 'is', null).limit(2000);
    for (const ag of ags ?? []) {
      const { data: auths } = await db.from('property_authorizations').select('property_id').eq('grantee_id', ag.manager_id).eq('owner_id', ag.owner_id).eq('role', 'manager').eq('status', 'active');
      const ids = [...new Set((auths ?? []).map((a: any) => a.property_id))] as string[];
      if (!ids.length) continue;
      const s = await buildStatement(ids, period, ag);
      const { error } = await db.from('owner_statements').insert({ owner_id: ag.owner_id, manager_id: ag.manager_id, period, property_ids: ids, totals: s.totals, lines: s.lines, status: 'draft' });
      if (!error) await task(ag.manager_id, `statement:${ag.owner_id}:${period}`, { title: `Review and send ${period} owner statement`, category: 'owner_report', due_on: day(new Date(now.getTime() + 5 * 864e5)) });
    }
  });
}
