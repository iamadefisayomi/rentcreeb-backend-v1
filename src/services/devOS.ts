import { db } from '../lib/supabase';
import { forbidden, notFound } from '../lib/errors';
import { logger } from '../lib/logger';
import { notify } from './notify';
import { releaseEscrow } from './escrow';
import { getFees } from './fees';

/**
 * Developer OS (migration 054): project access (developer + organisation members limited to their projects), the
 * payment handlers for reservation fees (held in escrow until the sale) and instalments (remitted to the developer),
 * instalment allocation, plan maths and project finance. Collected cash, contract value and inventory value are
 * always reported separately.
 */
export const DEV_ROLES = ['owner', 'director', 'project_manager', 'sales_director', 'sales_manager', 'sales_rep', 'inventory', 'finance', 'marketing', 'legal', 'handover', 'customer_relations'] as const;
const CAN: Record<string, string[]> = {
  inventory: ['owner', 'director', 'project_manager', 'inventory', 'sales_director'],
  sales: ['owner', 'director', 'sales_director', 'sales_manager', 'sales_rep'],
  approve: ['owner', 'director', 'sales_director'],
  finance: ['owner', 'director', 'finance'],
  construction: ['owner', 'director', 'project_manager'],
  handover: ['owner', 'director', 'handover', 'project_manager', 'customer_relations'],
  marketing: ['owner', 'director', 'marketing', 'sales_director'],
  documents: ['owner', 'director', 'legal', 'project_manager'],
};
export type DevAbility = keyof typeof CAN;

export async function projectAccess(userId: string, projectId: string) {
  const { data: p } = await db.from('dev_projects').select('*').eq('id', projectId).maybeSingle();
  if (!p) return null;
  if (p.developer_id === userId) return { project: p, role: 'owner', approvalLimitKobo: Number.MAX_SAFE_INTEGER };
  const { data: m } = await db.from('team_members').select('org_role, project_ids, approval_limit_kobo, teams!inner(owner_id)').eq('user_id', userId).eq('status', 'active')
    .eq('teams.owner_id', p.developer_id).maybeSingle().then((x) => x, () => ({ data: null }));
  if (m && (!m.project_ids || m.project_ids.includes(projectId))) return { project: p, role: m.org_role ?? 'sales_rep', approvalLimitKobo: Number(m.approval_limit_kobo ?? 0) };
  return null;
}
export async function mustProject(userId: string, projectId: string, ability?: DevAbility) {
  const a = await projectAccess(userId, projectId);
  if (!a) throw notFound('Project not found');
  if (ability && !CAN[ability].includes(a.role)) throw forbidden(`Your role (${a.role.replace('_', ' ')}) can’t do this`, 'NO_PERMISSION');
  return a;
}

/** A plan must add up to the contract value exactly. */
export function validatePlan(contractKobo: number, plan: { label: string; dueOn: string; amountKobo: number }[]) {
  if (!plan.length) throw new Error('Add at least one payment');
  const total = plan.reduce((s, x) => s + x.amountKobo, 0);
  if (total !== contractKobo) throw new Error(`The plan adds up to ₦${(total / 100).toLocaleString('en-NG')}, not the contract value of ₦${(contractKobo / 100).toLocaleString('en-NG')}`);
  const sorted = [...plan].sort((a, b) => a.dueOn.localeCompare(b.dueOn));
  if (sorted.some((x) => !(x.amountKobo > 0))) throw new Error('Every payment must be more than zero');
  return sorted;
}
/** Builds a deposit + equal instalments + final plan from percentages. */
export function planFromPercents(contractKobo: number, o: { depositPct: number; finalPct: number; instalments: number; firstDue: string; everyMonths: number }) {
  const dep = Math.round((contractKobo * o.depositPct) / 100);
  const fin = Math.round((contractKobo * o.finalPct) / 100);
  const mid = contractKobo - dep - fin;
  const n = Math.max(0, o.instalments);
  const out: { label: string; dueOn: string; amountKobo: number }[] = [];
  const at = (k: number) => { const d = new Date(o.firstDue); d.setMonth(d.getMonth() + k * o.everyMonths); return d.toISOString().slice(0, 10); };
  if (dep) out.push({ label: `Deposit (${o.depositPct}%)`, dueOn: o.firstDue, amountKobo: dep });
  for (let i = 0; i < n; i++) out.push({ label: `Instalment ${i + 1} of ${n}`, dueOn: at(i + 1), amountKobo: i === n - 1 ? mid - Math.floor(mid / n) * (n - 1) : Math.floor(mid / n) });
  if (!n && mid) out.push({ label: 'Balance', dueOn: at(1), amountKobo: mid });
  if (fin) out.push({ label: `Final payment (${o.finalPct}%)`, dueOn: at(n + 1), amountKobo: fin });
  return out;
}
/** Allocates a confirmed amount to the oldest unpaid instalments (or the one named). Returns what was applied. */
export async function applyToInstalments(saleId: string, amountKobo: number, installmentId?: string | null) {
  const { data: ins } = await db.from('dev_installments').select('*').eq('sale_id', saleId).order('due_on').order('position');
  let left = amountKobo;
  const order = installmentId ? [...(ins ?? []).filter((i: any) => i.id === installmentId), ...(ins ?? []).filter((i: any) => i.id !== installmentId)] : ins ?? [];
  for (const i of order) {
    if (left <= 0) break;
    const owe = Number(i.amount_kobo) - Number(i.paid_kobo);
    if (owe <= 0 || i.status === 'waived') continue;
    const put = Math.min(owe, left); left -= put;
    const paid = Number(i.paid_kobo) + put;
    await db.from('dev_installments').update({ paid_kobo: paid, status: paid >= Number(i.amount_kobo) ? 'paid' : 'partially_paid' }).eq('id', i.id);
  }
  await refreshSaleStatus(saleId);
  return amountKobo - left;
}
export async function saleBalance(saleId: string) {
  const { data: ins } = await db.from('dev_installments').select('amount_kobo, paid_kobo, status, due_on').eq('sale_id', saleId);
  const t0 = new Date().toISOString().slice(0, 10);
  const due = (ins ?? []).filter((i: any) => i.status !== 'waived').reduce((s: number, i: any) => s + Number(i.amount_kobo), 0);
  const paid = (ins ?? []).reduce((s: number, i: any) => s + Number(i.paid_kobo), 0);
  const overdue = (ins ?? []).filter((i: any) => i.status !== 'paid' && i.status !== 'waived' && i.due_on < t0).reduce((s: number, i: any) => s + Number(i.amount_kobo) - Number(i.paid_kobo), 0);
  return { planKobo: due, paidKobo: paid, outstandingKobo: Math.max(0, due - paid), overdueKobo: overdue };
}
async function refreshSaleStatus(saleId: string) {
  const b = await saleBalance(saleId);
  const { data: s } = await db.from('dev_sales').select('id, unit_id, status, handover_status').eq('id', saleId).maybeSingle();
  if (!s) return;
  if (b.planKobo > 0 && b.outstandingKobo === 0 && s.status === 'active') await db.from('dev_units').update({ status: 'sold' }).eq('id', s.unit_id).in('status', ['reserved', 'offer', 'contract_pending']);
}

// ───────── Payment handlers (called from the payment processor after Paystack verification) ─────────
export async function onDevReservationPaid(p: { id: string; user_id: string; amount_kobo: number; dev_reservation_id?: string | null }) {
  if (!p.dev_reservation_id) { logger.error({ payment: p.id }, 'DEV RESERVATION PAYMENT WITHOUT RESERVATION'); return; }
  const { data: r } = await db.from('dev_reservations').select('*, dev_projects(developer_id, name)').eq('id', p.dev_reservation_id).maybeSingle();
  if (!r) return;
  const { data: dup } = await db.from('dev_buyer_payments').select('id').eq('payment_id', p.id).maybeSingle();
  if (dup) return;
  // Held, not paid out: released to the developer when the reservation becomes a sale, refundable per the stated policy.
  const { data: e } = await db.from('escrows').insert({ kind: 'dev_reservation', payment_id: p.id, payer_id: p.user_id, payee_id: (r as any).dev_projects.developer_id, amount_kobo: p.amount_kobo, fee_kobo: 0 }).select('id').single();
  await db.from('dev_buyer_payments').insert({ reservation_id: r.id, amount_kobo: p.amount_kobo, source: 'rentcreeb', status: 'confirmed', payment_id: p.id, confirmed_at: new Date().toISOString(), note: e ? `escrow:${e.id}` : null });
  const live = ['awaiting_payment', 'pending_approval'].includes(r.status);
  if (live) await db.from('dev_reservations').update({ status: 'reserved', payment_id: p.id, updated_at: new Date().toISOString() }).eq('id', r.id);
  else logger.warn({ reservation: r.id, status: r.status }, 'reservation fee paid after the reservation closed: held for refund');
  void notify((r as any).dev_projects.developer_id, 'payment_success', 'Reservation fee paid', `${r.buyer_name} paid ₦${(Number(p.amount_kobo) / 100).toLocaleString('en-NG')} for a unit in ${(r as any).dev_projects.name}. Held until the sale is confirmed.`, { reservationId: r.id });
  void notify(p.user_id, 'payment_success', live ? 'Unit reserved' : 'Payment received', live ? 'Your reservation fee is held by RentCreeb until your purchase contract is confirmed.' : 'This reservation had already closed; RentCreeb will refund you.', { reservationId: r.id });
}
export async function onDevInstallmentPaid(p: { id: string; user_id: string; amount_kobo: number; dev_installment_id?: string | null }) {
  if (!p.dev_installment_id) { logger.error({ payment: p.id }, 'DEV INSTALMENT PAYMENT WITHOUT INSTALMENT'); return; }
  const { data: i } = await db.from('dev_installments').select('*, dev_sales(id, project_id, buyer_id, buyer_name, dev_projects(developer_id, name))').eq('id', p.dev_installment_id).maybeSingle();
  if (!i) return;
  const sale = (i as any).dev_sales;
  const { error } = await db.from('dev_buyer_payments').insert({ sale_id: sale.id, installment_id: i.id, amount_kobo: p.amount_kobo, source: 'rentcreeb', status: 'confirmed', payment_id: p.id, confirmed_at: new Date().toISOString() });
  if (error) return; // duplicate webhook (unique payment_id)
  await applyToInstalments(sale.id, Number(p.amount_kobo), i.id);
  // Collect and remit: credited to the developer's wallet under a reference that can only be credited once.
  const fee = Math.round((Number(p.amount_kobo) * (await getFees()).developerPct) / 100);
  await db.rpc('wallet_credit', { p_user: sale.dev_projects.developer_id, p_amount: Number(p.amount_kobo) - fee, p_kind: 'property_sale', p_desc: `Buyer payment: ${sale.dev_projects.name}`, p_ref: `devpay:${p.id}` });
  void notify(sale.dev_projects.developer_id, 'payment_success', 'Buyer payment received', `${sale.buyer_name} paid ₦${(Number(p.amount_kobo) / 100).toLocaleString('en-NG')} (${i.label}).`, { saleId: sale.id });
  void notify(p.user_id, 'payment_success', 'Payment received', `${i.label}: receipt in your purchase.`, { saleId: sale.id });
}
/** Reservation converted to a sale: the held fee is released to the developer and counted toward the price. */
export async function releaseReservationFee(reservationId: string, saleId: string) {
  const { data: bp } = await db.from('dev_buyer_payments').select('*').eq('reservation_id', reservationId).eq('status', 'confirmed').eq('source', 'rentcreeb');
  let applied = 0;
  for (const x of bp ?? []) {
    const escrowId = String(x.note ?? '').startsWith('escrow:') ? String(x.note).slice(7) : null;
    if (escrowId) await releaseEscrow(escrowId);
    await db.from('dev_buyer_payments').update({ sale_id: saleId }).eq('id', x.id);
    applied += Number(x.amount_kobo);
  }
  if (applied) await applyToInstalments(saleId, applied);
  return applied;
}

/** Project finance: inventory value, signed contracts, cash collected, receivables, refund liabilities, costs. */
export async function projectFinance(projectId: string) {
  const [{ data: units }, { data: sales }, { data: exp }, { data: resv }] = await Promise.all([
    db.from('dev_units').select('price_kobo, status').eq('project_id', projectId),
    db.from('dev_sales').select('id, contract_value_kobo, status').eq('project_id', projectId).neq('status', 'cancelled'),
    db.from('dev_project_expenses').select('amount_kobo, committed, paid, category').eq('project_id', projectId),
    db.from('dev_reservations').select('id, status').eq('project_id', projectId),
  ]);
  const saleIds = (sales ?? []).filter((s: any) => ['active', 'completed', 'contract_pending', 'approved'].includes(s.status)).map((s: any) => s.id);
  const { data: pays } = saleIds.length ? await db.from('dev_buyer_payments').select('amount_kobo, status').in('sale_id', saleIds).eq('status', 'confirmed') : { data: [] as any[] };
  const resIds = (resv ?? []).filter((r: any) => ['reserved', 'expired', 'cancelled', 'disputed'].includes(r.status)).map((r: any) => r.id);
  const { data: held } = resIds.length ? await db.from('dev_buyer_payments').select('amount_kobo').in('reservation_id', resIds).is('sale_id', null).eq('status', 'confirmed') : { data: [] as any[] };
  const sum = (rows: any[] | null, k = 'amount_kobo') => (rows ?? []).reduce((s: number, r: any) => s + Number(r[k] ?? 0), 0);
  const contracted = sum((sales ?? []).filter((s: any) => ['active', 'completed'].includes(s.status)), 'contract_value_kobo');
  const collected = sum(pays);
  const costs = sum((exp ?? []).filter((e: any) => e.paid)); const committed = sum((exp ?? []).filter((e: any) => e.committed && !e.paid));
  return {
    inventoryValueKobo: sum((units ?? []).filter((u: any) => ['available', 'draft'].includes(u.status)), 'price_kobo'),
    contractedKobo: contracted, cashCollectedKobo: collected, receivablesKobo: Math.max(0, contracted - collected), reservationFeesHeldKobo: sum(held),
    costsPaidKobo: costs, costsCommittedKobo: committed, grossMarginEstimateKobo: contracted - costs - committed,
    note: 'Contract value is not cash. Inventory value is at asking price. Reservation fees are held until a sale is confirmed and may be refundable.',
  };
}
