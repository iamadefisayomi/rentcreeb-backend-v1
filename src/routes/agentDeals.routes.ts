import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { db, unwrap } from '../lib/supabase';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { kobo, uuid } from '../lib/common';
import { authenticate, requireVerified } from '../middleware/auth';
import { moneyLimit } from '../middleware/moneyLimit';
import { isWebUrl } from '../lib/webAuth';
import { signPrivateUrl } from '../lib/bunny';
import { createPayment } from '../services/payments';
import { notify } from '../services/notify';
import { teamAccess } from '../services/teams';
import { AGENT_LEVEL_LABEL, agentGate, agentPlan, agentStats, availability, commissionTotal, computeAgentLevel, needAgentFeature, refreshAgentLevel, splitAmounts } from '../services/agentOS';
import { refundCommission, releaseCommission } from '../services/agentCommission';
import { canEditProperty, getLead, inventoryOwners, myAgent } from './agentOS.routes';

/**
 * Agent OS (migration 052), part 2, mounted at /agent: offers (owner accepts in the app, or the agent uploads proof),
 * deals (transactions) with documents and completion, commissions (agreement + splits every party accepts; collected
 * by RentCreeb and split on completion, or recorded as privately paid with evidence), collaboration agreements,
 * agency workspace, developer sales partners, earnings, analytics and the dashboard summary.
 */
const r = Router();
const LISTER = ['agent', 'landlord', 'estate_manager'];
const U: RequestHandler[] = [authenticate];
const A: RequestHandler[] = [authenticate, (req, _res, next) => { if (!LISTER.includes(req.user.role)) throw forbidden('This is for agents, landlords and property managers'); next(); }];
const name = (p: any) => [p?.first_name, p?.last_name].filter(Boolean).join(' ') || 'RentCreeb user';
const naira = (k: number) => `₦${(Number(k) / 100).toLocaleString('en-NG')}`;
async function gate(req: any) { const g = agentGate(req.user, await myAgent(req.user.id), { identity: true }); if (!g.ok) throw forbidden(g.message, g.code); }

// ───────── Offers ─────────
/** Who may put an offer on a property: its owner/listing agent/agency, or an agent with an accepted collaboration on it. */
async function canOfferOn(userId: string, p: any) {
  if (await canEditProperty(userId, p)) return true;
  if (await teamAccess(userId, p.owner_id, 'offers')) return true;
  const { data } = await db.from('agent_collaborations').select('id').eq('property_id', p.id).eq('status', 'accepted').or(`initiator_id.eq.${userId},partner_id.eq.${userId}`).limit(1);
  return !!data?.length;
}
const OFFER_KIND = z.enum(['rent', 'purchase', 'lease', 'land', 'commercial_lease', 'off_plan', 'renewal']);
r.post('/offers', ...A, async (req, res) => {
  await gate(req);
  const b = z.object({ propertyId: uuid, leadId: uuid.optional(), customerId: uuid.optional(), customerName: z.string().max(120).optional(), kind: OFFER_KIND, amountKobo: kobo,
    paymentTerms: z.string().max(1000).optional(), proposedDate: z.coerce.date().optional(), expiresInDays: z.number().int().min(1).max(60).default(7), conditions: z.string().max(2000).optional(),
    notes: z.string().max(1000).optional(), documents: z.array(z.string().max(500)).max(10).default([]) }).parse(req.body);
  const { data: p } = await db.from('properties').select('id, owner_id, listing_agent_id, title, market_state, status').eq('id', b.propertyId).maybeSingle();
  if (!p || !(await canOfferOn(req.user.id, p))) throw forbidden('You can make offers only on your inventory or properties you collaborate on');
  if (['rented', 'sold', 'unavailable'].includes(p.market_state)) throw badRequest('This property is no longer available', 'NOT_AVAILABLE');
  let customerId = b.customerId ?? null; let customerName = b.customerName ?? null;
  if (b.leadId) { const l = await getLead(b.leadId, req.user.id); customerId = customerId ?? l.customer_id; customerName = customerName ?? l.name; }
  const o = unwrap(await db.from('property_offers').insert({ property_id: p.id, agent_id: req.user.id, owner_id: p.owner_id, lead_id: b.leadId ?? null, customer_id: customerId, customer_name: customerName, kind: b.kind,
    amount_kobo: b.amountKobo, payment_terms: b.paymentTerms ?? null, proposed_date: b.proposedDate?.toISOString().slice(0, 10) ?? null, expires_at: new Date(Date.now() + b.expiresInDays * 864e5).toISOString(),
    conditions: b.conditions ?? null, notes: b.notes ?? null, documents: b.documents }).select().single());
  await db.from('offer_events').insert({ offer_id: o.id, actor_id: req.user.id, kind: 'submitted', amount_kobo: b.amountKobo });
  if (b.leadId) { await db.from('agent_leads').update({ stage: 'negotiation', updated_at: new Date().toISOString() }).eq('id', b.leadId).not('stage', 'in', '(won,lost)'); await db.from('lead_events').insert({ lead_id: b.leadId, actor_id: req.user.id, kind: 'offer', body: `Offer ${naira(b.amountKobo)} on ${p.title}` }); }
  if (p.owner_id !== req.user.id) void notify(p.owner_id, 'offer', 'Offer awaiting your response', `${p.title}: ${naira(b.amountKobo)}. Only you can accept it.`, { offerId: o.id });
  res.status(201).json({ offer: o, ownerOnPlatform: p.owner_id !== req.user.id, note: p.owner_id === req.user.id ? 'This is your own listing, so the landlord or seller isn’t on RentCreeb: upload their signed acceptance to accept it.' : 'Sent to the owner for a decision.' });
});
r.get('/offers', ...U, async (req, res) => {
  const { data, error } = await db.from('property_offers').select('*, properties(id, title, area, owner_id), agent:profiles!property_offers_agent_id_fkey(id, first_name, last_name, avatar_url)')
    .or(`agent_id.eq.${req.user.id},owner_id.eq.${req.user.id},customer_id.eq.${req.user.id}`).order('created_at', { ascending: false }).limit(300);
  res.json({ offers: error ? [] : (data ?? []).map((o: any) => ({ ...o, role: o.owner_id === req.user.id && o.agent_id !== req.user.id ? 'owner' : o.agent_id === req.user.id ? 'agent' : 'customer', agent: { id: o.agent?.id, name: name(o.agent), avatarUrl: o.agent?.avatar_url } })) });
});
async function offerFor(id: string, userId: string) {
  const { data: o } = await db.from('property_offers').select('*, properties(id, title, owner_id, listing_agent_id, team_id)').eq('id', uuid.parse(id)).maybeSingle();
  if (!o) throw notFound('Offer not found');
  const role = o.owner_id === userId && o.agent_id !== userId ? 'owner' : o.agent_id === userId ? 'agent' : o.customer_id === userId ? 'customer' : null;
  if (!role) throw notFound('Offer not found');
  return { o: o as any, role };
}
r.get('/offers/:id', ...U, async (req, res) => {
  const { o, role } = await offerFor(String(req.params.id), req.user.id);
  const { data: ev } = await db.from('offer_events').select('*').eq('offer_id', o.id).order('created_at');
  const { data: tx } = await db.from('property_transactions').select('id, status').eq('offer_id', o.id).maybeSingle();
  res.json({ offer: { ...o, proof_path: undefined }, role, history: ev ?? [], transaction: tx ?? null });
});
/** The deal: created when an offer is accepted (by the owner in the app, or with uploaded proof). */
async function openDeal(o: any, acceptedBy: string, amount: number, acceptance: 'in_app' | 'uploaded_proof') {
  const { data: existing } = await db.from('property_transactions').select('id').eq('offer_id', o.id).maybeSingle();
  if (existing) return existing.id;
  const { data: owner } = await db.from('profiles').select('first_name, last_name').eq('id', o.owner_id).maybeSingle();
  const tx = unwrap(await db.from('property_transactions').insert({ offer_id: o.id, property_id: o.property_id, agent_id: o.agent_id, team_id: o.properties?.team_id ?? null, customer_id: o.customer_id, customer_name: o.customer_name,
    owner_id: o.owner_id === o.agent_id ? null : o.owner_id, owner_name: o.owner_id === o.agent_id ? null : name(owner), kind: o.kind, agreed_amount_kobo: amount, status: 'offer_accepted' }).select('id').single());
  await db.from('properties').update({ market_state: 'under_offer' }).eq('id', o.property_id);
  await db.from('property_availability_log').insert({ property_id: o.property_id, actor_id: acceptedBy, state: 'under_offer', note: acceptance === 'uploaded_proof' ? 'Owner acceptance uploaded by agent' : 'Accepted by owner in the app' });
  if (o.lead_id) await db.from('agent_leads').update({ stage: 'documentation', updated_at: new Date().toISOString() }).eq('id', o.lead_id).not('stage', 'in', '(won,lost)');
  return tx.id;
}
r.post('/offers/:id/:action', ...U, async (req, res) => {
  const action = z.enum(['accept', 'reject', 'counter', 'accept_counter', 'withdraw']).parse(req.params.action);
  const b = z.object({ amountKobo: kobo.optional(), note: z.string().max(1000).optional() }).parse(req.body ?? {});
  const { o, role } = await offerFor(String(req.params.id), req.user.id);
  if (o.expires_at && Date.parse(o.expires_at) < Date.now() && ['submitted', 'countered'].includes(o.status)) { await db.from('property_offers').update({ status: 'expired' }).eq('id', o.id); throw badRequest('This offer has expired', 'EXPIRED'); }
  const now = new Date().toISOString();
  const tell = (uid: string | null, title: string, body: string) => uid && uid !== req.user.id ? notify(uid, 'offer', title, body, { offerId: o.id }) : Promise.resolve();
  if (['accept', 'reject', 'counter'].includes(action)) {
    // No agent can accept by changing a status: only the owner, in the app (§11.2).
    if (role !== 'owner') throw forbidden(o.owner_id === o.agent_id ? 'The owner isn’t on RentCreeb: upload their signed acceptance instead.' : 'Only the property owner decides on an offer', 'OWNER_ONLY');
    if (!['submitted', 'countered'].includes(o.status)) throw badRequest('This offer is already decided', 'BAD_STATE');
    if (action === 'counter') {
      if (!b.amountKobo || b.amountKobo === Number(o.amount_kobo)) throw badRequest('Enter a different amount for your counter-offer');
      await db.from('property_offers').update({ status: 'countered', counter_amount_kobo: b.amountKobo, counter_note: b.note ?? null, countered_by: req.user.id }).eq('id', o.id);
      await db.from('offer_events').insert({ offer_id: o.id, actor_id: req.user.id, kind: 'countered', amount_kobo: b.amountKobo, note: b.note ?? null });
      await tell(o.agent_id, 'Counter-offer received', `${o.properties?.title}: the owner proposed ${naira(b.amountKobo)}.`);
      return res.json({ status: 'countered' });
    }
    const accept = action === 'accept';
    await db.from('property_offers').update({ status: accept ? 'accepted' : 'rejected', decided_by: req.user.id, decided_at: now, acceptance: accept ? 'in_app' : null }).eq('id', o.id);
    await db.from('offer_events').insert({ offer_id: o.id, actor_id: req.user.id, kind: accept ? 'accepted' : 'rejected', note: b.note ?? null });
    const txId = accept ? await openDeal(o, req.user.id, Number(o.amount_kobo), 'in_app') : null;
    await tell(o.agent_id, accept ? 'Offer accepted 🎉' : 'Offer declined', `${o.properties?.title}${b.note ? `: “${b.note}”` : ''}`);
    await tell(o.customer_id, accept ? 'Your offer was accepted' : 'Your offer was declined', o.properties?.title ?? '');
    return res.json({ status: accept ? 'accepted' : 'rejected', transactionId: txId });
  }
  if (action === 'accept_counter') {
    if (!['agent', 'customer'].includes(role) || o.status !== 'countered') throw badRequest('There is no counter-offer to accept', 'BAD_STATE');
    await db.from('property_offers').update({ status: 'accepted', amount_kobo: o.counter_amount_kobo, decided_by: o.countered_by, decided_at: now, acceptance: 'in_app' }).eq('id', o.id);
    await db.from('offer_events').insert({ offer_id: o.id, actor_id: req.user.id, kind: 'accepted', amount_kobo: o.counter_amount_kobo, note: 'Counter-offer accepted' });
    const txId = await openDeal(o, req.user.id, Number(o.counter_amount_kobo), 'in_app');
    await tell(o.owner_id, 'Your counter-offer was accepted', o.properties?.title ?? '');
    return res.json({ status: 'accepted', transactionId: txId });
  }
  if (role !== 'agent' || !['submitted', 'countered', 'draft'].includes(o.status)) throw badRequest('Only the agent can withdraw an open offer', 'BAD_STATE');
  await db.from('property_offers').update({ status: 'withdrawn' }).eq('id', o.id);
  await db.from('offer_events').insert({ offer_id: o.id, actor_id: req.user.id, kind: 'withdrawn' });
  await tell(o.owner_id, 'Offer withdrawn', o.properties?.title ?? '');
  res.json({ status: 'withdrawn' });
});
/** Owner not on RentCreeb: the agent uploads the signed acceptance; shown as "owner acceptance uploaded", reviewed by RentCreeb. */
r.post('/offers/:id/proof', ...A, async (req, res) => {
  const { path, note } = z.object({ path: z.string().startsWith(`artisan-docs/${req.user.id}/`), note: z.string().max(500).optional() }).parse(req.body);
  const { o, role } = await offerFor(String(req.params.id), req.user.id);
  if (role !== 'agent') throw forbidden();
  if (o.owner_id !== o.agent_id) throw badRequest('The owner is on RentCreeb and must accept in the app', 'OWNER_ON_PLATFORM');
  if (!['submitted', 'countered'].includes(o.status)) throw badRequest('This offer is already decided', 'BAD_STATE');
  await db.from('property_offers').update({ status: 'accepted', acceptance: 'uploaded_proof', proof_path: path, proof_status: 'pending', proof_note: note ?? null, decided_at: new Date().toISOString() }).eq('id', o.id);
  await db.from('offer_events').insert({ offer_id: o.id, actor_id: req.user.id, kind: 'proof_uploaded', note: note ?? null });
  const txId = await openDeal(o, req.user.id, Number(o.amount_kobo), 'uploaded_proof');
  await db.from('transaction_documents').insert({ transaction_id: txId, uploaded_by: req.user.id, kind: 'owner_confirmation', storage_path: path, original_name: 'Owner acceptance', visible_to_customer: false });
  res.json({ status: 'accepted', transactionId: txId, note: 'Recorded as “owner acceptance uploaded”. RentCreeb may review it; it is not shown as verified.' });
});

// ───────── Deals (transactions) ─────────
const TX_FLOW: Record<string, string[]> = {
  draft: ['offer_submitted', 'cancelled'], offer_submitted: ['negotiation', 'offer_accepted', 'cancelled'], negotiation: ['offer_accepted', 'cancelled'],
  offer_accepted: ['documentation_pending', 'payment_pending', 'cancelled'], documentation_pending: ['payment_pending', 'awaiting_completion', 'cancelled'],
  payment_pending: ['payment_confirmed', 'cancelled'], payment_confirmed: ['awaiting_completion'], awaiting_completion: ['completed', 'cancelled'], disputed: [], completed: [], cancelled: [],
};
async function dealFor(id: string, userId: string) {
  const { data: t } = await db.from('property_transactions').select('*, properties(id, title, area, listed_in, owner_id)').eq('id', uuid.parse(id)).maybeSingle();
  if (!t) throw notFound('Deal not found');
  let role: 'agent' | 'customer' | 'owner' | 'team' | 'beneficiary' | null = t.agent_id === userId ? 'agent' : t.customer_id === userId ? 'customer' : t.owner_id === userId ? 'owner' : null;
  if (!role && (await teamAccess(userId, t.agent_id, 'offers'))) role = 'team';
  if (!role) {
    const { data: s } = await db.from('commission_splits').select('id, commission_agreements!inner(transaction_id)').eq('beneficiary_id', userId).eq('commission_agreements.transaction_id', t.id).limit(1);
    if (s?.length) role = 'beneficiary';
  }
  if (!role) throw notFound('Deal not found');
  return { t: t as any, role };
}
r.get('/deals', ...U, async (req, res) => {
  const { data: mine, error } = await db.from('property_transactions').select('*, properties(id, title, area), commission_agreements(id, total_kobo, status, settlement, payer)')
    .or(`agent_id.eq.${req.user.id},customer_id.eq.${req.user.id},owner_id.eq.${req.user.id}`).order('updated_at', { ascending: false }).limit(300);
  if (error) return res.json({ deals: [] });
  res.json({ deals: (mine ?? []).map((t: any) => ({ ...t, role: t.agent_id === req.user.id ? 'agent' : t.customer_id === req.user.id ? 'customer' : 'owner', commission: t.commission_agreements?.[0] ?? t.commission_agreements ?? null, commission_agreements: undefined })) });
});
r.get('/deals/:id', ...U, async (req, res) => {
  const { t, role } = await dealFor(String(req.params.id), req.user.id);
  const [{ data: docs }, { data: ag }, { data: offer }] = await Promise.all([
    db.from('transaction_documents').select('id, kind, original_name, uploaded_by, visible_to_customer, created_at').eq('transaction_id', t.id).order('created_at'),
    db.from('commission_agreements').select('*, commission_splits(*, beneficiary:profiles!commission_splits_beneficiary_id_fkey(id, first_name, last_name)), commission_entries(*)').eq('transaction_id', t.id).maybeSingle(),
    t.offer_id ? db.from('property_offers').select('id, acceptance, proof_status, amount_kobo, kind').eq('id', t.offer_id).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  const insider = ['agent', 'team'].includes(role);
  const commission = ag ? { ...ag, commission_entries: insider ? ag.commission_entries : (ag.commission_entries ?? []).filter((e: any) => e.beneficiary_id === req.user.id),
    commission_splits: (ag.commission_splits ?? []).map((s: any) => ({ ...s, beneficiary: { id: s.beneficiary?.id, name: name(s.beneficiary) } })) } : null;
  res.json({ deal: t, role, offer, commission, documents: (docs ?? []).filter((d: any) => insider || role === 'owner' || d.visible_to_customer),
    canConfirm: (role === 'customer' && !t.customer_confirmed_at) || (role === 'owner' && !t.owner_confirmed_at), legalNote: 'Commission collection by RentCreeb is subject to the agreed terms. Uploaded documents are records, not proof of title.' });
});
r.post('/deals/:id/status', ...A, async (req, res) => {
  const { status, note } = z.object({ status: z.enum(['offer_submitted', 'negotiation', 'offer_accepted', 'documentation_pending', 'payment_pending', 'payment_confirmed', 'awaiting_completion', 'cancelled']), note: z.string().max(500).optional() }).parse(req.body);
  const { t, role } = await dealFor(String(req.params.id), req.user.id);
  if (!['agent', 'team'].includes(role)) throw forbidden();
  if (!(TX_FLOW[t.status] ?? []).includes(status)) throw badRequest(`A deal can’t move from ${t.status.replace(/_/g, ' ')} to ${status.replace(/_/g, ' ')}`, 'BAD_STATE');
  if (status === 'payment_confirmed') {
    const { count } = await db.from('transaction_documents').select('id', { count: 'exact', head: true }).eq('transaction_id', t.id).eq('kind', 'receipt');
    if (!count) throw badRequest('Upload the payment receipt first', 'RECEIPT_REQUIRED');
  }
  await db.from('property_transactions').update({ status, updated_at: new Date().toISOString(), ...(status === 'cancelled' ? { cancel_reason: note ?? null } : {}) }).eq('id', t.id);
  if (status === 'cancelled') {
    const { data: ag } = await db.from('commission_agreements').select('id').eq('transaction_id', t.id).maybeSingle();
    if (ag) await refundCommission(ag.id, `Deal cancelled${note ? `: ${note}` : ''}`).catch(() => null);
    if (t.property_id) await db.from('properties').update({ market_state: 'available', last_confirmed_at: null }).eq('id', t.property_id).in('market_state', ['under_offer', 'reserved']);
  }
  for (const uid of [t.customer_id, t.owner_id].filter((x: any) => x && x !== req.user.id)) void notify(uid, 'offer', 'Deal update', `${t.properties?.title ?? 'Your deal'}: ${status.replace(/_/g, ' ')}.`, { transactionId: t.id });
  res.json({ status });
});
r.post('/deals/:id/documents', ...U, async (req, res) => {
  const b = z.object({ kind: z.enum(['offer_letter', 'tenancy_agreement', 'sale_agreement', 'reservation', 'receipt', 'handover', 'owner_confirmation', 'other']), path: z.string().startsWith(`artisan-docs/${req.user.id}/`),
    name: z.string().max(200).optional(), visibleToCustomer: z.boolean().default(true) }).parse(req.body);
  const { t, role } = await dealFor(String(req.params.id), req.user.id);
  if (role === 'beneficiary') throw forbidden();
  const d = unwrap(await db.from('transaction_documents').insert({ transaction_id: t.id, uploaded_by: req.user.id, kind: b.kind, storage_path: b.path, original_name: b.name ?? null, visible_to_customer: b.visibleToCustomer }).select('id, kind, original_name').single());
  res.status(201).json({ document: d });
});
r.get('/deals/:id/documents/:docId/url', ...U, async (req, res) => {
  const { t, role } = await dealFor(String(req.params.id), req.user.id);
  const { data: d } = await db.from('transaction_documents').select('*').eq('id', uuid.parse(req.params.docId)).eq('transaction_id', t.id).maybeSingle();
  if (!d || (!['agent', 'team', 'owner'].includes(role) && !d.visible_to_customer && d.uploaded_by !== req.user.id)) throw notFound('Document not found');
  res.json({ url: signPrivateUrl(d.storage_path, 300) });
});
/** Customer (and owner, when on RentCreeb) confirm completion; then the agent completes and commission is released. */
r.post('/deals/:id/confirm', ...U, async (req, res) => {
  const { t, role } = await dealFor(String(req.params.id), req.user.id);
  if (!['customer', 'owner'].includes(role)) throw forbidden('The customer or the owner confirms completion');
  if (!['awaiting_completion', 'payment_confirmed', 'documentation_pending'].includes(t.status)) throw badRequest('Nothing to confirm yet', 'BAD_STATE');
  await db.from('property_transactions').update(role === 'customer' ? { customer_confirmed_at: new Date().toISOString() } : { owner_confirmed_at: new Date().toISOString() }).eq('id', t.id);
  void notify(t.agent_id, 'offer', 'Completion confirmed', `${t.properties?.title ?? 'Deal'}: the ${role} confirmed.`, { transactionId: t.id });
  res.json({ ok: true });
});
r.post('/deals/:id/complete', ...A, async (req, res) => {
  const { t, role } = await dealFor(String(req.params.id), req.user.id);
  if (!['agent', 'team'].includes(role)) throw forbidden();
  if (t.status !== 'awaiting_completion') throw badRequest('Move the deal to “awaiting completion” first', 'BAD_STATE');
  // Completion needs the customer’s confirmation when they are on RentCreeb, otherwise a handover or signed agreement on file.
  if (t.customer_id && !t.customer_confirmed_at) throw badRequest('Waiting for the customer to confirm completion in their app', 'CUSTOMER_CONFIRMATION');
  if (!t.customer_id) {
    const { count } = await db.from('transaction_documents').select('id', { count: 'exact', head: true }).eq('transaction_id', t.id).in('kind', ['handover', 'tenancy_agreement', 'sale_agreement']);
    if (!count) throw badRequest('Upload the signed agreement or handover document first', 'EVIDENCE_REQUIRED');
  }
  const { data: ag } = await db.from('commission_agreements').select('*').eq('transaction_id', t.id).maybeSingle();
  if (ag?.status === 'disputed') throw conflict('The commission is in dispute; RentCreeb will settle it after review', 'DISPUTED');
  const now = new Date().toISOString();
  await db.from('property_transactions').update({ status: 'completed', completed_at: now, updated_at: now }).eq('id', t.id);
  if (t.property_id) await db.from('properties').update({ market_state: t.properties?.listed_in === 'for-sale' || ['purchase', 'land', 'off_plan'].includes(t.kind) ? 'sold' : 'rented' }).eq('id', t.property_id);
  const { data: offer } = t.offer_id ? await db.from('property_offers').select('lead_id').eq('id', t.offer_id).maybeSingle() : { data: null };
  if (offer?.lead_id) await db.from('agent_leads').update({ stage: 'won', updated_at: now }).eq('id', offer.lead_id);
  let release: any = null;
  if (ag?.status === 'funded') release = await releaseCommission(ag.id);
  if (ag?.status === 'agreed' && ag.settlement === 'private') await db.from('commission_entries').update({ status: 'payable', updated_at: now }).eq('agreement_id', ag.id).in('status', ['estimated', 'pending_approval', 'approved']);
  void refreshAgentLevel(t.agent_id);
  if (t.customer_id) void notify(t.customer_id, 'review_request', 'How was your agent?', `Rate your experience on ${t.properties?.title ?? 'your deal'}.`, { transactionId: t.id });
  res.json({ status: 'completed', commission: release });
});
/** Detailed agent review from a completed deal's customer (§18.2). */
r.post('/deals/:id/review', ...U, async (req, res) => {
  const s = z.number().int().min(1).max(5).optional();
  const b = z.object({ rating: z.number().int().min(1).max(5), comment: z.string().max(1000).optional(), professionalism: s, communication: s, accuracy: s, punctuality: s, transparency: s, knowledge: s }).parse(req.body);
  const { t, role } = await dealFor(String(req.params.id), req.user.id);
  if (role !== 'customer' || t.status !== 'completed') throw forbidden('Customers review their agent after a completed deal', 'REVIEW_NOT_ALLOWED');
  const { data: dup } = await db.from('reviews').select('id').eq('transaction_id', t.id).eq('reviewer_id', req.user.id).maybeSingle();
  if (dup) throw conflict('You already reviewed this deal');
  const review = unwrap(await db.from('reviews').insert({ property_id: t.property_id, agent_id: t.agent_id, reviewer_id: req.user.id, rating: b.rating, comment: b.comment ?? null, transaction_id: t.id,
    professionalism: b.professionalism, communication: b.communication, accuracy: b.accuracy, punctuality: b.punctuality, transparency: b.transparency, knowledge: b.knowledge }).select().single());
  void notify(t.agent_id, 'new_review', 'New review', `${b.rating}★ ${b.comment?.slice(0, 80) ?? ''}`, { reviewId: review.id });
  void refreshAgentLevel(t.agent_id);
  res.status(201).json({ review });
});

// ───────── Commissions ─────────
const SPLIT = z.object({ beneficiaryId: uuid, role: z.enum(['lead_agent', 'co_agent', 'listing_agent', 'referrer', 'agency', 'inspection_agent']), pct: z.number().positive().max(100) });
/** Agent proposes the commission and how it is split. Every beneficiary and the payer must accept (§12.5). */
r.post('/deals/:id/commission', ...A, async (req, res) => {
  const b = z.object({ basis: z.enum(['fixed', 'pct_rent', 'pct_sale', 'referral_flat', 'developer', 'custom']), ratePct: z.number().positive().max(100).optional(), fixedKobo: kobo.optional(),
    payer: z.enum(['customer', 'owner', 'developer']), settlement: z.enum(['rentcreeb', 'private']).default('rentcreeb'), splits: z.array(SPLIT).min(1).max(6), terms: z.string().max(2000).optional() }).parse(req.body);
  const { t, role } = await dealFor(String(req.params.id), req.user.id);
  if (!['agent', 'team'].includes(role)) throw forbidden();
  if (['completed', 'cancelled', 'disputed'].includes(t.status)) throw badRequest('This deal is closed', 'BAD_STATE');
  const { data: old } = await db.from('commission_agreements').select('id, status').eq('transaction_id', t.id).maybeSingle();
  if (old && old.status !== 'proposed') throw conflict('The commission is already agreed; open a dispute to change it', 'AGREED');
  const total = commissionTotal(b.basis, Number(t.agreed_amount_kobo), b.ratePct, b.fixedKobo);
  if (total <= 0) throw badRequest('Enter a rate or a fixed amount');
  let parts; try { parts = splitAmounts(total, b.splits); } catch { throw badRequest('Splits must add up to 100%', 'BAD_SPLITS'); }
  const payerId = b.payer === 'customer' ? t.customer_id : b.payer === 'owner' ? t.owner_id : null;
  if (b.settlement === 'rentcreeb' && !payerId) throw badRequest('The payer must have a RentCreeb account for RentCreeb to collect the commission. Choose “paid privately” instead.', 'PAYER_OFF_PLATFORM');
  if (old) await db.from('commission_agreements').delete().eq('id', old.id);
  const ag = unwrap(await db.from('commission_agreements').insert({ transaction_id: t.id, basis: b.basis, rate_pct: b.ratePct ?? null, fixed_kobo: b.fixedKobo ?? null, total_kobo: total, payer: b.payer, payer_id: payerId,
    settlement: b.settlement, terms: b.terms ?? null, created_by: req.user.id }).select().single());
  const { data: splits } = await db.from('commission_splits').insert(parts.map((p) => ({ agreement_id: ag.id, beneficiary_id: p.beneficiaryId, role: p.role, pct: p.pct, amount_kobo: p.amountKobo,
    accepted_at: p.beneficiaryId === req.user.id ? new Date().toISOString() : null }))).select();
  await db.from('commission_entries').insert((splits ?? []).map((s: any) => ({ agreement_id: ag.id, split_id: s.id, beneficiary_id: s.beneficiary_id, amount_kobo: s.amount_kobo, status: 'estimated' })));
  for (const s of splits ?? []) if (s.beneficiary_id !== req.user.id) void notify(s.beneficiary_id, 'offer', 'Commission split to accept', `${t.properties?.title ?? 'A deal'}: your share is ${s.pct}% (${naira(s.amount_kobo)}).`, { transactionId: t.id });
  if (payerId && payerId !== req.user.id) void notify(payerId, 'offer', 'Commission to agree', `${t.properties?.title ?? 'Your deal'}: ${naira(total)} commission. Review and agree in the app.`, { transactionId: t.id });
  res.status(201).json({ agreement: ag, splits });
});
async function agreementFor(id: string, userId: string) {
  const { data: ag } = await db.from('commission_agreements').select('*, commission_splits(*), property_transactions(*)').eq('id', uuid.parse(id)).maybeSingle();
  if (!ag) throw notFound('Commission not found');
  return ag as any;
}
/** A beneficiary accepts their split; once everyone and the payer have accepted, the agreement is agreed. */
/** Ready once every beneficiary has accepted their share (the payer agrees separately when RentCreeb collects). */
async function maybeAgreed(agId: string) {
  const { data: ag } = await db.from('commission_agreements').select('status, commission_splits(accepted_at)').eq('id', agId).single();
  if (ag?.status !== 'proposed') return ag?.status ?? 'missing';
  return (ag.commission_splits ?? []).every((x: any) => !!x.accepted_at) ? 'ready' : 'waiting';
}
r.post('/commissions/:id/accept-split', ...U, async (req, res) => {
  const ag = await agreementFor(String(req.params.id), req.user.id);
  const mine = (ag.commission_splits ?? []).filter((s: any) => s.beneficiary_id === req.user.id);
  if (!mine.length) throw notFound('Commission not found');
  if (ag.status !== 'proposed') throw badRequest('Already agreed', 'BAD_STATE');
  await db.from('commission_splits').update({ accepted_at: new Date().toISOString() }).eq('agreement_id', ag.id).eq('beneficiary_id', req.user.id);
  const state = await maybeAgreed(ag.id);
  // Private settlement needs no payer step in the app: agreed once every beneficiary accepts.
  if (state === 'ready' && (ag.settlement === 'private' || !ag.payer_id)) await markAgreed(ag);
  res.json({ ok: true, state });
});
async function markAgreed(ag: any) {
  await db.from('commission_agreements').update({ status: 'agreed' }).eq('id', ag.id).eq('status', 'proposed');
  await db.from('commission_entries').update({ status: 'pending_approval', updated_at: new Date().toISOString() }).eq('agreement_id', ag.id).eq('status', 'estimated');
  void notify(ag.property_transactions.agent_id, 'offer', 'Commission agreed', `${naira(ag.total_kobo)} commission is agreed by everyone.`, { transactionId: ag.transaction_id });
}
/** The payer agrees to the commission (needed when RentCreeb collects it). */
r.post('/commissions/:id/agree', ...U, async (req, res) => {
  const ag = await agreementFor(String(req.params.id), req.user.id);
  if (ag.payer_id !== req.user.id) throw forbidden('Only the person paying the commission agrees to it');
  if (ag.status !== 'proposed') throw badRequest('Already agreed', 'BAD_STATE');
  const pending = (ag.commission_splits ?? []).filter((s: any) => !s.accepted_at);
  if (pending.length) throw badRequest('Waiting for every agent to accept their share first', 'SPLITS_PENDING');
  await markAgreed(ag);
  res.json({ status: 'agreed' });
});
/** Payer pays the commission into RentCreeb's protected payment. */
r.post('/commissions/:id/pay', ...U, requireVerified, moneyLimit, async (req, res) => {
  const { callbackUrl } = z.object({ callbackUrl: z.string().max(500).refine(isWebUrl, 'Unsupported callback URL').optional() }).parse(req.body ?? {});
  const ag = await agreementFor(String(req.params.id), req.user.id);
  if (ag.payer_id !== req.user.id) throw forbidden('Only the person paying the commission can pay it');
  if (ag.settlement !== 'rentcreeb') throw badRequest('This commission is paid privately', 'PRIVATE');
  if (ag.status !== 'agreed') throw badRequest(ag.status === 'funded' ? 'Already paid' : 'Agree to the commission first', 'BAD_STATE');
  const payment = await createPayment(req.user, 'commission', Number(ag.total_kobo), { commission_agreement_id: ag.id }, { callbackUrl });
  res.status(201).json({ payment });
});
/** Private settlement: the agent records the payment with evidence; shown as "paid privately (evidence on file)". */
r.post('/commissions/:id/private-paid', ...A, async (req, res) => {
  const { path, note } = z.object({ path: z.string().startsWith(`artisan-docs/${req.user.id}/`), note: z.string().max(500).optional() }).parse(req.body);
  const ag = await agreementFor(String(req.params.id), req.user.id);
  if (ag.property_transactions.agent_id !== req.user.id) throw forbidden();
  if (ag.settlement !== 'private' || !['agreed', 'proposed'].includes(ag.status)) throw badRequest('Only privately paid commissions are recorded this way', 'BAD_STATE');
  await db.from('commission_entries').update({ status: 'paid', settled_via: 'private_evidence', evidence_path: path, paid_at: new Date().toISOString(), note: note ?? null, updated_at: new Date().toISOString() }).eq('agreement_id', ag.id).neq('status', 'paid');
  await db.from('commission_agreements').update({ status: 'settled' }).eq('id', ag.id);
  res.json({ ok: true, note: 'Recorded as paid privately with evidence. RentCreeb did not handle this money.' });
});
r.post('/commissions/:id/dispute', ...U, async (req, res) => {
  const { reason } = z.object({ reason: z.string().trim().min(10).max(2000) }).parse(req.body);
  const ag = await agreementFor(String(req.params.id), req.user.id);
  const parties = [ag.payer_id, ag.property_transactions.agent_id, ...(ag.commission_splits ?? []).map((s: any) => s.beneficiary_id)];
  if (!parties.includes(req.user.id)) throw forbidden();
  if (['settled', 'cancelled'].includes(ag.status)) throw badRequest('This commission is closed. Contact support.', 'BAD_STATE');
  await db.from('commission_agreements').update({ status: 'disputed', terms: `${ag.terms ?? ''}\n[Dispute ${new Date().toISOString().slice(0, 10)}] ${reason}`.trim() }).eq('id', ag.id);
  await db.from('commission_entries').update({ status: 'disputed', updated_at: new Date().toISOString() }).eq('agreement_id', ag.id).neq('status', 'paid');
  for (const uid of parties.filter((x: string) => x && x !== req.user.id)) void notify(uid, 'dispute', 'Commission disputed', 'RentCreeb will review the agreement and evidence. Any held money stays protected.', { transactionId: ag.transaction_id });
  res.json({ status: 'disputed' });
});

// ───────── Earnings ─────────
r.get('/earnings', ...U, async (req, res) => {
  const { data, error } = await db.from('commission_entries').select('*, commission_agreements(settlement, transaction_id, property_transactions(id, kind, agreed_amount_kobo, properties(title, area)))').eq('beneficiary_id', req.user.id).order('created_at', { ascending: false }).limit(500);
  const { data: w } = await db.from('wallets').select('available_kobo').eq('user_id', req.user.id).maybeSingle();
  const rows = error ? [] : data ?? [];
  const sum = (st: string[]) => rows.filter((e: any) => st.includes(e.status)).reduce((s: number, e: any) => s + Number(e.amount_kobo), 0);
  const monthly = new Map<string, number>(); for (const e of rows.filter((x: any) => x.status === 'paid')) { const k = String(e.paid_at ?? e.updated_at).slice(0, 7); monthly.set(k, (monthly.get(k) ?? 0) + Number(e.amount_kobo)); }
  res.json({ estimatedKobo: sum(['estimated', 'pending_approval']), approvedKobo: sum(['approved', 'payable', 'processing']), paidKobo: sum(['paid']), disputedKobo: sum(['disputed']), availableKobo: Number(w?.available_kobo ?? 0),
    paidThroughRentCreebKobo: rows.filter((e: any) => e.status === 'paid' && e.settled_via === 'rentcreeb').reduce((s: number, e: any) => s + Number(e.amount_kobo), 0),
    paidPrivatelyKobo: rows.filter((e: any) => e.status === 'paid' && e.settled_via === 'private_evidence').reduce((s: number, e: any) => s + Number(e.amount_kobo), 0),
    monthly: [...monthly.entries()].sort().map(([month, k]) => ({ month, kobo: k })),
    entries: rows.map((e: any) => ({ id: e.id, amountKobo: Number(e.amount_kobo), status: e.status, settledVia: e.settled_via, paidAt: e.paid_at, createdAt: e.created_at, dealId: e.commission_agreements?.transaction_id,
      property: e.commission_agreements?.property_transactions?.properties?.title ?? null, kind: e.commission_agreements?.property_transactions?.kind ?? null })),
    note: 'Privately paid commissions are shown from the evidence you uploaded; only RentCreeb-collected commissions are confirmed by RentCreeb.' });
});
r.get('/earnings/statement.csv', ...U, async (req, res) => {
  const { data } = await db.from('commission_entries').select('created_at, paid_at, status, settled_via, amount_kobo, commission_agreements(property_transactions(kind, properties(title)))').eq('beneficiary_id', req.user.id).order('created_at');
  const cell = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['Date', 'Property', 'Deal type', 'Status', 'Settled', 'Amount (NGN)'], ...(data ?? []).map((e: any) => [(e.paid_at ?? e.created_at).slice(0, 10), e.commission_agreements?.property_transactions?.properties?.title ?? '',
    e.commission_agreements?.property_transactions?.kind ?? '', e.status, e.settled_via === 'rentcreeb' ? 'Through RentCreeb' : e.settled_via === 'private_evidence' ? 'Privately (evidence on file)' : '', Number(e.amount_kobo) / 100])];
  res.type('text/csv').attachment('rentcreeb-commissions.csv').send(rows.map((x) => x.map(cell).join(',')).join('\n'));
});

// ───────── Collaboration (§14) ─────────
const COLLAB_KINDS = ['property_share', 'customer_referral', 'co_broke', 'inspection_help', 'developer_partnership', 'agency_partnership', 'shortlet_referral'] as const;
r.get('/collaborations', ...A, async (req, res) => {
  const { data, error } = await db.from('agent_collaborations').select('*, properties(id, title, area), initiator:profiles!agent_collaborations_initiator_id_fkey(id, first_name, last_name, avatar_url), partner:profiles!agent_collaborations_partner_id_fkey(id, first_name, last_name, avatar_url)')
    .or(`initiator_id.eq.${req.user.id},partner_id.eq.${req.user.id}`).order('created_at', { ascending: false }).limit(300);
  res.json({ collaborations: error ? [] : (data ?? []).map((c: any) => ({ ...c, mine: c.initiator_id === req.user.id, other: c.initiator_id === req.user.id ? { id: c.partner?.id, name: name(c.partner), avatarUrl: c.partner?.avatar_url } : { id: c.initiator?.id, name: name(c.initiator), avatarUrl: c.initiator?.avatar_url } })) });
});
r.post('/collaborations', ...A, async (req, res) => {
  await gate(req);
  const b = z.object({ kind: z.enum(COLLAB_KINDS), partnerId: uuid, propertyId: uuid.optional(), leadId: uuid.optional(), initiatorRole: z.string().max(60).optional(), partnerRole: z.string().max(60).optional(),
    leadOwner: z.enum(['initiator', 'partner', 'shared']).default('initiator'), initiatorPct: z.number().min(0).max(100).optional(), partnerPct: z.number().min(0).max(100).optional(), referralFeeKobo: kobo.optional(),
    customerContact: z.enum(['through_owner', 'direct']).default('through_owner'), terms: z.string().max(3000).optional(), days: z.number().int().min(1).max(365).default(90) }).parse(req.body);
  if (b.partnerId === req.user.id) throw badRequest('Choose another agent');
  if (b.initiatorPct != null && b.partnerPct != null && Math.abs(b.initiatorPct + b.partnerPct - 100) > 0.01) throw badRequest('The two shares must add up to 100%', 'BAD_SPLITS');
  if (b.leadId) await getLead(b.leadId, req.user.id);
  if (b.propertyId) {
    const { data: p } = await db.from('properties').select('id, owner_id, listing_agent_id, collab_mode, title').eq('id', b.propertyId).maybeSingle();
    if (!p) throw notFound('Property not found');
    const mine = await canEditProperty(req.user.id, p);
    // Asking to market someone else's listing is allowed only where its owner opened it to collaboration.
    if (!mine && (p.collab_mode === 'none' || p.owner_id !== b.partnerId)) throw forbidden('This property isn’t open to collaboration with you', 'NOT_OPEN');
  }
  const c = unwrap(await db.from('agent_collaborations').insert({ kind: b.kind, initiator_id: req.user.id, partner_id: b.partnerId, property_id: b.propertyId ?? null, lead_id: b.leadId ?? null, initiator_role: b.initiatorRole ?? null,
    partner_role: b.partnerRole ?? null, lead_owner: b.leadOwner, initiator_pct: b.initiatorPct ?? null, partner_pct: b.partnerPct ?? null, referral_fee_kobo: b.referralFeeKobo ?? null, customer_contact: b.customerContact,
    terms: b.terms ?? null, expires_at: new Date(Date.now() + b.days * 864e5).toISOString().slice(0, 10) }).select().single());
  void notify(b.partnerId, 'offer', 'New collaboration request', `${name(req.user)} proposed a ${b.kind.replace(/_/g, ' ')}. Review the terms before accepting.`, { collaborationId: c.id });
  res.status(201).json({ collaboration: c });
});
r.post('/collaborations/:id/:action', ...A, async (req, res) => {
  const action = z.enum(['accept', 'decline', 'cancel', 'complete', 'dispute']).parse(req.params.action);
  const { reason } = z.object({ reason: z.string().max(1000).optional() }).parse(req.body ?? {});
  const { data: c } = await db.from('agent_collaborations').select('*').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!c || ![c.initiator_id, c.partner_id].includes(req.user.id)) throw notFound('Collaboration not found');
  const ok: Record<string, [string[], string, 'partner' | 'either']> = { accept: [['proposed'], 'accepted', 'partner'], decline: [['proposed'], 'declined', 'partner'], cancel: [['proposed', 'accepted'], 'cancelled', 'either'], complete: [['accepted'], 'completed', 'either'], dispute: [['accepted', 'completed'], 'disputed', 'either'] };
  const [from, to, who] = ok[action];
  if (who === 'partner' && req.user.id !== c.partner_id) throw forbidden('The invited agent answers this request');
  if (!from.includes(c.status)) throw badRequest('Not possible now', 'BAD_STATE');
  if (action === 'dispute' && !reason) throw badRequest('Explain the dispute');
  await db.from('agent_collaborations').update({ status: to, ...(to === 'accepted' ? { accepted_at: new Date().toISOString() } : {}), ...(reason ? { cancelled_reason: reason } : {}) }).eq('id', c.id);
  const other = req.user.id === c.initiator_id ? c.partner_id : c.initiator_id;
  void notify(other, 'offer', `Collaboration ${to}`, `${name(req.user)} ${to} the ${c.kind.replace(/_/g, ' ')}.${reason ? ` “${reason}”` : ''}`, { collaborationId: c.id });
  res.json({ status: to });
});

// ───────── Agency workspace (§13) ─────────
async function ownAgency(userId: string) { const { data } = await db.from('teams').select('*').eq('owner_id', userId).maybeSingle(); return data as any; }
r.get('/agency', ...A, async (req, res) => {
  const team = await ownAgency(req.user.id);
  const [{ data: branches }, { data: members }] = await Promise.all([
    team ? db.from('agency_branches').select('*').eq('team_id', team.id).order('name') : Promise.resolve({ data: [] }),
    team ? db.from('team_members').select('*, member:profiles!team_members_user_id_fkey(id, first_name, last_name, avatar_url)').eq('team_id', team.id).in('status', ['invited', 'active']) : Promise.resolve({ data: [] }),
  ]);
  res.json({ agency: team, branches: branches ?? [], members: (members ?? []).map((m: any) => ({ ...m, name: m.member ? name(m.member) : m.invite_email ?? m.invite_phone })), plan: await agentPlan(req.user) });
});
r.post('/agency', ...A, async (req, res) => {
  const { name: n } = z.object({ name: z.string().trim().min(2).max(100) }).parse(req.body);
  const team = await ownAgency(req.user.id);
  const t = team ? unwrap(await db.from('teams').update({ kind: 'agency', name: n }).eq('id', team.id).select().single()) : unwrap(await db.from('teams').insert({ owner_id: req.user.id, name: n, kind: 'agency' }).select().single());
  await db.from('agent_profiles').upsert({ user_id: req.user.id, account_type: 'agency' }, { onConflict: 'user_id' });
  res.json({ agency: t, note: 'Submit your CAC details in Trust Centre to get the “Agency verified” badge.' });
});
r.patch('/agency', ...A, async (req, res) => {
  const b = z.object({ leadPolicy: z.enum(['agent', 'agency', 'shared']).optional(), distribution: z.enum(['manual', 'round_robin', 'location', 'specialization', 'workload']).optional(),
    splitAgentPct: z.number().int().min(0).max(100).optional(), splitAgencySourcedAgentPct: z.number().int().min(0).max(100).optional(), announcement: z.string().max(1000).nullable().optional() }).parse(req.body);
  const team = await ownAgency(req.user.id);
  if (!team || team.kind !== 'agency') throw badRequest('Create your agency first', 'NO_AGENCY');
  if (b.distribution && b.distribution !== 'manual') await needAgentFeature(req.user, 'business', 'Automatic lead distribution');
  const patch = Object.fromEntries(Object.entries({ lead_policy: b.leadPolicy, distribution: b.distribution, split_agent_pct: b.splitAgentPct, split_agency_sourced_agent_pct: b.splitAgencySourcedAgentPct, announcement: b.announcement }).filter(([, v]) => v !== undefined));
  const t = unwrap(await db.from('teams').update(patch).eq('id', team.id).select().single());
  if (b.announcement) { const { data: ms } = await db.from('team_members').select('user_id').eq('team_id', team.id).eq('status', 'active'); for (const m of ms ?? []) if (m.user_id) void notify(m.user_id, 'announcement', `${team.name}: announcement`, b.announcement.slice(0, 200)); }
  res.json({ agency: t });
});
r.post('/agency/branches', ...A, async (req, res) => {
  await needAgentFeature(req.user, 'business', 'Branches');
  const b = z.object({ name: z.string().trim().min(2).max(80), area: z.string().max(80).optional(), managerId: uuid.optional() }).parse(req.body);
  const team = await ownAgency(req.user.id);
  if (!team || team.kind !== 'agency') throw badRequest('Create your agency first', 'NO_AGENCY');
  res.status(201).json({ branch: unwrap(await db.from('agency_branches').insert({ team_id: team.id, name: b.name, area: b.area ?? null, manager_id: b.managerId ?? null }).select().single()) });
});
r.delete('/agency/branches/:id', ...A, async (req, res) => {
  const team = await ownAgency(req.user.id);
  if (team) await db.from('agency_branches').delete().eq('id', uuid.parse(req.params.id)).eq('team_id', team.id);
  res.status(204).end();
});
const ROLE_PERMS: Record<string, string[]> = { admin: ['listings', 'bookings', 'leads', 'offers', 'finance', 'team', 'marketing', 'compliance'], branch_manager: ['listings', 'bookings', 'leads', 'offers'],
  sales_manager: ['leads', 'offers', 'bookings'], listing_manager: ['listings'], agent: ['listings', 'bookings', 'leads', 'offers'], junior_agent: ['bookings', 'leads'], finance: ['finance'], marketing: ['marketing', 'listings'], compliance: ['compliance'] };
r.patch('/agency/members/:id', ...A, async (req, res) => {
  const b = z.object({ agentRole: z.enum(['admin', 'branch_manager', 'sales_manager', 'listing_manager', 'agent', 'junior_agent', 'finance', 'marketing', 'compliance']).optional(), branchId: uuid.nullable().optional(),
    listingQuota: z.number().int().min(0).max(1000).nullable().optional(), areas: z.array(z.string().max(60)).max(20).optional(), specializations: z.array(z.string().max(40)).max(12).optional(), suspend: z.boolean().optional() }).parse(req.body);
  const team = await ownAgency(req.user.id);
  if (!team) throw notFound('Member not found');
  const patch: Record<string, unknown> = Object.fromEntries(Object.entries({ agent_role: b.agentRole, branch_id: b.branchId, listing_quota: b.listingQuota, areas: b.areas, specializations: b.specializations }).filter(([, v]) => v !== undefined));
  if (b.agentRole) patch.permissions = ROLE_PERMS[b.agentRole];
  if (b.suspend === true) patch.status = 'removed';
  const { data } = await db.from('team_members').update(patch).eq('id', uuid.parse(req.params.id)).eq('team_id', team.id).select().maybeSingle();
  if (!data) throw notFound('Member not found');
  res.json({ member: data });
});

// ───────── Developer sales partners (§17) ─────────
r.get('/developments', ...A, async (req, res) => {
  const [{ data: projects }, { data: mine }] = await Promise.all([
    db.from('dev_projects').select('id, name, city, area, status, images, developer_id').eq('published', true).order('created_at', { ascending: false }).limit(100),
    db.from('developer_partners').select('*').eq('agent_id', req.user.id).then((x) => x, () => ({ data: [] as any[] })),
  ]);
  const st = new Map((mine ?? []).map((m: any) => [m.project_id, m]));
  res.json({ projects: (projects ?? []).map((p: any) => ({ ...p, cover: p.images?.[0] ?? null, images: undefined, partnership: st.get(p.id) ?? null })) });
});
r.post('/developments/:id/apply', ...A, async (req, res) => {
  await gate(req);
  const { note } = z.object({ note: z.string().max(500).optional() }).parse(req.body ?? {});
  const { data: p } = await db.from('dev_projects').select('id, name, developer_id').eq('id', uuid.parse(req.params.id)).eq('published', true).maybeSingle();
  if (!p) throw notFound('Project not found');
  const { error } = await db.from('developer_partners').insert({ project_id: p.id, agent_id: req.user.id, note: note ?? null });
  if (error) throw conflict('You already applied for this project');
  void notify(p.developer_id, 'lead', 'Sales partner application', `${name(req.user)} applied to sell ${p.name}.`, { projectId: p.id });
  res.status(201).json({ ok: true });
});
r.post('/developments/:id/prospects', ...A, async (req, res) => {
  const b = z.object({ name: z.string().trim().min(2).max(120), phone: z.string().max(30).optional(), email: z.string().email().optional(), unitInterest: z.string().max(120).optional(), budgetKobo: kobo.optional() }).parse(req.body);
  const { data: part } = await db.from('developer_partners').select('id, status, dev_projects(developer_id, name)').eq('project_id', uuid.parse(req.params.id)).eq('agent_id', req.user.id).maybeSingle();
  if (!part || part.status !== 'approved') throw forbidden('Only approved sales partners register prospects', 'NOT_PARTNER');
  const pr = unwrap(await db.from('project_prospects').insert({ project_id: req.params.id, agent_id: req.user.id, name: b.name, phone: b.phone ?? null, email: b.email ?? null, unit_interest: b.unitInterest ?? null, budget_kobo: b.budgetKobo ?? null }).select().single());
  void notify((part as any).dev_projects.developer_id, 'lead', 'New prospect registered', `${b.name} for ${(part as any).dev_projects.name} (timestamped introduction).`, { projectId: req.params.id });
  res.status(201).json({ prospect: pr });
});
r.get('/developments/prospects', ...A, async (req, res) => {
  const { data } = await db.from('project_prospects').select('*, dev_projects(name)').eq('agent_id', req.user.id).order('created_at', { ascending: false });
  res.json({ prospects: data ?? [] });
});
// Developer side
r.get('/developer/partners', ...U, async (req, res) => {
  if (req.user.role !== 'developer') throw forbidden();
  const { data } = await db.from('developer_partners').select('*, dev_projects!inner(id, name, developer_id), agent:profiles!developer_partners_agent_id_fkey(id, first_name, last_name, avatar_url, nin_verified)').eq('dev_projects.developer_id', req.user.id).order('created_at', { ascending: false });
  const { data: pros } = await db.from('project_prospects').select('*, dev_projects!inner(developer_id, name), agent:profiles!project_prospects_agent_id_fkey(first_name, last_name)').eq('dev_projects.developer_id', req.user.id).order('created_at', { ascending: false }).limit(200);
  res.json({ partners: (data ?? []).map((p: any) => ({ ...p, agent: { id: p.agent?.id, name: name(p.agent), avatarUrl: p.agent?.avatar_url, verified: p.agent?.nin_verified } })), prospects: pros ?? [] });
});
r.post('/developer/partners/:id/:decision', ...U, async (req, res) => {
  if (req.user.role !== 'developer') throw forbidden();
  const decision = z.enum(['approve', 'reject', 'end']).parse(req.params.decision);
  const { commissionPct } = z.object({ commissionPct: z.number().positive().max(20).optional() }).parse(req.body ?? {});
  const { data: p } = await db.from('developer_partners').select('*, dev_projects!inner(developer_id, name)').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!p || (p as any).dev_projects.developer_id !== req.user.id) throw notFound('Application not found');
  if (decision === 'approve' && !commissionPct) throw badRequest('Set the sales commission %');
  const status = decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'ended';
  await db.from('developer_partners').update({ status, commission_pct: commissionPct ?? p.commission_pct, decided_at: new Date().toISOString() }).eq('id', p.id);
  void notify(p.agent_id, 'offer', `Sales partnership ${status}`, `${(p as any).dev_projects.name}${commissionPct ? `: ${commissionPct}% commission` : ''}.`, { projectId: p.project_id });
  res.json({ status });
});

// ───────── Dashboard summary and analytics ─────────
r.get('/summary', ...A, async (req, res) => {
  const owners = await inventoryOwners(req.user);
  const since = new Date(); since.setDate(1); since.setHours(0, 0, 0, 0);
  const safe = async <T>(p: PromiseLike<T>, fb: T) => { try { return await p; } catch { return fb; } };
  const [props, leads, insp, views, deals, entries, wallet] = await Promise.all([
    safe(db.from('properties').select('id, status, market_state, last_confirmed_at, created_at, availability_paused_at').in('owner_id', owners).neq('status', 'archived').then((x) => x.data ?? []), [] as any[]),
    safe(db.from('agent_leads').select('stage, next_follow_up_at').or(`owner_id.eq.${req.user.id},assigned_to.eq.${req.user.id}`).is('merged_into', null).then((x) => x.data ?? []), [] as any[]),
    safe(db.from('bookings').select('id').eq('host_id', req.user.id).gte('scheduled_at', since.toISOString()).in('status', ['confirmed', 'completed']).then((x) => x.data ?? []), [] as any[]),
    safe(db.from('agent_viewings').select('id').eq('agent_id', req.user.id).gte('scheduled_at', since.toISOString()).neq('status', 'cancelled').then((x) => x.data ?? []), [] as any[]),
    safe(db.from('property_transactions').select('status, completed_at').eq('agent_id', req.user.id).then((x) => x.data ?? []), [] as any[]),
    safe(db.from('commission_entries').select('status, amount_kobo').eq('beneficiary_id', req.user.id).then((x) => x.data ?? []), [] as any[]),
    safe(db.from('wallets').select('available_kobo').eq('user_id', req.user.id).maybeSingle().then((x) => x.data), null as any),
  ]);
  const st = (s: string[]) => leads.filter((l: any) => s.includes(l.stage)).length;
  const sum = (s: string[]) => entries.filter((e: any) => s.includes(e.status)).reduce((t: number, e: any) => t + Number(e.amount_kobo), 0);
  const now = Date.now();
  res.json({
    activeListings: props.filter((p: any) => p.status === 'approved' && !p.availability_paused_at && p.market_state === 'available').length,
    confirmDue: props.filter((p: any) => p.status === 'approved' && ['overdue', 'pause_due', 'paused'].includes(availability(p).state)).length,
    activeLeads: leads.filter((l: any) => !['won', 'lost'].includes(l.stage)).length, overdueFollowUps: leads.filter((l: any) => l.next_follow_up_at && Date.parse(l.next_follow_up_at) < now && !['won', 'lost'].includes(l.stage)).length,
    inspectionsThisMonth: insp.length + views.length, completedDeals: deals.filter((d: any) => d.status === 'completed').length,
    pipeline: { new: st(['new']), qualified: st(['contacted', 'qualified', 'matched']), inspections: st(['inspection_scheduled', 'inspection_done']), negotiating: st(['negotiation']), closing: st(['documentation']) },
    earnings: { earnedKobo: sum(['paid']), pendingKobo: sum(['estimated', 'pending_approval', 'approved', 'payable', 'processing']), availableKobo: Number(wallet?.available_kobo ?? 0) },
    plan: await agentPlan(req.user),
  });
});
r.get('/analytics', ...A, async (req, res) => {
  const plan = await agentPlan(req.user);
  const months = Math.min(Number(req.query.months ?? 6) || 6, plan.pro ? 24 : 3);
  const since = new Date(Date.now() - months * 30 * 864e5).toISOString();
  const owners = await inventoryOwners(req.user);
  const safe = async <T>(p: PromiseLike<T>, fb: T) => { try { return await p; } catch { return fb; } };
  const [props, leads, deals, promos] = await Promise.all([
    safe(db.from('properties').select('id, title, area, status, created_at, property_type, listed_in, last_confirmed_at, availability_paused_at').in('owner_id', owners).then((x) => x.data ?? []), [] as any[]),
    safe(db.from('agent_leads').select('id, source, stage, lost_reason, created_at, first_response_at, assigned_to, property_id').or(`owner_id.eq.${req.user.id},assigned_to.eq.${req.user.id}`).gte('created_at', since).then((x) => x.data ?? []), [] as any[]),
    safe(db.from('property_transactions').select('id, status, kind, agreed_amount_kobo, created_at, completed_at, agent_id').eq('agent_id', req.user.id).gte('created_at', since).then((x) => x.data ?? []), [] as any[]),
    safe(db.from('promotions').select('price_kobo, created_at').eq('user_id', req.user.id).gte('created_at', since).then((x) => x.data ?? []), [] as any[]),
  ]);
  const ids = props.map((p: any) => p.id);
  const { data: views } = ids.length ? await db.from('property_views').select('property_id').in('property_id', ids).gte('created_at', since).limit(20000) : { data: [] as any[] };
  const vc = new Map<string, number>(); for (const v of views ?? []) vc.set(v.property_id, (vc.get(v.property_id) ?? 0) + 1);
  const lc = new Map<string, number>(); for (const l of leads) if (l.property_id) lc.set(l.property_id, (lc.get(l.property_id) ?? 0) + 1);
  const funnel = (s: string[]) => leads.filter((l: any) => s.includes(l.stage)).length;
  const responses = leads.filter((l: any) => l.first_response_at).map((l: any) => (Date.parse(l.first_response_at) - Date.parse(l.created_at)) / 60000).sort((a: number, b: number) => a - b);
  const done = deals.filter((d: any) => d.status === 'completed');
  const basic = { months, activeListings: props.filter((p: any) => p.status === 'approved').length, listingViews: (views ?? []).length, leads: leads.length, completedDeals: done.length,
    confirmRate: props.length ? Math.round((props.filter((p: any) => ['fresh', 'due_soon'].includes(availability(p).state)).length / props.length) * 100) : null };
  if (!plan.pro) return res.json({ ...basic, advanced: false, note: 'Agent Pro adds funnels, lead sources, response times and business reports.' });
  const tally = (xs: any[], key: (x: any) => string | null | undefined) => { const m = new Map<string, number>(); for (const x of xs) { const k = key(x) || 'Other'; m.set(k, (m.get(k) ?? 0) + 1); } return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, n]) => ({ key: k, count: n })); };
  const spend = promos.reduce((s: number, p: any) => s + Number(p.price_kobo ?? 0), 0);
  res.json({ ...basic, advanced: true,
    funnel: { leads: leads.length, qualified: funnel(['qualified', 'matched', 'inspection_scheduled', 'inspection_done', 'negotiation', 'documentation', 'won']), inspected: funnel(['inspection_done', 'negotiation', 'documentation', 'won']), offers: funnel(['negotiation', 'documentation', 'won']), won: funnel(['won']), lost: funnel(['lost']) },
    medianResponseMinutes: responses.length ? Math.round(responses[Math.floor(responses.length / 2)]) : null, leadSources: tally(leads, (l) => l.source), lostReasons: tally(leads.filter((l: any) => l.stage === 'lost'), (l) => l.lost_reason),
    topListings: props.map((p: any) => ({ id: p.id, title: p.title, views: vc.get(p.id) ?? 0, leads: lc.get(p.id) ?? 0 })).sort((a: any, b: any) => b.views - a.views).slice(0, 8),
    bestAreas: tally(leads.map((l: any) => ({ area: props.find((p: any) => p.id === l.property_id)?.area })), (x) => x.area),
    transactionValueKobo: done.reduce((s: number, d: any) => s + Number(d.agreed_amount_kobo), 0), avgDaysToClose: done.length ? Math.round(done.reduce((s: number, d: any) => s + (Date.parse(d.completed_at) - Date.parse(d.created_at)) / 864e5, 0) / done.length) : null,
    cancelledDeals: deals.filter((d: any) => d.status === 'cancelled').length, promotionSpendKobo: spend, costPerLeadKobo: leads.length && spend ? Math.round(spend / leads.length) : null,
    ...(plan.business ? { perAgent: tally(leads.filter((l: any) => l.assigned_to), (l) => l.assigned_to) } : {}) });
});
r.get('/level', ...A, async (req, res) => {
  const s = await agentStats(req.user.id); const level = computeAgentLevel(s);
  const next: Record<string, string[]> = { none: ['Verify your identity (NIN)'], bronze: ['3 reviews averaging 4.0+', 'Keep 80% of listings confirmed available'], silver: ['10 completed deals', '10 reviews averaging 4.5+', '90% inspection attendance'],
    gold: ['30 completed deals', '30 reviews averaging 4.7+', 'Professional profile verified', 'Reply to leads within 6 hours'], elite: [] };
  res.json({ level, label: AGENT_LEVEL_LABEL[level], stats: s, nextLevel: next[level], note: 'Levels come from your results on RentCreeb, never from your plan or advertising.' });
});

export default r;
