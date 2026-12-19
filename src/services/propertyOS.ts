import { db } from '../lib/supabase';
import { forbidden, notFound } from '../lib/errors';
import { notify } from './notify';
import { getFees } from './fees';

/**
 * Property OS (migration 054): the authorisation engine shared by landlords, managers and agents, plus the money maths
 * (management fees, remittance, owner statements, NOI) and portfolio KPIs. Owners always keep the powers no grant can
 * give away: ownership, payout details, legal status, and (unless delegated) rent changes and large spending.
 */
export const PERMS = ['property', 'listings', 'tenants', 'rent_view', 'rent_collect', 'maintenance', 'finance', 'leases', 'inspections', 'team'] as const;
export type Perm = typeof PERMS[number];
export const ROLE_DEFAULTS: Record<string, Perm[]> = {
  manager: ['property', 'listings', 'tenants', 'rent_view', 'maintenance', 'leases', 'inspections'],
  agent: ['listings', 'inspections'],
  finance: ['rent_view', 'finance'],
  co_owner: [...PERMS],
};
/** Never grantable, whatever the authorisation says. */
export const OWNER_ONLY = ['change_ownership', 'payout_details', 'legal_status', 'transfer_authorisation'] as const;

const today = () => new Date().toISOString().slice(0, 10);
const live = (a: any) => a.status === 'active' && (!a.expires_on || a.expires_on >= today()) && (!a.starts_on || a.starts_on <= today());

export type Access = { property: any; isOwner: boolean; role: 'owner' | 'team' | 'manager' | 'agent' | 'finance' | 'co_owner'; perms: Set<string>; spendingLimitKobo: number; auth: any | null };

/** What `userId` may do on a property. Owner and the owner's team via teams; everyone else via a live authorisation. */
export async function propertyAccess(userId: string, propertyId: string): Promise<Access | null> {
  const { data: p } = await db.from('properties').select('*').eq('id', propertyId).maybeSingle();
  if (!p) return null;
  if (p.owner_id === userId) return { property: p, isOwner: true, role: 'owner', perms: new Set(PERMS), spendingLimitKobo: Number.MAX_SAFE_INTEGER, auth: null };
  const { data: auths } = await db.from('property_authorizations').select('*').eq('property_id', propertyId).eq('grantee_id', userId).in('status', ['active']).then((x) => x, () => ({ data: [] as any[] }));
  const a = (auths ?? []).find(live);
  if (a) return { property: p, isOwner: false, role: a.role, perms: new Set(a.permissions ?? []), spendingLimitKobo: Number(a.spending_limit_kobo ?? 0), auth: a };
  // A member of the owner's (or of an authorised manager's) organisation, limited to their assigned properties.
  const { data: m } = await db.from('team_members').select('permissions, property_ids, approval_limit_kobo, teams!inner(owner_id)').eq('user_id', userId).eq('status', 'active')
    .eq('teams.owner_id', p.owner_id).maybeSingle().then((x) => x, () => ({ data: null }));
  if (m && (!m.property_ids || m.property_ids.includes(propertyId))) {
    const map: Record<string, Perm[]> = { listings: ['listings', 'property'], tenancies: ['tenants', 'leases'], finance: ['rent_view', 'finance'], jobs: ['maintenance'], bookings: ['inspections'] };
    const perms = new Set<string>((m.permissions ?? []).flatMap((x: string) => map[x] ?? []));
    return { property: p, isOwner: false, role: 'team', perms, spendingLimitKobo: Number(m.approval_limit_kobo ?? 0), auth: null };
  }
  return null;
}
export async function mustAccess(userId: string, propertyId: string, perm?: Perm) {
  const a = await propertyAccess(userId, propertyId);
  if (!a) throw notFound('Property not found');
  if (perm && !a.perms.has(perm)) throw forbidden(`You don’t have the “${perm.replace('_', ' ')}” permission on this property`, 'NO_PERMISSION');
  return a;
}
/** Properties a user can work on: owned, authorised (live), with an optional permission filter. */
export async function workspacePropertyIds(userId: string, perm?: Perm): Promise<{ owned: string[]; managed: string[] }> {
  const [{ data: own }, { data: auths }] = await Promise.all([
    db.from('properties').select('id').eq('owner_id', userId).neq('status', 'archived'),
    db.from('property_authorizations').select('property_id, permissions, status, starts_on, expires_on').eq('grantee_id', userId).eq('status', 'active').then((x) => x, () => ({ data: [] as any[] })),
  ]);
  const managed = (auths ?? []).filter(live).filter((a: any) => !perm || (a.permissions ?? []).includes(perm)).map((a: any) => a.property_id);
  return { owned: (own ?? []).map((x: any) => x.id), managed: [...new Set(managed)] as string[] };
}
export async function audit(propertyId: string | null, actorId: string, action: string, details: Record<string, unknown> = {}, projectId?: string) {
  await db.from('property_audit_logs').insert({ property_id: propertyId, project_id: projectId ?? null, actor_id: actorId, action, details }).then(() => null, () => null);
}

// ───────── Management fees and rent remittance (collect-and-remit) ─────────
export function managementFee(ag: { fee_type: string; fee_value: number | string } | null, x: { collectedKobo: number; dueKobo?: number; occupiedUnits?: number; months?: number }) {
  if (!ag) return 0;
  const v = Number(ag.fee_value ?? 0);
  switch (ag.fee_type) {
    case 'pct_collected': return Math.round((x.collectedKobo * v) / 100);
    case 'pct_due': return Math.round(((x.dueKobo ?? x.collectedKobo) * v) / 100);
    case 'fixed_monthly': return Math.round(v * (x.months ?? 1));
    case 'fixed_annual': return Math.round((v / 12) * (x.months ?? 1));
    case 'per_unit': return Math.round(v * (x.occupiedUnits ?? 0) * (x.months ?? 1));
    default: return 0;
  }
}
/**
 * Rent paid through RentCreeb: credited to the property's OWNER. When a manager with an active agreement collects rent
 * for that owner, the percentage-based fee is credited to the manager and the rest to the owner, each under its own
 * idempotent reference. Fixed / per-unit fees are settled through the monthly owner statement instead.
 * RentCreeb's own rent collection fee, when set above 0%, comes off the gross before the owner is credited.
 */
export async function remitRent(rp: { id: string }, t: { landlord_id: string; property_id: string; id: string }, paidKobo: number) {
  const { data: p } = await db.from('properties').select('owner_id, title').eq('id', t.property_id).maybeSingle();
  const ownerId = p?.owner_id ?? t.landlord_id;
  let fee = 0; let managerId: string | null = null;
  const { data: auth } = await db.from('property_authorizations').select('grantee_id, permissions, agreement_id, status, starts_on, expires_on, management_agreements(fee_type, fee_value, status, rent_collection)')
    .eq('property_id', t.property_id).eq('role', 'manager').eq('status', 'active').limit(1).maybeSingle().then((x) => x, () => ({ data: null }));
  const ag = (auth as any)?.management_agreements;
  if (auth && live(auth) && (auth.permissions ?? []).includes('rent_collect') && ag?.status === 'active' && ag.rent_collection && ['pct_collected', 'pct_due'].includes(ag.fee_type)) {
    managerId = auth.grantee_id; fee = Math.min(paidKobo, managementFee(ag, { collectedKobo: paidKobo }));
  }
  // RentCreeb's rent collection fee (Admin → Fees & commissions; 0% unless switched on). Recorded as
  // amount − owner_credit − manager_fee on the rent payment, so no extra column is needed.
  const rcPct = (await getFees()).rentCollectionPct;
  const rcFee = rcPct > 0 ? Math.min(paidKobo - fee, Math.round((paidKobo * rcPct) / 100)) : 0;
  const ownerNet = paidKobo - fee - rcFee;
  if (ownerNet > 0) await db.rpc('wallet_credit', { p_user: ownerId, p_amount: ownerNet, p_kind: 'rent', p_desc: `Rent payment${p?.title ? `: ${p.title}` : ''}`, p_ref: `rent:${rp.id}` });
  if (managerId && fee > 0) await db.rpc('wallet_credit', { p_user: managerId, p_amount: fee, p_kind: 'management_fee', p_desc: `Management fee${p?.title ? `: ${p.title}` : ''}`, p_ref: `rentfee:${rp.id}` });
  await db.from('rent_payments').update({ owner_credit_kobo: ownerNet, manager_fee_kobo: fee || null }).eq('id', rp.id).then(() => null, () => null);
  if (managerId && ownerId !== t.landlord_id) void notify(ownerId, 'rent_paid', 'Rent received', `₦${(ownerNet / 100).toLocaleString('en-NG')} credited after your manager’s fee.`, { tenancyId: t.id });
  return { ownerId, ownerNet, managerId, fee, rentcreebFee: rcFee };
}

// ───────── Owner statements, NOI and KPIs ─────────
export const monthBounds = (period: string) => { const [y, m] = period.split('-').map(Number); const from = new Date(Date.UTC(y, m - 1, 1)); const to = new Date(Date.UTC(y, m, 1)); return { from: from.toISOString(), to: to.toISOString(), fromDay: from.toISOString().slice(0, 10), toDay: to.toISOString().slice(0, 10) }; };
export function statementTotals(x: { rentDueKobo: number; rentCollectedKobo: number; otherIncomeKobo: number; operatingExpensesKobo: number; otherExpensesKobo: number; managementFeeKobo: number; agentCommissionKobo: number; openingKobo?: number }) {
  const net = x.rentCollectedKobo + x.otherIncomeKobo - x.operatingExpensesKobo - x.otherExpensesKobo - x.managementFeeKobo - x.agentCommissionKobo;
  return { ...x, outstandingKobo: Math.max(0, x.rentDueKobo - x.rentCollectedKobo), netPayableKobo: net, closingKobo: (x.openingKobo ?? 0) + net,
    note: 'Collected money only. Rent that is still outstanding is not counted as income.' };
}
/** Net operating income: operating income less operating expenses. Capital, financing and tax are shown separately. */
export function noi(x: { income: number; operating: number; capital: number; financing: number; tax: number }) {
  return { noiKobo: x.income - x.operating, capitalKobo: x.capital, financingKobo: x.financing, taxKobo: x.tax, cashFlowKobo: x.income - x.operating - x.capital - x.financing - x.tax };
}
export async function buildStatement(propertyIds: string[], period: string, ag: any | null) {
  const { fromDay, toDay, from, to } = monthBounds(period);
  if (!propertyIds.length) return { totals: statementTotals({ rentDueKobo: 0, rentCollectedKobo: 0, otherIncomeKobo: 0, operatingExpensesKobo: 0, otherExpensesKobo: 0, managementFeeKobo: 0, agentCommissionKobo: 0 }), lines: [] };
  const { data: ts } = await db.from('tenancies').select('id, property_id').in('property_id', propertyIds);
  const tids = (ts ?? []).map((t: any) => t.id);
  const [{ data: due }, { data: paid }, { data: exp }, { data: inc }, { data: units }] = await Promise.all([
    tids.length ? db.from('rent_payments').select('amount_kobo, tenancy_id').in('tenancy_id', tids).gte('due_date', fromDay).lt('due_date', toDay) : Promise.resolve({ data: [] as any[] }),
    tids.length ? db.from('rent_payments').select('amount_kobo, tenancy_id, method, confirmation, manager_fee_kobo').in('tenancy_id', tids).eq('status', 'paid').gte('paid_at', from).lt('paid_at', to) : Promise.resolve({ data: [] as any[] }),
    db.from('property_expenses').select('property_id, category, classification, amount_kobo, status, description').in('property_id', propertyIds).in('status', ['recorded', 'approved']).gte('incurred_on', fromDay).lt('incurred_on', toDay).then((x) => x, () => ({ data: [] as any[] })),
    db.from('property_income').select('property_id, kind, amount_kobo').in('property_id', propertyIds).gte('received_on', fromDay).lt('received_on', toDay).then((x) => x, () => ({ data: [] as any[] })),
    db.from('units').select('status, property_id').in('property_id', propertyIds),
  ]);
  const sum = (rows: any[] | null, f: (r: any) => boolean = () => true) => (rows ?? []).filter(f).reduce((s, r) => s + Number(r.amount_kobo), 0);
  const collected = sum(paid, (r) => r.confirmation !== 'disputed');
  const occupied = (units ?? []).filter((u: any) => u.status === 'occupied').length;
  const pctFeeAlreadyTaken = (paid ?? []).reduce((s: number, r: any) => s + Number(r.manager_fee_kobo ?? 0), 0);
  const fee = ag ? (['pct_collected', 'pct_due'].includes(ag.fee_type) ? Math.max(pctFeeAlreadyTaken, managementFee(ag, { collectedKobo: collected, dueKobo: sum(due) })) : managementFee(ag, { collectedKobo: collected, occupiedUnits: occupied, months: 1 })) : 0;
  const totals = statementTotals({
    rentDueKobo: sum(due), rentCollectedKobo: collected, otherIncomeKobo: sum(inc),
    operatingExpensesKobo: sum(exp, (e) => e.classification === 'operating' && !['management_fee', 'agent_commission'].includes(e.category)),
    otherExpensesKobo: sum(exp, (e) => e.classification !== 'operating'), managementFeeKobo: fee, agentCommissionKobo: sum(exp, (e) => e.category === 'agent_commission'),
  });
  const lines = [
    ...(paid ?? []).map((r: any) => ({ kind: 'rent', amountKobo: Number(r.amount_kobo), note: r.method === 'paystack' ? 'Paid through RentCreeb' : `Recorded (${r.method}${r.confirmation === 'tenant_confirmed' ? ', tenant confirmed' : r.confirmation === 'unconfirmed' ? ', not yet confirmed by tenant' : ''})` })),
    ...(exp ?? []).map((e: any) => ({ kind: 'expense', category: e.category, classification: e.classification, amountKobo: -Number(e.amount_kobo), note: e.description ?? '' })),
    ...(inc ?? []).map((i: any) => ({ kind: 'income', category: i.kind, amountKobo: Number(i.amount_kobo) })),
  ];
  return { totals, lines };
}
export async function portfolioKpis(propertyIds: string[], months = 12) {
  if (!propertyIds.length) return null;
  const since = new Date(); since.setMonth(since.getMonth() - months);
  const sinceDay = since.toISOString().slice(0, 10); const t0 = today();
  const [{ data: units }, { data: ts }] = await Promise.all([
    db.from('units').select('id, status, vacant_since, property_id').in('property_id', propertyIds),
    db.from('tenancies').select('id, status, property_id, lease_end, rent_kobo').in('property_id', propertyIds),
  ]);
  const tids = (ts ?? []).map((t: any) => t.id);
  const [{ data: rps }, { data: exps }, { data: ren }] = await Promise.all([
    tids.length ? db.from('rent_payments').select('amount_kobo, status, due_date, paid_at').in('tenancy_id', tids).gte('due_date', sinceDay).lte('due_date', t0) : Promise.resolve({ data: [] as any[] }),
    db.from('property_expenses').select('amount_kobo, category, classification, property_id').in('property_id', propertyIds).in('status', ['recorded', 'approved']).gte('incurred_on', sinceDay).then((x) => x, () => ({ data: [] as any[] })),
    tids.length ? db.from('lease_renewals').select('status').in('tenancy_id', tids).gte('created_at', since.toISOString()) : Promise.resolve({ data: [] as any[] }),
  ]);
  const total = (units ?? []).filter((u: any) => u.status !== 'unavailable').length;
  const occ = (units ?? []).filter((u: any) => u.status === 'occupied').length;
  const vac = (units ?? []).filter((u: any) => u.status === 'vacant' && u.vacant_since);
  const due = (rps ?? []).reduce((s: number, r: any) => s + Number(r.amount_kobo), 0);
  const got = (rps ?? []).filter((r: any) => r.status === 'paid').reduce((s: number, r: any) => s + Number(r.amount_kobo), 0);
  const opEx = (exps ?? []).filter((e: any) => e.classification === 'operating').reduce((s: number, e: any) => s + Number(e.amount_kobo), 0);
  const maint = (exps ?? []).filter((e: any) => ['maintenance', 'repairs'].includes(e.category)).reduce((s: number, e: any) => s + Number(e.amount_kobo), 0);
  const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : null);
  return {
    windowMonths: months, units: total, occupiedUnits: occ, occupancyRate: pct(occ, total),
    avgVacancyDays: vac.length ? Math.round(vac.reduce((s: number, u: any) => s + (Date.parse(t0) - Date.parse(u.vacant_since)) / 864e5, 0) / vac.length) : null,
    rentDueKobo: due, rentCollectedKobo: got, collectionRate: pct(got, due), arrearsRate: pct(due - got, due),
    operatingExpensesKobo: opEx, noiKobo: got - opEx, maintenancePerUnitKobo: total ? Math.round(maint / total) : null,
    renewalRate: pct((ren ?? []).filter((r: any) => r.status === 'accepted').length, (ren ?? []).filter((r: any) => r.status !== 'pending').length),
    note: 'Long-term rentals only. Shortlet occupancy is reported separately. Income counts money collected, not rent due.',
  };
}
/** Indicative asking-rent range from live comparable listings. Not a valuation; asking prices aren't completed rents. */
export async function marketRange(f: { area?: string; type?: string; bedrooms?: number; period?: string }) {
  let q = db.from('properties').select('price_kobo, price_period, bedrooms, created_at').eq('status', 'approved').eq('price_period', f.period ?? 'year').limit(400);
  if (f.area) q = q.ilike('area', `%${f.area.replace(/[%_,()]/g, ' ')}%`);
  if (f.type) q = q.eq('property_type', f.type);
  if (f.bedrooms != null) q = q.eq('bedrooms', f.bedrooms);
  const { data } = await q;
  const xs = (data ?? []).map((p: any) => Number(p.price_kobo)).filter((n) => n > 0).sort((a, b) => a - b);
  const at = (p: number) => xs[Math.min(xs.length - 1, Math.max(0, Math.floor(p * (xs.length - 1))))];
  return { comparables: xs.length, lowKobo: xs.length ? at(0.25) : null, medianKobo: xs.length ? at(0.5) : null, highKobo: xs.length ? at(0.75) : null,
    confidence: xs.length >= 15 ? 'good' : xs.length >= 5 ? 'fair' : 'low',
    note: 'Based on advertised asking prices of live listings, not completed rents. A guide, not a formal valuation.' };
}
