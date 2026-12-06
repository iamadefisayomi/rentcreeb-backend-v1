import type { Router } from 'express';
import { z } from 'zod';
import { db } from '../../lib/supabase';
import { badRequest, notFound } from '../../lib/errors';
import { uuid } from '../../lib/common';
import { notify } from '../../services/notify';
import { audit, PERSON } from './shared';

/**
 * Admin oversight of everything users raise in the app:
 *  - Maintenance tickets (tenant repair requests, "MR-…" ticket numbers): list, timeline, admin notes, priority, nudges.
 *  - One inbox of every open issue across features (support, complaints, disputes, reports, escalations), each linking
 *    to the page that handles it. Every source is queried softly, so a missing table (migration not run) is skipped.
 */
const soft = <T>(p: PromiseLike<{ data: T | null; error: any }>, fb: T) => Promise.resolve(p).then((x) => (x.error ? fb : (x.data ?? fb)), () => fb);
const OPEN_MR = ['open', 'job_posted', 'in_progress'];
const name = (p: any) => (p ? [p.first_name, p.last_name].filter(Boolean).join(' ') || p.email || 'User' : null);

type Issue = { source: string; label: string; id: string; ref: string | null; title: string; status: string; urgent: boolean; createdAt: string; raisedBy: string | null; against: string | null; link: string; detail: Record<string, unknown> };
type Source = { key: string; label: string; table: string; build: (q: any) => any; map: (x: any) => Omit<Issue, 'source' | 'label' | 'raisedBy' | 'against'> & { raisedById?: string | null; againstId?: string | null } };

const SOURCES: Source[] = [
  { key: 'support', label: 'Support ticket', table: 'support_tickets', build: (q) => q.in('status', ['open', 'in_progress']),
    map: (x) => ({ id: x.id, ref: null, title: x.subject, status: x.awaiting === 'staff' ? 'needs reply' : x.status, urgent: x.priority === 'high' || x.kind === 'bug' && x.severity === 'high', createdAt: x.created_at, raisedById: x.user_id, link: `#/support/${x.id}`, detail: { kind: x.kind, category: x.category, message: x.message } }) },
  { key: 'complaint', label: 'Complaint', table: 'support_cases', build: (q) => q.in('status', ['open', 'assigned', 'investigating', 'awaiting_info', 'appealed']),
    map: (x) => ({ id: x.id, ref: x.ref, title: x.title, status: x.status, urgent: !!x.urgent, createdAt: x.created_at, raisedById: x.complainant_id, againstId: x.against_user_id, link: `#/tenant-cases?id=${x.id}`, detail: { category: x.category, description: x.description } }) },
  { key: 'maintenance', label: 'Maintenance ticket', table: 'maintenance_requests', build: (q) => q.in('status', OPEN_MR).or(`escalated_at.not.is.null,priority.eq.emergency,sla_due_at.lt.${new Date().toISOString()}`),
    map: (x) => ({ id: x.id, ref: x.ticket_no, title: `${x.category}: ${String(x.description ?? '').slice(0, 80)}`, status: x.escalated_at ? 'escalated' : x.sla_due_at && x.sla_due_at < new Date().toISOString() ? 'past SLA' : x.status, urgent: x.priority === 'emergency' || x.urgency === 'urgent', createdAt: x.created_at, raisedById: x.tenant_id, againstId: x.landlord_id, link: `#/maintenance/${x.id}`, detail: { priority: x.priority, description: x.description, slaDue: x.sla_due_at } }) },
  { key: 'report', label: 'Agent report', table: 'reports', build: (q) => q.in('status', ['open', 'investigating']),
    map: (x) => ({ id: x.id, ref: null, title: x.reason, status: x.status, urgent: false, createdAt: x.created_at, raisedById: x.reporter_id, againstId: x.agent_id, link: '#/reports', detail: { details: x.details } }) },
  { key: 'scam', label: 'Scam report', table: 'scam_alerts', build: (q) => q.eq('status', 'reported'),
    map: (x) => ({ id: x.id, ref: null, title: `${x.category}: ${x.reason}`, status: x.status, urgent: true, createdAt: x.created_at, raisedById: x.recipient_id, againstId: x.suspect_id, link: '#/scam', detail: {} }) },
  { key: 'job_dispute', label: 'Job dispute', table: 'job_disputes', build: (q) => q.in('status', ['open', 'responded', 'under_review', 'appealed']),
    map: (x) => ({ id: x.id, ref: null, title: `${String(x.category).replace(/_/g, ' ')}: ${String(x.description ?? '').slice(0, 80)}`, status: x.status, urgent: x.status === 'appealed', createdAt: x.created_at, raisedById: x.raised_by ?? x.opened_by ?? null, link: '#/artisan-queue?tab=disputes', detail: { jobId: x.job_id, description: x.description } }) },
  { key: 'warranty', label: 'Warranty escalation', table: 'warranty_claims', build: (q) => q.eq('status', 'escalated'),
    map: (x) => ({ id: x.id, ref: null, title: String(x.description ?? '').slice(0, 100), status: x.status, urgent: false, createdAt: x.created_at, raisedById: x.claimant_id, link: '#/artisan-queue?tab=disputes', detail: { description: x.description, artisanResponse: x.response } }) },
  { key: 'deposit', label: 'Deposit dispute', table: 'deposit_reconciliations', build: (q) => q.eq('status', 'disputed'),
    map: (x) => ({ id: x.id, ref: null, title: x.dispute_reason ?? 'Deposit deductions disputed', status: x.status, urgent: false, createdAt: x.updated_at ?? x.created_at, raisedById: x.tenant_id, againstId: x.landlord_id, link: '#/tenant-ops?tab=deposits', detail: { tenantResponse: x.tenant_response } }) },
  { key: 'challenge', label: 'Record challenge', table: 'record_challenges', build: (q) => q.eq('status', 'open'),
    map: (x) => ({ id: x.id, ref: null, title: x.reason, status: x.status, urgent: false, createdAt: x.created_at, raisedById: x.user_id, link: '#/tenant-cases?tab=challenges', detail: { recordType: x.record_type } }) },
  { key: 'commission', label: 'Commission dispute', table: 'commission_agreements', build: (q) => q.eq('status', 'disputed'),
    map: (x) => ({ id: x.id, ref: null, title: x.dispute_reason ?? 'Commission disputed', status: x.status, urgent: false, createdAt: x.updated_at ?? x.created_at, raisedById: x.disputed_by ?? x.payer_id ?? null, link: '#/agent-market?tab=commissions', detail: {} }) },
  { key: 'collaboration', label: 'Agent collaboration dispute', table: 'agent_collaborations', build: (q) => q.eq('status', 'disputed'),
    map: (x) => ({ id: x.id, ref: null, title: x.cancelled_reason ?? `${String(x.kind).replace(/_/g, ' ')} disputed`, status: x.status, urgent: false, createdAt: x.updated_at ?? x.created_at, raisedById: x.initiator_id, againstId: x.partner_id, link: '#/agent-market', detail: {} }) },
  { key: 'reservation', label: 'Reservation dispute', table: 'dev_reservations', build: (q) => q.eq('status', 'disputed'),
    map: (x) => ({ id: x.id, ref: null, title: x.cancel_reason ?? 'Unit reservation disputed', status: x.status, urgent: false, createdAt: x.updated_at ?? x.created_at, raisedById: x.buyer_id, link: '#/property-ops?tab=reservations', detail: {} }) },
  { key: 'dev_payment', label: 'Developer payment dispute', table: 'dev_buyer_payments', build: (q) => q.eq('status', 'disputed'),
    map: (x) => ({ id: x.id, ref: x.reference ?? null, title: x.note ?? 'Buyer payment disputed', status: x.status, urgent: false, createdAt: x.created_at, raisedById: x.buyer_id ?? null, link: '#/property-ops', detail: { amountKobo: x.amount_kobo } }) },
  { key: 'defect', label: 'New-build defect dispute', table: 'dev_defects', build: (q) => q.eq('status', 'disputed'),
    map: (x) => ({ id: x.id, ref: null, title: x.title ?? x.description ?? 'Defect disputed', status: x.status, urgent: false, createdAt: x.created_at, raisedById: x.reported_by ?? x.buyer_id ?? null, link: '#/property-ops', detail: { description: x.description } }) },
  { key: 'statement', label: 'Owner statement dispute', table: 'owner_statements', build: (q) => q.eq('status', 'disputed'),
    map: (x) => ({ id: x.id, ref: null, title: x.dispute_note ?? 'Owner statement disputed', status: x.status, urgent: false, createdAt: x.updated_at ?? x.created_at, raisedById: x.owner_id, againstId: x.manager_id, link: '#/property-ops', detail: {} }) },
  { key: 'rent', label: 'Rent payment dispute', table: 'rent_payments', build: (q) => q.eq('confirmation', 'disputed'),
    map: (x) => ({ id: x.id, ref: null, title: x.dispute_reason ?? 'Tenant says this rent record is wrong', status: 'disputed', urgent: false, createdAt: x.updated_at ?? x.created_at, raisedById: x.tenant_id ?? null, link: x.tenancy_id ? `#/tenancies/${x.tenancy_id}` : '#/tenancies', detail: { amountKobo: x.amount_kobo, dueDate: x.due_date } }) },
  { key: 'condition', label: 'Condition report dispute', table: 'condition_reports', build: (q) => q.eq('status', 'disputed'),
    map: (x) => ({ id: x.id, ref: null, title: x.dispute_note ?? 'Condition report disputed', status: x.status, urgent: false, createdAt: x.updated_at ?? x.created_at, raisedById: x.tenant_id ?? null, link: x.tenancy_id ? `#/tenancies/${x.tenancy_id}` : '#/tenancies', detail: { kind: x.kind } }) },
  { key: 'cotenancy', label: 'Co-tenancy report', table: 'co_tenancy_disputes', build: (q) => q.in('status', ['open', 'investigating']),
    map: (x) => ({ id: x.id, ref: x.ref, title: String(x.description ?? '').slice(0, 100), status: x.status, urgent: x.kind === 'safety', createdAt: x.created_at, raisedById: x.raised_by, againstId: x.against_user_id, link: '#/co-tenancy?tab=disputes', detail: { kind: x.kind } }) },
  { key: 'feedback', label: 'Low app rating', table: 'app_feedback', build: (q) => q.lte('rating', 2).gte('created_at', new Date(Date.now() - 30 * 864e5).toISOString()),
    map: (x) => ({ id: x.id, ref: null, title: x.comment || `${x.rating}★ rating`, status: `${x.rating}★`, urgent: false, createdAt: x.created_at, raisedById: x.user_id, link: '#/feedback', detail: { tags: x.tags } }) },
];
export const ISSUE_SOURCES = SOURCES.map((s) => ({ key: s.key, label: s.label }));

/** Read-only views of app activity that has no dedicated admin page. People columns are resolved to names. */
type Col = { key: string; label: string; type: 'user' | 'money' | 'date' | 'status' | 'text' };
const ACTIVITY: Record<string, { label: string; table: string; order: string; cols: Col[] }> = {
  shortlets: { label: 'Shortlet bookings', table: 'shortlet_bookings', order: 'created_at', cols: [
    { key: 'code', label: 'Code', type: 'text' }, { key: 'guest_id', label: 'Guest', type: 'user' }, { key: 'host_id', label: 'Host', type: 'user' }, { key: 'check_in', label: 'Check-in', type: 'text' },
    { key: 'nights', label: 'Nights', type: 'text' }, { key: 'total_kobo', label: 'Total', type: 'money' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'payment_status', label: 'Payment', type: 'status' },
    { key: 'payout_status', label: 'Payout', type: 'status' }, { key: 'created_at', label: 'Booked', type: 'date' }] },
  utilities: { label: 'Bill payments', table: 'utility_orders', order: 'created_at', cols: [
    { key: 'user_id', label: 'User', type: 'user' }, { key: 'category', label: 'Type', type: 'text' }, { key: 'provider_name', label: 'Provider', type: 'text' }, { key: 'customer_id', label: 'Meter / number', type: 'text' },
    { key: 'total_kobo', label: 'Total', type: 'money' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'error', label: 'Error', type: 'text' }, { key: 'created_at', label: 'When', type: 'date' }] },
  leases: { label: 'Lease agreements', table: 'lease_agreements', order: 'sent_at', cols: [
    { key: 'title', label: 'Lease', type: 'text' }, { key: 'landlord_id', label: 'Landlord', type: 'user' }, { key: 'tenant_id', label: 'Tenant', type: 'user' }, { key: 'status', label: 'Status', type: 'status' },
    { key: 'declined_reason', label: 'Declined because', type: 'text' }, { key: 'sent_at', label: 'Sent', type: 'date' }] },
  screening: { label: 'Tenant screening', table: 'screening_requests', order: 'created_at', cols: [
    { key: 'landlord_id', label: 'Landlord', type: 'user' }, { key: 'tenant_id', label: 'Tenant', type: 'user' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'created_at', label: 'Requested', type: 'date' }, { key: 'responded_at', label: 'Answered', type: 'date' }] },
  roommates: { label: 'Roommate requests', table: 'roommate_requests', order: 'created_at', cols: [
    { key: 'from_user', label: 'From', type: 'user' }, { key: 'to_user', label: 'To', type: 'user' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'created_at', label: 'When', type: 'date' }] },
  job_invoices: { label: 'Artisan invoices', table: 'job_invoices', order: 'created_at', cols: [
    { key: 'invoice_no', label: 'Invoice', type: 'text' }, { key: 'artisan_id', label: 'Artisan', type: 'user' }, { key: 'customer_id', label: 'Customer', type: 'user' }, { key: 'total_kobo', label: 'Total', type: 'money' },
    { key: 'paid_kobo', label: 'Paid', type: 'money' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'created_at', label: 'Issued', type: 'date' }] },
  business_docs: { label: 'Quotes & invoices', table: 'biz_documents', order: 'created_at', cols: [
    { key: 'kind', label: 'Type', type: 'text' }, { key: 'number', label: 'Number', type: 'text' }, { key: 'issuer_id', label: 'Issued by', type: 'user' }, { key: 'client_name', label: 'Client', type: 'text' },
    { key: 'total_kobo', label: 'Total', type: 'money' }, { key: 'paid_kobo', label: 'Paid', type: 'money' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'created_at', label: 'Created', type: 'date' }] },
};

export function mountOversight(r: Router) {
  r.get('/activity', async (req, res) => {
    const f = z.object({ kind: z.enum(Object.keys(ACTIVITY) as [string, ...string[]]).default('shortlets'), status: z.string().max(40).optional(), page: z.coerce.number().int().min(1).default(1) }).parse(req.query);
    const a = ACTIVITY[f.kind]; const per = 50;
    let q = db.from(a.table).select(['id', ...a.cols.map((c) => c.key)].join(', '), { count: 'exact' }).order(a.order, { ascending: false, nullsFirst: false }).range((f.page - 1) * per, f.page * per - 1);
    if (f.status) q = q.eq('status', f.status);
    const { data, count, error } = await q;
    const kinds = Object.entries(ACTIVITY).map(([key, v]) => ({ key, label: v.label }));
    if (error) return res.json({ kind: f.kind, kinds, cols: a.cols, rows: [], total: 0, page: f.page, per, unavailable: /does not exist|schema cache/i.test(error.message) ? 'This feature’s migration has not been run yet.' : error.message });
    const rows = (data ?? []) as any[];
    const ids = [...new Set(rows.flatMap((x) => a.cols.filter((c) => c.type === 'user').map((c) => x[c.key])).filter(Boolean))] as string[];
    const people = ids.length ? await soft(db.from('profiles').select(PERSON).in('id', ids), [] as any[]) : [];
    const out = rows.map((x) => Object.fromEntries([['id', x.id], ...a.cols.map((c) => [c.key, c.type === 'user' && x[c.key] ? { id: x[c.key], name: name(people.find((p: any) => p.id === x[c.key])) } : x[c.key]])]));
    res.json({ kind: f.kind, kinds, cols: a.cols, rows: out, total: count ?? 0, page: f.page, per });
  });

  // ───────── All issues ─────────
  r.get('/issues', async (req, res) => {
    const f = z.object({ source: z.string().max(30).optional(), urgent: z.enum(['true']).optional() }).parse(req.query);
    const picked = SOURCES.filter((s) => !f.source || s.key === f.source);
    const lists = await Promise.all(picked.map(async (s) => {
      const rows = await soft(s.build(db.from(s.table).select('*')).order('created_at', { ascending: false }).limit(200), null as any[] | null);
      return { s, rows };
    }));
    const missing = lists.filter((x) => x.rows === null).map((x) => x.s.table);
    let issues = lists.flatMap(({ s, rows }) => (rows ?? []).map((x) => { const m = s.map(x); return { ...m, source: s.key, label: s.label }; }));
    if (f.urgent) issues = issues.filter((i) => i.urgent);
    const ids = [...new Set(issues.flatMap((i) => [i.raisedById, i.againstId]).filter(Boolean))] as string[];
    const people = ids.length ? await soft(db.from('profiles').select(PERSON).in('id', ids.slice(0, 900)), [] as any[]) : [];
    const who = (id?: string | null) => (id ? { id, name: name(people.find((p: any) => p.id === id)) } : null);
    const out = issues.map(({ raisedById, againstId, ...i }) => ({ ...i, raisedBy: who(raisedById), against: who(againstId) }))
      .sort((a, b) => Number(b.urgent) - Number(a.urgent) || String(b.createdAt).localeCompare(String(a.createdAt)));
    const counts = Object.fromEntries(SOURCES.map((s) => [s.key, out.filter((i) => i.source === s.key).length]));
    res.json({ issues: out.slice(0, 600), total: out.length, counts, sources: ISSUE_SOURCES, skipped: missing });
  });

  // ───────── Maintenance tickets ─────────
  r.get('/maintenance', async (req, res) => {
    const f = z.object({ status: z.enum(['open', 'escalated', 'emergency', 'overdue', 'completed', 'cancelled', 'all']).default('open'), q: z.string().trim().max(80).optional(), page: z.coerce.number().int().min(1).default(1) }).parse(req.query);
    const per = 50;
    let q = db.from('maintenance_requests').select(`id, ticket_no, category, description, urgency, priority, status, created_at, sla_due_at, escalated_at, resolved_at, created_by, funding, funding_status,
      property:properties!maintenance_requests_property_id_fkey(id, title, area), tenant:profiles!maintenance_requests_tenant_id_fkey(${PERSON}), landlord:profiles!maintenance_requests_landlord_id_fkey(${PERSON})`, { count: 'exact' })
      .order('created_at', { ascending: false }).range((f.page - 1) * per, f.page * per - 1);
    if (f.status === 'open') q = q.in('status', OPEN_MR);
    else if (f.status === 'escalated') q = q.in('status', OPEN_MR).not('escalated_at', 'is', null);
    else if (f.status === 'emergency') q = q.in('status', OPEN_MR).in('priority', ['emergency', 'high']);
    else if (f.status === 'overdue') q = q.in('status', OPEN_MR).lt('sla_due_at', new Date().toISOString());
    else if (f.status === 'completed') q = q.eq('status', 'completed');
    else if (f.status === 'cancelled') q = q.in('status', ['cancelled', 'rejected']);
    if (f.q) { const t = `%${f.q.replace(/[%_,()]/g, ' ')}%`; q = q.or(`ticket_no.ilike.${t},category.ilike.${t},description.ilike.${t}`); }
    const { data, count, error } = await q;
    if (error) throw badRequest(error.message);
    const [open, overdue, escalated] = await Promise.all([
      db.from('maintenance_requests').select('id', { count: 'exact', head: true }).in('status', OPEN_MR),
      db.from('maintenance_requests').select('id', { count: 'exact', head: true }).in('status', OPEN_MR).lt('sla_due_at', new Date().toISOString()),
      db.from('maintenance_requests').select('id', { count: 'exact', head: true }).in('status', OPEN_MR).not('escalated_at', 'is', null),
    ]);
    res.json({ tickets: data ?? [], total: count ?? 0, page: f.page, per, counts: { open: open.count ?? 0, overdue: overdue.count ?? 0, escalated: escalated.count ?? 0 } });
  });
  r.get('/maintenance/:id', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { data: m, error } = await db.from('maintenance_requests').select(`*, property:properties!maintenance_requests_property_id_fkey(id, title, area, address),
      tenant:profiles!maintenance_requests_tenant_id_fkey(${PERSON}, phone), landlord:profiles!maintenance_requests_landlord_id_fkey(${PERSON}, phone)`).eq('id', id).maybeSingle();
    if (error) throw badRequest(error.message);
    if (!m) throw notFound('Ticket not found');
    const [media, events, jobs] = await Promise.all([
      soft(db.from('maintenance_media').select('url').eq('request_id', id), [] as any[]),
      soft(db.from('maintenance_events').select('id, kind, note, created_at, actor:profiles!maintenance_events_actor_id_fkey(first_name, last_name, role)').eq('request_id', id).order('created_at'), [] as any[]),
      soft(db.from('jobs').select('id, title, status, artisan_id, created_at, artisan:profiles!jobs_artisan_id_fkey(first_name, last_name)').eq('maintenance_request_id', id), [] as any[]),
    ]);
    res.json({ ticket: m, media: (media as any[]).map((x) => x.url), events, jobs });
  });
  /** Admin action on a ticket: internal note, priority change, or a nudge to the landlord (visible in their notifications). */
  r.post('/maintenance/:id/action', async (req, res) => {
    const b = z.object({ action: z.enum(['note', 'priority', 'nudge_landlord', 'notify_tenant']), note: z.string().trim().max(1000).optional(), priority: z.enum(['low', 'medium', 'high', 'emergency']).optional() }).parse(req.body);
    const id = uuid.parse(req.params.id);
    const { data: m } = await db.from('maintenance_requests').select('id, ticket_no, tenant_id, landlord_id, priority, status').eq('id', id).maybeSingle();
    if (!m) throw notFound('Ticket not found');
    if (b.action === 'note' && !b.note) throw badRequest('Write the note');
    if (b.action === 'priority') {
      if (!b.priority) throw badRequest('Choose a priority');
      await db.from('maintenance_requests').update({ priority: b.priority }).eq('id', id);
    }
    if (b.action === 'nudge_landlord') await notify(m.landlord_id, 'maintenance_update', `RentCreeb: please act on ${m.ticket_no}`, b.note || `Your tenant’s repair request ${m.ticket_no} needs attention.`, { requestId: m.id });
    if (b.action === 'notify_tenant') await notify(m.tenant_id, 'maintenance_update', `Update on ${m.ticket_no}`, b.note || 'RentCreeb is following up on your repair request.', { requestId: m.id });
    const kind = b.action === 'priority' ? 'priority_changed' : b.action === 'note' ? 'admin_note' : 'admin_followup';
    await db.from('maintenance_events').insert({ request_id: id, actor_id: req.user.id, kind, note: b.action === 'priority' ? `RentCreeb set priority to ${b.priority}${b.note ? `: ${b.note}` : ''}` : b.note ?? (b.action === 'nudge_landlord' ? 'RentCreeb reminded the landlord' : 'RentCreeb updated the tenant') });
    await audit(req, `maintenance.${b.action}`, 'maintenance_request', id, { priority: b.priority ?? null });
    res.json({ ok: true });
  });
}
