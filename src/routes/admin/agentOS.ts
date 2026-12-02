import type { Router } from 'express';
import { z } from 'zod';
import { db } from '../../lib/supabase';
import { badRequest, conflict, notFound } from '../../lib/errors';
import { uuid } from '../../lib/common';
import { notify } from '../../services/notify';
import { signPrivateUrl } from '../../lib/bunny';
import { refreshAgentLevel } from '../../services/agentOS';
import { refundCommission, releaseCommission } from '../../services/agentCommission';
import { audit, PERSON } from './shared';

/**
 * Admin: Agent OS (migration 052). Agent and credential verification, account status, duplicate listings, uploaded
 * offer acceptances, commission and collaboration disputes, awards and agent KPIs. Every change is audited.
 */
export function mountAgentOS(r: Router) {
  r.get('/agents', async (req, res) => {
    const { status } = z.object({ status: z.enum(['submitted', 'verified', 'rejected', 'suspended', 'all']).default('submitted') }).parse(req.query);
    let q = db.from('agent_profiles').select(`*, p:profiles!agent_profiles_user_id_fkey(${PERSON}, nin_verified, business_status)`).order('updated_at', { ascending: false }).limit(300);
    if (status === 'suspended') q = q.in('account_status', ['suspended', 'restricted', 'under_review']); else if (status !== 'all') q = q.eq('professional_status', status);
    const { data, error } = await q;
    res.json({ agents: error ? [] : data ?? [] });
  });
  r.post('/agents/:id/professional', async (req, res) => {
    const b = z.object({ approve: z.boolean(), reason: z.string().max(500).optional() }).parse(req.body);
    if (!b.approve && !b.reason) throw badRequest('Say what needs fixing');
    const id = uuid.parse(req.params.id);
    const { data } = await db.from('agent_profiles').update({ professional_status: b.approve ? 'verified' : 'rejected', professional_note: b.reason ?? null, professional_verified_at: b.approve ? new Date().toISOString() : null }).eq('user_id', id).select('user_id').maybeSingle();
    if (!data) throw notFound('Agent not found');
    await audit(req, b.approve ? 'agent.professional_verified' : 'agent.professional_rejected', 'agent', id, { reason: b.reason ?? null });
    await notify(id, 'verification', b.approve ? 'Professional profile verified' : 'Professional profile needs changes', b.approve ? 'Your experience and work history were reviewed.' : b.reason!);
    void refreshAgentLevel(id);
    res.json({ ok: true });
  });
  r.post('/agents/:id/status', async (req, res) => {
    const b = z.object({ status: z.enum(['active', 'restricted', 'under_review', 'suspended']), reason: z.string().trim().min(3).max(500) }).parse(req.body);
    const id = uuid.parse(req.params.id);
    const { data: prev } = await db.from('agent_profiles').select('account_status').eq('user_id', id).maybeSingle();
    await db.from('agent_profiles').upsert({ user_id: id, account_status: b.status, account_status_reason: b.reason }, { onConflict: 'user_id' });
    await audit(req, 'agent.status_changed', 'agent', id, { previous: prev?.account_status ?? 'active', next: b.status, reason: b.reason });
    await notify(id, 'announcement', 'Agent account update', b.status === 'active' ? 'Your agent account is active again.' : `Your agent account is ${b.status.replace('_', ' ')}: ${b.reason}. Your records, leads and earned commissions stay available.`);
    res.json({ ok: true });
  });
  r.get('/agent-credentials', async (req, res) => {
    const { status } = z.object({ status: z.enum(['pending', 'verified', 'rejected', 'expired']).default('pending') }).parse(req.query);
    const { data, error } = await db.from('agent_credentials').select(`*, agent:profiles!agent_credentials_agent_id_fkey(${PERSON})`).eq('status', status).order('created_at').limit(200);
    res.json({ credentials: error ? [] : data ?? [] });
  });
  r.get('/agent-credentials/:id/url', async (req, res) => {
    const { data: c } = await db.from('agent_credentials').select('storage_path').eq('id', uuid.parse(req.params.id)).maybeSingle();
    if (!c?.storage_path) throw notFound('No file attached');
    await audit(req, 'agent.credential_viewed', 'agent_credential', String(req.params.id));
    res.json({ url: signPrivateUrl(c.storage_path, 300) });
  });
  r.post('/agent-credentials/:id/decision', async (req, res) => {
    const b = z.object({ approve: z.boolean(), reason: z.string().max(500).optional() }).parse(req.body);
    const id = uuid.parse(req.params.id);
    const { data: c } = await db.from('agent_credentials').update({ status: b.approve ? 'verified' : 'rejected', review_note: b.reason ?? null, reviewed_by: req.user.id, reviewed_at: new Date().toISOString() }).eq('id', id).select('agent_id, title').maybeSingle();
    if (!c) throw notFound('Credential not found');
    await audit(req, b.approve ? 'agent.credential_verified' : 'agent.credential_rejected', 'agent', c.agent_id, { credential: id, title: c.title, reason: b.reason ?? null });
    await notify(c.agent_id, 'verification', b.approve ? 'Credential verified' : 'Credential needs attention', b.approve ? `${c.title} now shows on your profile.` : `${c.title}: ${b.reason ?? 'please re-upload'}`);
    res.json({ ok: true });
  });

  // Duplicate listings: review, never auto-merge.
  r.get('/property-duplicates', async (_req, res) => {
    const { data, error } = await db.from('property_duplicates').select('*, a:properties!property_duplicates_property_id_fkey(id, title, address, area, owner_id, status), b:properties!property_duplicates_other_id_fkey(id, title, address, area, owner_id, status)').eq('status', 'open').order('score', { ascending: false }).limit(200);
    res.json({ duplicates: error ? [] : data ?? [] });
  });
  r.post('/property-duplicates/:id/:decision', async (req, res) => {
    const decision = z.enum(['dismiss', 'confirm']).parse(req.params.decision);
    const { note } = z.object({ note: z.string().max(500).optional() }).parse(req.body ?? {});
    const id = uuid.parse(req.params.id);
    const { data } = await db.from('property_duplicates').update({ status: decision === 'dismiss' ? 'dismissed' : 'confirmed', decided_by: req.user.id, decided_at: new Date().toISOString() }).eq('id', id).select('property_id, other_id').maybeSingle();
    if (!data) throw notFound('Not found');
    await audit(req, `property.duplicate_${decision}`, 'property', data.property_id, { other: data.other_id, note: note ?? null });
    res.json({ ok: true, note: decision === 'confirm' ? 'Marked as a duplicate. Take down or contact the owners from Listings.' : undefined });
  });

  // Offers accepted with uploaded owner proof.
  r.get('/offer-proofs', async (_req, res) => {
    const { data, error } = await db.from('property_offers').select('id, amount_kobo, kind, proof_status, proof_note, decided_at, properties(id, title, area), agent:profiles!property_offers_agent_id_fkey(id, first_name, last_name, email, phone)').eq('acceptance', 'uploaded_proof').eq('proof_status', 'pending').order('decided_at').limit(200);
    res.json({ offers: error ? [] : data ?? [] });
  });
  r.get('/offer-proofs/:id/url', async (req, res) => {
    const { data: o } = await db.from('property_offers').select('proof_path').eq('id', uuid.parse(req.params.id)).maybeSingle();
    if (!o?.proof_path) throw notFound('No proof');
    await audit(req, 'offer.proof_viewed', 'property_offer', String(req.params.id));
    res.json({ url: signPrivateUrl(o.proof_path, 300) });
  });
  r.post('/offer-proofs/:id/:decision', async (req, res) => {
    const decision = z.enum(['reviewed', 'rejected']).parse(req.params.decision);
    const { note } = z.object({ note: z.string().max(500).optional() }).parse(req.body ?? {});
    if (decision === 'rejected' && !note) throw badRequest('Say why the proof was rejected');
    const id = uuid.parse(req.params.id);
    const { data: o } = await db.from('property_offers').update({ proof_status: decision, proof_note: note ?? null }).eq('id', id).select('id, agent_id, properties(title)').maybeSingle();
    if (!o) throw notFound('Offer not found');
    await db.from('offer_events').insert({ offer_id: id, actor_id: req.user.id, kind: 'proof_reviewed', note: `${decision}${note ? `: ${note}` : ''}` });
    if (decision === 'rejected') await db.from('property_transactions').update({ status: 'disputed' }).eq('offer_id', id).not('status', 'in', '(completed,cancelled)');
    await audit(req, `offer.proof_${decision}`, 'property_offer', id, { note: note ?? null });
    await notify(o.agent_id, 'offer', decision === 'reviewed' ? 'Owner acceptance reviewed' : 'Owner acceptance rejected', `${(o as any).properties?.title ?? 'Offer'}${note ? `: ${note}` : ''}`, { offerId: id });
    res.json({ ok: true });
  });

  // Commission disputes (money outcomes: full admins only — not in the manager allow-list).
  r.get('/commissions', async (req, res) => {
    const { status } = z.object({ status: z.enum(['disputed', 'funded', 'all']).default('disputed') }).parse(req.query);
    let q = db.from('commission_agreements').select('*, commission_splits(*, beneficiary:profiles!commission_splits_beneficiary_id_fkey(id, first_name, last_name)), property_transactions(id, status, kind, agreed_amount_kobo, agent_id, properties(title))').order('created_at', { ascending: false }).limit(200);
    if (status !== 'all') q = q.eq('status', status);
    const { data, error } = await q;
    res.json({ commissions: error ? [] : data ?? [] });
  });
  r.post('/commissions/:id/resolve', async (req, res) => {
    const b = z.object({ outcome: z.enum(['release', 'refund', 'partial_refund', 'reinstate']), refundKobo: z.number().int().positive().optional(), note: z.string().trim().min(5).max(2000) }).parse(req.body);
    const id = uuid.parse(req.params.id);
    const { data: ag } = await db.from('commission_agreements').select('*, commission_splits(beneficiary_id), property_transactions(agent_id)').eq('id', id).maybeSingle();
    if (!ag) throw notFound('Commission not found');
    if (ag.status !== 'disputed') throw conflict('Only disputed commissions are resolved here');
    let result: any = null;
    if (b.outcome === 'release') {
      if (!ag.escrow_id) throw badRequest('Nothing is held for this commission', 'NOT_HELD');
      await db.from('commission_agreements').update({ status: 'funded' }).eq('id', id);
      await db.from('commission_entries').update({ status: 'approved' }).eq('agreement_id', id).eq('status', 'disputed');
      result = await releaseCommission(id);
    } else if (b.outcome === 'refund' || b.outcome === 'partial_refund') {
      if (b.outcome === 'partial_refund' && !b.refundKobo) throw badRequest('Enter the refund amount');
      result = await refundCommission(id, `Dispute: ${b.note}`, b.outcome === 'partial_refund' ? b.refundKobo : undefined);
    } else {
      await db.from('commission_agreements').update({ status: ag.escrow_id ? 'funded' : 'agreed' }).eq('id', id);
      await db.from('commission_entries').update({ status: ag.escrow_id ? 'approved' : 'pending_approval' }).eq('agreement_id', id).eq('status', 'disputed');
    }
    await audit(req, 'commission.dispute_resolved', 'commission_agreement', id, { outcome: b.outcome, refundKobo: b.refundKobo ?? null, note: b.note, result });
    const parties = [ag.payer_id, (ag as any).property_transactions?.agent_id, ...((ag as any).commission_splits ?? []).map((s: any) => s.beneficiary_id)].filter(Boolean);
    for (const uid of [...new Set(parties)]) await notify(uid, 'dispute', 'Commission dispute decided', `${b.outcome.replace('_', ' ')}: ${b.note}`, { transactionId: ag.transaction_id });
    res.json({ ok: true, result });
  });

  // Collaboration (attribution) disputes.
  r.get('/collaborations', async (req, res) => {
    const { status } = z.object({ status: z.enum(['disputed', 'all']).default('disputed') }).parse(req.query);
    let q = db.from('agent_collaborations').select('*, properties(title), initiator:profiles!agent_collaborations_initiator_id_fkey(id, first_name, last_name), partner:profiles!agent_collaborations_partner_id_fkey(id, first_name, last_name)').order('created_at', { ascending: false }).limit(200);
    if (status === 'disputed') q = q.eq('status', 'disputed');
    const { data, error } = await q;
    res.json({ collaborations: error ? [] : data ?? [] });
  });
  r.post('/collaborations/:id/resolve', async (req, res) => {
    const b = z.object({ status: z.enum(['accepted', 'completed', 'cancelled']), note: z.string().trim().min(5).max(1000) }).parse(req.body);
    const id = uuid.parse(req.params.id);
    const { data: c } = await db.from('agent_collaborations').update({ status: b.status, cancelled_reason: b.note }).eq('id', id).eq('status', 'disputed').select('initiator_id, partner_id').maybeSingle();
    if (!c) throw notFound('Disputed collaboration not found');
    await audit(req, 'collaboration.dispute_resolved', 'agent_collaboration', id, { status: b.status, note: b.note });
    for (const uid of [c.initiator_id, c.partner_id]) await notify(uid, 'dispute', 'Collaboration dispute decided', b.note);
    res.json({ ok: true });
  });

  // Awards (measurable performance only).
  r.get('/agent-awards', async (_req, res) => {
    const { data, error } = await db.from('agent_awards').select(`*, agent:profiles!agent_awards_agent_id_fkey(${PERSON})`).order('created_at', { ascending: false }).limit(200);
    res.json({ awards: error ? [] : data ?? [] });
  });
  r.post('/agent-awards', async (req, res) => {
    const b = z.object({ agentId: uuid, award: z.enum(['agent_of_the_month', 'top_rental_agent', 'top_sales_agent', 'best_customer_experience', 'best_commercial_agent', 'most_reliable_agent', 'top_agency', 'rising_agent', 'best_developer_partner', 'highest_retention']),
      period: z.string().regex(/^\d{4}(-\d{2})?$/), note: z.string().min(5).max(500) }).parse(req.body);
    const { data, error } = await db.from('agent_awards').insert({ agent_id: b.agentId, award: b.award, period: b.period, note: b.note, awarded_by: req.user.id }).select().single();
    if (error) throw conflict('That award was already given for this period');
    await audit(req, 'agent.award_given', 'agent', b.agentId, b);
    await notify(b.agentId, 'announcement', 'You won an award 🏆', `${b.award.replace(/_/g, ' ')} (${b.period}). ${b.note}`);
    res.status(201).json({ award: data });
  });
  r.post('/agent-awards/:id/revoke', async (req, res) => {
    const { reason } = z.object({ reason: z.string().min(3).max(500) }).parse(req.body);
    const id = uuid.parse(req.params.id);
    await db.from('agent_awards').update({ revoked_at: new Date().toISOString() }).eq('id', id);
    await audit(req, 'agent.award_revoked', 'agent_award', id, { reason });
    res.json({ ok: true });
  });

  // Agent KPIs (§28).
  r.get('/agent-kpis', async (req, res) => {
    const { days } = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }).parse(req.query);
    const since = new Date(Date.now() - days * 864e5).toISOString();
    const safe = async <T>(p: PromiseLike<T>, fb: T): Promise<T> => { try { return await p; } catch { return fb; } };
    const [agents, props, leads, views, bk, vw, deals, entries, subs, disputes] = await Promise.all([
      safe(db.from('profiles').select('id, nin_verified, created_at').eq('role', 'agent').then((x) => x.data ?? []), [] as any[]),
      safe(db.from('properties').select('id, owner_id, status, authority_status, last_confirmed_at, availability_paused_at, profiles!properties_owner_id_fkey(role)').eq('status', 'approved').then((x) => (x.data ?? []).filter((p: any) => p.profiles?.role === 'agent')), [] as any[]),
      safe(db.from('agent_leads').select('id, owner_id, stage, created_at, first_response_at').gte('created_at', since).then((x) => x.data ?? []), [] as any[]),
      safe(db.from('property_views').select('id', { count: 'exact', head: true }).gte('created_at', since).then((x) => x.count ?? 0), 0),
      safe(db.from('bookings').select('id, status, attendance').gte('created_at', since).then((x) => x.data ?? []), [] as any[]),
      safe(db.from('agent_viewings').select('id, status').gte('created_at', since).then((x) => x.data ?? []), [] as any[]),
      safe(db.from('property_transactions').select('id, status, agreed_amount_kobo, agent_id, customer_id').gte('created_at', since).then((x) => x.data ?? []), [] as any[]),
      safe(db.from('commission_entries').select('amount_kobo, status, settled_via').gte('created_at', since).then((x) => x.data ?? []), [] as any[]),
      safe(db.from('subscriptions').select('subscription_plans!inner(audience, price_kobo)').eq('status', 'active').eq('subscription_plans.audience', 'agent').then((x) => x.data ?? []), [] as any[]),
      safe(db.from('commission_agreements').select('id', { count: 'exact', head: true }).eq('status', 'disputed').then((x) => x.count ?? 0), 0),
    ]);
    const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : 0);
    const activeIds = new Set([...leads.map((l: any) => l.owner_id), ...deals.map((d: any) => d.agent_id)]);
    const fresh = props.filter((p: any) => !p.availability_paused_at && Date.parse(p.last_confirmed_at ?? 0) > Date.now() - 30 * 864e5).length;
    const done = deals.filter((d: any) => d.status === 'completed');
    const responses = leads.filter((l: any) => l.first_response_at).map((l: any) => (Date.parse(l.first_response_at) - Date.parse(l.created_at)) / 60000).sort((a: number, b: number) => a - b);
    const inspected = leads.filter((l: any) => ['inspection_done', 'negotiation', 'documentation', 'won'].includes(l.stage)).length;
    const offered = leads.filter((l: any) => ['negotiation', 'documentation', 'won'].includes(l.stage)).length;
    const attended = bk.filter((b: any) => b.attendance === 'attended').length + vw.filter((v: any) => v.status === 'completed').length;
    const absent = bk.filter((b: any) => b.attendance === 'absent').length + vw.filter((v: any) => v.status === 'absent').length;
    const perCustomer = new Map<string, number>(); for (const d of done) if (d.customer_id) perCustomer.set(d.customer_id, (perCustomer.get(d.customer_id) ?? 0) + 1);
    res.json({ days,
      top5: { verifiedInventory: props.filter((p: any) => ['submitted', 'reviewed'].includes(p.authority_status)).length, qualifiedLeads: leads.filter((l: any) => !['new', 'contacted', 'lost'].includes(l.stage)).length,
        inspectionToOffer: pct(offered, inspected), completedTransactions: done.length, repeatCustomerRate: pct([...perCustomer.values()].filter((n) => n > 1).length, perCustomer.size) },
      agents: { total: agents.length, verified: agents.filter((a: any) => a.nin_verified).length, active: activeIds.size, newRegistrations: agents.filter((a: any) => a.created_at >= since).length },
      inventory: { activeListings: props.length, authorityOnFile: props.filter((p: any) => ['submitted', 'reviewed'].includes(p.authority_status)).length, availabilityRate: pct(fresh, props.length) },
      demand: { listingViews: views, enquiries: leads.length, medianResponseMinutes: responses.length ? Math.round(responses[Math.floor(responses.length / 2)]) : null, inspectionRequests: bk.length + vw.length, attendanceRate: pct(attended, attended + absent) },
      deals: { completed: done.length, valueKobo: done.reduce((s: number, d: any) => s + Number(d.agreed_amount_kobo), 0), offerConversion: pct(offered, leads.length) },
      money: { commissionKobo: entries.filter((e: any) => e.status === 'paid').reduce((s: number, e: any) => s + Number(e.amount_kobo), 0),
        collectedByRentCreebKobo: entries.filter((e: any) => e.status === 'paid' && e.settled_via === 'rentcreeb').reduce((s: number, e: any) => s + Number(e.amount_kobo), 0),
        subscriptionMrrKobo: subs.reduce((s: number, x: any) => s + Number(x.subscription_plans?.price_kobo ?? 0), 0), paidPlans: subs.length },
      quality: { commissionDisputes: disputes },
    });
  });
}
