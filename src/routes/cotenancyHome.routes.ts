import { getFees } from '../services/fees';
import { Router, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { fillClauses, savedTemplate } from '../services/agreementTemplates';
import PDFDocument from 'pdfkit';
import { randomBytes } from 'node:crypto';
import { db, unwrap } from '../lib/supabase';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { fullName, uuid } from '../lib/common';
import { authenticate } from '../middleware/auth';
import { createPayment } from '../services/payments';
import {
  AGREEMENT_TITLE, addPeriod, agreementClauses, coTenancyValues, agreementHash, dayBefore, exitSettlement, iso, logActivity, noticeDaysFor, placementFeeInfo, placementFeeKobo,
  refreshGroup, refreshListing, soft, tell, type AgreementFields,
} from '../services/coTenancy';

/**
 * Co-Tenancy household (migration 058): the active co-tenancy dashboard, agreements and signatures, each person's
 * obligations and payments (online → payee's wallet; offline → counts once the payee confirms), shared expenses,
 * household board, exit requests, replacements, renewal, disputes and blocking.
 */
const r = Router();
const U: RequestHandler[] = [authenticate];
const nm = (p: any) => fullName(p ?? {}) || 'RentCreeb user';
const PERSON = 'id, first_name, last_name, avatar_url, nin_verified';
const privatePath = (uid: string) => z.string().startsWith(`user-docs/${uid}/`).max(500);
const today = () => iso(new Date());
const LIVE_MEMBER = ['pending', 'active', 'exiting'];

/** The caller's place in a household: member (any live status, or left: read-only), lead, or landlord. */
async function groupFor(userId: string, groupId: string) {
  const { data: g } = await db.from('co_tenancy_groups').select('*').eq('id', uuid.parse(groupId)).maybeSingle();
  if (!g) throw notFound('Household not found');
  const { data: me } = await db.from('co_tenancy_members').select('*').eq('group_id', g.id).eq('user_id', userId).order('joined_at', { ascending: false }).limit(1).maybeSingle();
  const landlord = g.landlord_id === userId;
  if (!me && !landlord && g.lead_id !== userId) throw notFound('Household not found');
  const live = !!me && LIVE_MEMBER.includes(me.status);
  return { g, me: me as any, landlord, lead: g.lead_id === userId, live, canManage: g.lead_id === userId || landlord };
}
async function membersOf(groupId: string) {
  return (await soft(db.from('co_tenancy_members').select(`*, user:profiles!co_tenancy_members_user_id_fkey(${PERSON}, phone), room:co_tenancy_rooms(id, name, bathroom, arrangement)`).eq('group_id', groupId).order('joined_at'), [] as any[])) as any[];
}

// ───────── Dashboard ─────────
r.get('/groups/mine', ...U, async (req, res) => {
  const rows = await soft(db.from('co_tenancy_members').select('id, status, role, share_kobo, group:co_tenancy_groups(id, name, status, kind, frequency, start_date, end_date, landlord_id)').eq('user_id', req.user.id).in('status', [...LIVE_MEMBER, 'left']).order('joined_at', { ascending: false }), [] as any[]);
  res.json({ households: rows });
});
r.get('/groups/:id', ...U, async (req, res) => {
  const { g, me, landlord, canManage, live } = await groupFor(req.user.id, String(req.params.id));
  const [members, obligations, agreement, exits, expenses, landlordP, listing, posts] = await Promise.all([
    membersOf(g.id),
    soft(db.from('co_tenancy_obligations').select('*').eq('group_id', g.id).neq('status', 'cancelled').order('due_date'), [] as any[]),
    soft(db.from('co_tenancy_agreements').select('id, version, status, title, created_at, signed_at, co_tenancy_signatures(user_id, party_role, signed_at)').eq('group_id', g.id).in('status', ['sent', 'signed']).order('version', { ascending: false }).limit(1).maybeSingle(), null as any),
    soft(db.from('co_tenancy_exit_requests').select('*, user:profiles!co_tenancy_exit_requests_user_id_fkey(first_name, last_name), co_tenancy_replacements(id, status, listing_id, incoming_user_id, starts_on)').eq('group_id', g.id).order('created_at', { ascending: false }).limit(20), [] as any[]),
    soft(db.from('co_tenancy_expenses').select('id, amount_kobo, status, shares').eq('group_id', g.id).eq('status', 'open'), [] as any[]),
    g.landlord_id ? soft(db.from('profiles').select(PERSON).eq('id', g.landlord_id).maybeSingle(), null as any) : Promise.resolve(null),
    g.listing_id ? soft(db.from('co_tenancy_listings').select('id, title, address, neighbourhood, lga, state, photos, model, rent_payee, creator_id, status').eq('id', g.listing_id).maybeSingle(), null as any) : Promise.resolve(null),
    soft(db.from('co_tenancy_posts').select('id', { count: 'exact', head: false }).eq('group_id', g.id).gte('created_at', new Date(Date.now() - 7 * 864e5).toISOString()), [] as any[]),
  ]);
  const obs = obligations as any[];
  // Funding of the current period: never "paid" because one person paid.
  const t = today();
  const rentNow = obs.filter((o) => o.kind === 'rent' && (!o.period_start || o.period_start <= t) && (!o.period_end || o.period_end >= t));
  const required = obs.filter((o) => o.required_for_activation && !['paid', 'waived'].includes(o.status));
  const funding = {
    expectedKobo: rentNow.reduce((s, o) => s + Number(o.amount_kobo), 0), paidKobo: rentNow.reduce((s, o) => s + Number(o.paid_kobo), 0),
    fullyFunded: rentNow.length > 0 && rentNow.every((o) => ['paid', 'waived'].includes(o.status)) && required.length === 0,
    perMember: (members as any[]).filter((m) => LIVE_MEMBER.includes(m.status)).map((m) => {
      const mine = rentNow.filter((o) => o.member_id === m.id);
      return { memberId: m.id, userId: m.user_id, name: m.user?.first_name ?? 'Member', shareKobo: Number(m.share_kobo), status: mine.length ? (mine.every((o) => o.status === 'paid') ? 'paid' : mine.some((o) => o.status === 'overdue') ? 'overdue' : 'pending') : 'not_due', paidKobo: mine.reduce((s, o) => s + Number(o.paid_kobo), 0) };
    }),
  };
  const myOpen = me ? obs.filter((o) => o.user_id === req.user.id && ['due', 'partially_paid', 'overdue'].includes(o.status)) : [];
  const showContact = live || landlord;
  res.json({
    group: g, role: landlord ? 'landlord' : canManage ? 'lead' : 'member', me, listing,
    members: (members as any[]).map((m) => ({ ...m, user: { ...m.user, phone: showContact && m.status !== 'left' ? m.user?.phone : null } })),
    landlord: landlordP, agreement, exits, funding,
    myObligations: myOpen, myOutstandingKobo: myOpen.reduce((s, o) => s + Number(o.amount_kobo) - Number(o.paid_kobo), 0),
    openExpenses: (expenses as any[]).length, recentPosts: (posts as any[]).length,
    renewal: g.renewal, ...(await getFees().then(() => { const i = placementFeeInfo(); return { placementFeeKobo: i.kobo, placementFeeLabel: i.label }; })),
  });
});

/** Shares before the agreement (search groups that found a home, or a lead adjusting a pending member). Never assumed equal. */
r.put('/groups/:id/shares', ...U, async (req, res) => {
  const b = z.object({ totalRentKobo: z.number().int().positive().optional(), shares: z.array(z.object({ memberId: uuid, shareKobo: z.number().int().min(0), depositKobo: z.number().int().min(0).default(0) })).min(1).max(20) }).parse(req.body);
  const { g, canManage } = await groupFor(req.user.id, String(req.params.id));
  if (!canManage) throw forbidden('Only the household lead or landlord sets shares');
  const ms = (await membersOf(g.id)).filter((m) => LIVE_MEMBER.includes(m.status));
  const total = b.totalRentKobo ?? Number(g.total_rent_kobo ?? 0);
  for (const s of b.shares) {
    const m = ms.find((x) => x.id === s.memberId);
    if (!m) throw badRequest('Unknown member');
    if (m.status !== 'pending' && g.status !== 'pending_agreement') throw badRequest(`${m.user?.first_name ?? 'A member'}’s share is set by the signed agreement`, 'LOCKED');
  }
  const sum = ms.reduce((s, m) => s + Number(b.shares.find((x) => x.memberId === m.id)?.shareKobo ?? m.share_kobo), 0);
  if (total && sum !== total && g.structure === 'joint_tenancy') throw badRequest(`The shares add up to ₦${(sum / 100).toLocaleString('en-NG')}, not the total rent of ₦${(total / 100).toLocaleString('en-NG')}.`, 'SPLIT_MISMATCH');
  for (const s of b.shares) await db.from('co_tenancy_members').update({ share_kobo: s.shareKobo, deposit_kobo: s.depositKobo }).eq('id', s.memberId);
  if (b.totalRentKobo) await db.from('co_tenancy_groups').update({ total_rent_kobo: b.totalRentKobo, updated_at: new Date().toISOString() }).eq('id', g.id);
  await logActivity({ groupId: g.id, actorId: req.user.id, action: 'shares.set', detail: { shares: b.shares } });
  res.json({ ok: true });
});

/** A joint search group applies for a home on RentCreeb; the owner decides. */
r.post('/groups/:id/apply-property', ...U, async (req, res) => {
  const b = z.object({ propertyId: uuid, message: z.string().trim().max(1000).optional() }).parse(req.body);
  const { g, me } = await groupFor(req.user.id, String(req.params.id));
  if (g.kind !== 'search_group' || g.lead_id !== req.user.id) throw forbidden('Only the group lead applies for the group');
  if (!['forming', 'searching'].includes(g.status)) throw badRequest('The group already applied', 'BAD_STATE');
  const { data: p } = await db.from('properties').select('id, title, owner_id, status, price_kobo').eq('id', b.propertyId).maybeSingle();
  if (!p || p.status !== 'approved') throw notFound('Property not available');
  const ms = (await membersOf(g.id)).filter((m) => m.status === 'active');
  if (ms.length < 2) throw badRequest('Add at least one other person to the group first');
  if (ms.some((m) => !m.user?.nin_verified)) throw badRequest('Everyone in the group must verify their identity first', 'NOT_VERIFIED');
  await db.from('co_tenancy_groups').update({ status: 'applied', target_property_id: p.id, total_rent_kobo: g.total_rent_kobo ?? p.price_kobo, updated_at: new Date().toISOString() }).eq('id', g.id);
  await db.from('co_tenancy_approvals').insert({ kind: 'joint_application', group_id: g.id, listing_id: g.listing_id, requested_by: req.user.id, approver_id: p.owner_id, note: b.message ?? null });
  void tell(p.owner_id, 'Joint rental application', `${ms.length} verified people want to rent ${p.title} together. Review them in Co-Tenancy.`, { coGroupId: g.id });
  for (const m of ms) if (m.user_id !== req.user.id) void tell(m.user_id, 'Your group applied', `${nm(req.user)} applied for ${p.title} for the group.`, { coGroupId: g.id });
  await logActivity({ groupId: g.id, actorId: me?.user_id ?? req.user.id, action: 'group.applied', detail: { propertyId: p.id } });
  res.json({ status: 'applied' });
});
r.post('/groups/:id/searching', ...U, async (req, res) => {
  const { g } = await groupFor(req.user.id, String(req.params.id));
  if (g.kind !== 'search_group' || g.lead_id !== req.user.id || g.status !== 'forming') throw badRequest('Nothing to change', 'BAD_STATE');
  await db.from('co_tenancy_groups').update({ status: 'searching', updated_at: new Date().toISOString() }).eq('id', g.id);
  res.json({ status: 'searching' });
});

// ───────── Agreements ─────────
r.post('/groups/:id/agreement', ...U, async (req, res) => {
  const b = z.object({ startDate: z.string().date(), endDate: z.string().date().nullable().optional(), noticeDays: z.number().int().min(7).max(365).optional(), houseRules: z.string().trim().max(3000).optional(), visitors: z.string().trim().max(600).optional() }).parse(req.body);
  const { g, canManage } = await groupFor(req.user.id, String(req.params.id));
  if (!canManage) throw forbidden('Only the household lead or landlord prepares the agreement');
  if (g.kind !== 'household') throw badRequest('Find a home first: agreements are for households');
  if (b.endDate && b.endDate <= b.startDate) throw badRequest('The end date must be after the start date');
  const all = await membersOf(g.id);
  // People leaving whose replacement is being added drop out of the new version.
  const { data: reps } = await db.from('co_tenancy_replacements').select('status, co_tenancy_exit_requests!inner(member_id, group_id)').eq('co_tenancy_exit_requests.group_id', g.id).in('status', ['agreement_pending', 'landlord_pending', 'candidate']);
  const outgoing = new Set((reps ?? []).map((x: any) => x.co_tenancy_exit_requests?.member_id));
  const parties = all.filter((m) => ['pending', 'active', 'exiting'].includes(m.status) && !outgoing.has(m.id));
  if (!parties.some((m) => m.status === 'pending')) throw badRequest('There’s nobody new to add. Agreements are created when someone joins or is replaced.', 'NOTHING_TO_SIGN');
  if (parties.length < 2 && !g.landlord_id) throw badRequest('An agreement needs at least two parties');
  const { data: listing } = g.listing_id ? await db.from('co_tenancy_listings').select('*, co_tenancy_rooms(shared_facilities)').eq('id', g.listing_id).maybeSingle() : { data: null as any };
  const { data: landlordP } = g.landlord_id ? await db.from('profiles').select('first_name, last_name').eq('id', g.landlord_id).maybeSingle() : { data: null as any };
  const consent = g.landlord_id ? 'signs' : listing?.permission_basis === 'landlord_consent_document' && listing?.permission_status === 'approved' ? 'document' : 'none';
  const endDate = b.endDate ?? g.end_date ?? (g.frequency === 'yearly' ? dayBefore(addPeriod(b.startDate, 'yearly')) : null);
  const fields: AgreementFields = {
    propertyAddress: listing?.address || [listing?.neighbourhood, listing?.lga].filter(Boolean).join(', ') || g.name, state: listing?.state ?? 'Lagos', structure: g.structure,
    startDate: b.startDate, endDate, frequency: g.frequency, totalRentKobo: g.total_rent_kobo ? Number(g.total_rent_kobo) : null,
    noticeDays: b.noticeDays ?? (g.frequency === 'monthly' ? 30 : 90),
    landlord: g.landlord_id || consent === 'document' ? { name: landlordP ? nm(landlordP) : 'the Landlord', onPlatform: !!g.landlord_id, consent: consent as any } : null,
    parties: parties.map((m) => ({ userId: m.user_id, name: nm(m.user), role: m.role === 'lead' ? 'co_tenant' : m.role, room: m.room?.name ?? null, shareKobo: Number(m.share_kobo), depositKobo: Number(m.deposit_kobo) })),
    utilities: listing?.utilities_note ?? null, maintenance: listing?.maintenance_note ?? null,
    sharedSpaces: [...new Set(((listing?.co_tenancy_rooms ?? []) as any[]).flatMap((x) => x.shared_facilities ?? []))] as string[],
    houseRules: b.houseRules ?? g.house_rules ?? null, visitors: b.visitors ?? listing?.household?.visitorPolicy ?? null,
  };
  if (g.structure === 'approved_occupancy' && !fields.parties.some((p) => p.role === 'primary_tenant')) throw badRequest('An occupancy agreement needs the primary tenant as a party');
  // The listing creator's own edited template (Agreement templates) when they have one, else the standard.
  const mine = await savedTemplate(listing?.creator_id ?? req.user.id, g.structure);
  const clauses = mine ? fillClauses(mine.clauses, coTenancyValues(fields)) : agreementClauses(fields);
  const hash = agreementHash(fields, clauses);
  const { data: last } = await db.from('co_tenancy_agreements').select('version').eq('group_id', g.id).order('version', { ascending: false }).limit(1).maybeSingle();
  await db.from('co_tenancy_agreements').update({ status: 'void' }).eq('group_id', g.id).eq('status', 'sent');
  const ag = unwrap(await db.from('co_tenancy_agreements').insert({ group_id: g.id, version: Number(last?.version ?? 0) + 1, structure: g.structure, title: mine?.title ?? AGREEMENT_TITLE[g.structure as keyof typeof AGREEMENT_TITLE], fields, clauses, content_hash: hash, created_by: req.user.id }).select().single());
  const sigs = [...fields.parties.map((p) => ({ agreement_id: ag.id, user_id: p.userId, party_role: p.role })), ...(g.landlord_id ? [{ agreement_id: ag.id, user_id: g.landlord_id, party_role: 'landlord' }] : [])];
  await db.from('co_tenancy_signatures').insert(sigs);
  await db.from('co_tenancy_groups').update({ house_rules: fields.houseRules, start_date: g.start_date ?? b.startDate, end_date: endDate, status: g.status === 'active' ? g.status : 'pending_agreement', updated_at: new Date().toISOString() }).eq('id', g.id);
  // Each incoming person's own obligations, payable once everyone has signed.
  const payee = (kind: string) => {
    if (kind === 'platform_fee') return null;
    if (kind === 'agency_fee' || kind === 'agreement_fee') return listing?.creator_id ?? g.lead_id;
    return listing?.rent_payee === 'primary_tenant' ? (parties.find((p) => p.role === 'primary_tenant')?.user_id ?? g.lead_id) : (g.landlord_id ?? g.lead_id);
  };
  await getFees();
  for (const m of parties.filter((x) => x.status === 'pending')) {
    const { count } = await db.from('co_tenancy_obligations').select('id', { count: 'exact', head: true }).eq('member_id', m.id).eq('required_for_activation', true).neq('status', 'cancelled');
    if (count) continue;
    const start = m.starts_on && m.starts_on > b.startDate ? m.starts_on : b.startDate;
    const lines = [
      { kind: 'rent', label: `Rent: ${m.room?.name ?? 'your share'}`, amount: Number(m.share_kobo), period_start: start, period_end: dayBefore(addPeriod(start, g.frequency)) },
      { kind: 'deposit', label: 'Security deposit', amount: Number(m.deposit_kobo) },
      { kind: 'agency_fee', label: 'Agency fee', amount: Number(listing?.agency_fee_kobo ?? 0) },
      { kind: 'agreement_fee', label: 'Agreement / legal fee', amount: Number(listing?.agreement_fee_kobo ?? 0) },
      { kind: 'platform_fee', label: 'RentCreeb placement fee', amount: placementFeeKobo(Number(m.share_kobo)) },
    ].filter((x) => x.amount > 0 && payee(x.kind) !== m.user_id);
    if (lines.length) await db.from('co_tenancy_obligations').insert(lines.map((x) => ({ group_id: g.id, member_id: m.id, user_id: m.user_id, payee_id: payee(x.kind), kind: x.kind, label: x.label, amount_kobo: x.amount, due_date: start, period_start: (x as any).period_start ?? null, period_end: (x as any).period_end ?? null, required_for_activation: true })));
  }
  for (const s of sigs) if (s.user_id !== req.user.id) void tell(s.user_id, 'Agreement ready to sign', `${ag.title} for ${g.name} is ready. Read it and sign in the app.`, { coGroupId: g.id, coAgreementId: ag.id });
  await logActivity({ groupId: g.id, actorId: req.user.id, action: 'agreement.generated', detail: { version: ag.version, hash } });
  await refreshGroup(g.id);
  res.status(201).json({ agreement: ag });
});
async function agreementFor(userId: string, id: string) {
  const { data: ag } = await db.from('co_tenancy_agreements').select('*, co_tenancy_signatures(*)').eq('id', uuid.parse(id)).maybeSingle();
  if (!ag) throw notFound('Agreement not found');
  const ctx = await groupFor(userId, ag.group_id);
  return { ag: ag as any, ...ctx };
}
r.get('/agreements/:id', ...U, async (req, res) => {
  const { ag, g } = await agreementFor(req.user.id, String(req.params.id));
  const { data: history } = await db.from('co_tenancy_agreements').select('id, version, status, created_at, signed_at').eq('group_id', g.id).order('version', { ascending: false });
  res.json({ agreement: { ...ag, signatures: (ag.co_tenancy_signatures ?? []).map((s: any) => ({ userId: s.user_id, role: s.party_role, signature: s.signature, signedAt: s.signed_at })), co_tenancy_signatures: undefined },
    mySignature: (ag.co_tenancy_signatures ?? []).find((s: any) => s.user_id === req.user.id) ?? null, history: history ?? [],
    hashOk: ag.content_hash === agreementHash(ag.fields, ag.clauses), note: 'This template is a starting point and not legal advice. Ask a property lawyer about anything unusual.' });
});
r.post('/agreements/:id/sign', ...U, async (req, res) => {
  const { signature } = z.object({ signature: z.string().trim().min(3).max(120) }).parse(req.body);
  const { ag, g } = await agreementFor(req.user.id, String(req.params.id));
  if (ag.status !== 'sent') throw badRequest('This agreement can’t be signed', 'BAD_STATE');
  if (ag.content_hash !== agreementHash(ag.fields, ag.clauses)) throw conflict('This agreement changed after it was prepared. Ask for a new version.', 'CHANGED');
  const mine = (ag.co_tenancy_signatures ?? []).find((s: any) => s.user_id === req.user.id);
  if (!mine) throw forbidden('You aren’t a party to this agreement');
  if (mine.signed_at) throw badRequest('You already signed');
  if (mine.party_role !== 'landlord' && !(req.user.nin_verified || req.user.verification_status === 'verified')) throw forbidden('Verify your identity before signing', 'VERIFICATION_REQUIRED');
  const now = new Date().toISOString();
  await db.from('co_tenancy_signatures').update({ signature, signed_at: now, meta: { ip: req.ip, userAgent: String(req.headers['user-agent'] ?? '').slice(0, 200), hash: ag.content_hash, method: 'in_app' } }).eq('id', mine.id).is('signed_at', null);
  const { data: left } = await db.from('co_tenancy_signatures').select('id').eq('agreement_id', ag.id).is('signed_at', null);
  await logActivity({ groupId: g.id, actorId: req.user.id, action: 'agreement.signed', detail: { version: ag.version } });
  if (!(left ?? []).length) {
    const { data: done } = await db.from('co_tenancy_agreements').update({ status: 'signed', signed_at: now }).eq('id', ag.id).eq('status', 'sent').select('id').maybeSingle();
    if (done) {
      await db.from('co_tenancy_agreements').update({ status: 'superseded' }).eq('group_id', g.id).eq('status', 'signed').neq('id', ag.id);
      await db.from('co_tenancy_groups').update({ start_date: g.start_date ?? ag.fields.startDate, end_date: ag.fields.endDate ?? g.end_date, updated_at: now }).eq('id', g.id);
      for (const s of ag.co_tenancy_signatures ?? []) void tell(s.user_id, 'Agreement signed by everyone', `${ag.title} for ${g.name} is signed. ${s.party_role === 'landlord' ? '' : 'Pay your share to activate your place.'}`.trim(), { coGroupId: g.id, coAgreementId: ag.id });
      await logActivity({ groupId: g.id, action: 'agreement.completed', detail: { version: ag.version } });
    }
  } else for (const s of ag.co_tenancy_signatures ?? []) if (s.user_id !== req.user.id && !s.signed_at) void tell(s.user_id, 'Waiting for your signature', `${nm(req.user)} signed the agreement for ${g.name}.`, { coGroupId: g.id, coAgreementId: ag.id });
  await refreshGroup(g.id);
  res.json({ signed: true, complete: !(left ?? []).length });
});
function pdfResponse(res: Response, filename: string) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  const doc = new PDFDocument({ margin: 50, size: 'A4' });
  doc.pipe(res);
  doc.fontSize(20).fillColor('#2563eb').text('RentCreeb', { continued: false }).fillColor('#000');
  return doc;
}
r.get('/agreements/:id/pdf', ...U, async (req, res) => {
  const { ag } = await agreementFor(req.user.id, String(req.params.id));
  const { data: people } = await db.from('profiles').select('id, first_name, last_name').in('id', (ag.co_tenancy_signatures ?? []).map((s: any) => s.user_id));
  const doc = pdfResponse(res, `co-tenancy-agreement-v${ag.version}.pdf`);
  doc.moveDown(0.5).fontSize(16).text(ag.title, { align: 'center' }).moveDown(0.2);
  doc.fontSize(9).fillColor('#666').text(`Version ${ag.version} · ${ag.status === 'signed' ? `Signed electronically on RentCreeb, ${new Date(ag.signed_at).toLocaleDateString('en-NG')}` : `Status: ${ag.status}`}`, { align: 'center' }).fillColor('#000').moveDown(1);
  (ag.clauses as { heading: string; body: string }[]).forEach((c, i) => { doc.fontSize(11.5).text(`${i + 1}. ${c.heading}`).moveDown(0.2); doc.fontSize(10.5).text(c.body, { align: 'justify' }).moveDown(0.7); });
  doc.moveDown(0.6).fontSize(12).text('Signatures').moveDown(0.3);
  for (const s of ag.co_tenancy_signatures ?? []) {
    const p = (people ?? []).find((x: any) => x.id === s.user_id);
    doc.fontSize(10.5).fillColor('#666').text(`${s.party_role.replace('_', ' ')}: ${p ? nm(p) : ''}`, { continued: true }).fillColor('#000').text(`   ${s.signed_at ? `${s.signature} · ${new Date(s.signed_at).toLocaleString('en-NG')}` : 'not signed'}`).moveDown(0.3);
  }
  doc.moveDown(0.5).fontSize(8).fillColor('#888').text(`Document fingerprint (SHA-256): ${ag.content_hash}`).text('Template prepared by RentCreeb as a starting point; not legal advice.');
  doc.end();
});

// ───────── Money ─────────
r.get('/groups/:id/payments', ...U, async (req, res) => {
  const { g, landlord, canManage } = await groupFor(req.user.id, String(req.params.id));
  const [obligations, payments] = await Promise.all([
    soft(db.from('co_tenancy_obligations').select(`*, payer:profiles!co_tenancy_obligations_user_id_fkey(first_name, last_name)`).eq('group_id', g.id).neq('status', 'cancelled').order('due_date', { ascending: false }).limit(300), [] as any[]),
    soft(db.from('co_tenancy_payments').select('id, obligation_id, payer_id, amount_kobo, source, status, method, reference, created_at, confirmed_at, reject_reason, co_tenancy_obligations!inner(group_id, payee_id, label)').eq('co_tenancy_obligations.group_id', g.id).order('created_at', { ascending: false }).limit(300), [] as any[]),
  ]);
  // Everyone sees the household's totals and each person's status; amounts owed to/by others are visible to the lead and landlord.
  const see = (o: any) => canManage || landlord || o.user_id === req.user.id || o.payee_id === req.user.id;
  res.json({
    obligations: (obligations as any[]).map((o) => (see(o) ? o : { id: o.id, kind: o.kind, label: o.label, status: o.status, due_date: o.due_date, payer: o.payer, user_id: o.user_id })),
    payments: (payments as any[]).filter((p) => see({ user_id: p.payer_id, payee_id: p.co_tenancy_obligations?.payee_id })).map((p) => ({ ...p, label: p.co_tenancy_obligations?.label, toConfirm: p.status === 'pending' && p.co_tenancy_obligations?.payee_id === req.user.id, co_tenancy_obligations: undefined })),
  });
});
async function obligationFor(userId: string, id: string) {
  const { data: o } = await db.from('co_tenancy_obligations').select('*').eq('id', uuid.parse(id)).maybeSingle();
  if (!o) throw notFound('Payment item not found');
  if (o.user_id !== userId && o.payee_id !== userId) throw notFound('Payment item not found');
  return o as any;
}
async function payableCheck(o: any) {
  if (!['due', 'partially_paid', 'overdue'].includes(o.status)) throw badRequest('Nothing to pay', 'BAD_STATE');
  if (o.required_for_activation) {
    const { data: ag } = await db.from('co_tenancy_agreements').select('status').eq('group_id', o.group_id).in('status', ['sent', 'signed']).order('version', { ascending: false }).limit(1).maybeSingle();
    if (ag?.status !== 'signed') throw badRequest('Everyone must sign the agreement before move-in payments open', 'SIGN_FIRST');
  }
}
r.post('/obligations/:id/pay', ...U, async (req, res) => {
  const b = z.object({ callbackUrl: z.string().url().max(500).optional() }).parse(req.body ?? {});
  const o = await obligationFor(req.user.id, String(req.params.id));
  if (o.user_id !== req.user.id) throw forbidden('Only the person who owes this can pay it');
  await payableCheck(o);
  const remaining = Number(o.amount_kobo) - Number(o.paid_kobo);
  if (remaining < 10000) throw badRequest('The remaining amount is too small to pay by card. Record it as an offline payment.');
  const { data: pend } = await db.from('co_tenancy_payments').select('id').eq('obligation_id', o.id).eq('status', 'pending').limit(1);
  if ((pend ?? []).length) throw conflict('A recorded payment is waiting for confirmation. Wait for it before paying again.', 'PENDING_CONFIRMATION');
  const payment = await createPayment(req.user, 'cotenancy', remaining, { cotenancy_obligation_id: o.id }, { callbackUrl: b.callbackUrl });
  await logActivity({ groupId: o.group_id, actorId: req.user.id, action: 'payment.started', detail: { obligationId: o.id, amountKobo: remaining } });
  res.json({ payment });
});
r.post('/obligations/:id/offline', ...U, async (req, res) => {
  const b = z.object({ amountKobo: z.number().int().positive(), method: z.enum(['bank_transfer', 'cash', 'pos', 'other']), reference: z.string().trim().max(120).optional(), note: z.string().trim().max(500).optional(), evidencePath: z.string().max(500).optional() }).parse(req.body);
  const o = await obligationFor(req.user.id, String(req.params.id));
  if (o.user_id !== req.user.id) throw forbidden('Only the person who owes this records a payment');
  if (!o.payee_id) throw badRequest('RentCreeb’s fee can only be paid in the app');
  if (b.evidencePath) privatePath(req.user.id).parse(b.evidencePath);
  await payableCheck(o);
  if (b.amountKobo > Number(o.amount_kobo) - Number(o.paid_kobo)) throw badRequest('That’s more than what’s left to pay');
  // Payments still waiting for confirmation count too, so one transfer can't be recorded (and confirmed) twice.
  const { data: waiting } = await db.from('co_tenancy_payments').select('amount_kobo').eq('obligation_id', o.id).eq('status', 'pending');
  const pendingKobo = (waiting ?? []).reduce((s, x) => s + Number(x.amount_kobo), 0);
  if (pendingKobo && b.amountKobo > Number(o.amount_kobo) - Number(o.paid_kobo) - pendingKobo) throw badRequest('You already recorded a payment for this that’s waiting to be confirmed', 'PENDING');
  const p = unwrap(await db.from('co_tenancy_payments').insert({ obligation_id: o.id, payer_id: req.user.id, amount_kobo: b.amountKobo, source: 'offline', method: b.method, reference: b.reference ?? null, note: b.note ?? null, evidence_path: b.evidencePath ?? null }).select().single());
  void tell(o.payee_id, 'Confirm a payment', `${nm(req.user)} says they paid ₦${(b.amountKobo / 100).toLocaleString('en-NG')} for ${o.label}. It counts once you confirm.`, { coGroupId: o.group_id }, 'cotenancy_payment');
  await logActivity({ groupId: o.group_id, actorId: req.user.id, action: 'payment.recorded_offline', detail: { obligationId: o.id, amountKobo: b.amountKobo } });
  res.status(201).json({ payment: p, note: 'Recorded. It counts once the person you paid confirms it.' });
});
r.post('/co-payments/:id/decide', ...U, async (req, res) => {
  const b = z.object({ confirm: z.boolean(), reason: z.string().trim().max(500).optional() }).parse(req.body);
  const { data: p } = await db.from('co_tenancy_payments').select('*, co_tenancy_obligations(*)').eq('id', uuid.parse(req.params.id)).maybeSingle();
  const o = (p as any)?.co_tenancy_obligations;
  if (!p || !o || o.payee_id !== req.user.id) throw notFound('Payment not found');
  if (p.status !== 'pending') throw badRequest('Already decided', 'BAD_STATE');
  if (!b.confirm && (!b.reason || b.reason.length < 3)) throw badRequest('Say why you can’t confirm it');
  const now = new Date().toISOString();
  const { data: done } = await db.from('co_tenancy_payments').update({ status: b.confirm ? 'confirmed' : 'rejected', confirmed_by: req.user.id, confirmed_at: now, reject_reason: b.confirm ? null : b.reason }).eq('id', p.id).eq('status', 'pending').select('id').maybeSingle();
  if (!done) throw conflict('Already decided');
  if (b.confirm) await db.rpc('co_tenancy_apply_payment', { p_obligation: o.id, p_amount: Number(p.amount_kobo) });
  void tell(p.payer_id, b.confirm ? 'Payment confirmed' : 'Payment not confirmed', b.confirm ? `${o.label}: ₦${(Number(p.amount_kobo) / 100).toLocaleString('en-NG')} confirmed.` : `${o.label}: ${b.reason}. Talk to them, or open a dispute if you disagree.`, { coGroupId: o.group_id }, 'cotenancy_payment');
  await logActivity({ groupId: o.group_id, actorId: req.user.id, action: b.confirm ? 'payment.offline_confirmed' : 'payment.offline_rejected', detail: { paymentId: p.id } });
  await refreshGroup(o.group_id);
  res.json({ status: b.confirm ? 'confirmed' : 'rejected' });
});
/** The person receiving a charge can waive it (with a reason). Nobody can waive what they owe themselves. */
r.post('/obligations/:id/waive', ...U, async (req, res) => {
  const { reason } = z.object({ reason: z.string().trim().min(3).max(500) }).parse(req.body);
  const o = await obligationFor(req.user.id, String(req.params.id));
  if (o.payee_id !== req.user.id) throw forbidden('Only the person receiving this can waive it');
  if (!['due', 'partially_paid', 'overdue'].includes(o.status)) throw badRequest('Nothing to waive', 'BAD_STATE');
  await db.from('co_tenancy_obligations').update({ status: 'waived' }).eq('id', o.id);
  void tell(o.user_id, 'Charge waived', `${o.label} was waived: ${reason}`, { coGroupId: o.group_id }, 'cotenancy_payment');
  await logActivity({ groupId: o.group_id, actorId: req.user.id, action: 'obligation.waived', detail: { obligationId: o.id, reason } });
  await refreshGroup(o.group_id);
  res.json({ status: 'waived' });
});
r.get('/obligations/:id/receipt', ...U, async (req, res) => {
  const o = await obligationFor(req.user.id, String(req.params.id));
  if (o.status !== 'paid') throw badRequest('Receipts are issued once paid in full');
  const [{ data: payer }, { data: payee }, { data: pays }, { data: g }] = await Promise.all([
    db.from('profiles').select('first_name, last_name').eq('id', o.user_id).maybeSingle(),
    o.payee_id ? db.from('profiles').select('first_name, last_name').eq('id', o.payee_id).maybeSingle() : Promise.resolve({ data: null as any }),
    db.from('co_tenancy_payments').select('amount_kobo, source, method, reference, confirmed_at').eq('obligation_id', o.id).eq('status', 'confirmed'),
    db.from('co_tenancy_groups').select('name').eq('id', o.group_id).maybeSingle(),
  ]);
  const doc = pdfResponse(res, `co-tenancy-receipt-${String(o.id).slice(0, 8)}.pdf`);
  doc.moveDown(0.5).fontSize(16).text('Payment receipt', { align: 'center' }).moveDown(1);
  const row = (k: string, v: string) => doc.fontSize(10.5).fillColor('#666').text(k, { continued: true }).fillColor('#000').text(`   ${v}`).moveDown(0.35);
  row('Household', g?.name ?? ''); row('For', o.label); row('Paid by', payer ? nm(payer) : ''); row('Paid to', payee ? nm(payee) : 'RentCreeb');
  row('Amount', `₦${(Number(o.amount_kobo) / 100).toLocaleString('en-NG')}`);
  if (o.period_start) row('Period', `${o.period_start} to ${o.period_end ?? ''}`);
  for (const p of pays ?? []) row(p.source === 'rentcreeb' ? 'Paid on RentCreeb' : `Paid offline (${p.method ?? 'other'}), confirmed`, `₦${(Number(p.amount_kobo) / 100).toLocaleString('en-NG')} · ${p.confirmed_at ? new Date(p.confirmed_at).toLocaleString('en-NG') : ''}${p.reference ? ` · ref ${p.reference}` : ''}`);
  doc.moveDown(0.5).fontSize(8).fillColor('#888').text(`Receipt ${o.id}`);
  doc.end();
});

// ───────── Shared expenses ─────────
r.get('/groups/:id/expenses', ...U, async (req, res) => {
  const { g } = await groupFor(req.user.id, String(req.params.id));
  const rows = await soft(db.from('co_tenancy_expenses').select(`*, by:profiles!co_tenancy_expenses_created_by_fkey(first_name, last_name)`).eq('group_id', g.id).order('incurred_on', { ascending: false }).limit(200), [] as any[]);
  const balance: Record<string, number> = {};
  for (const e of (rows as any[]).filter((x) => x.status === 'open')) for (const s of e.shares ?? []) if (!s.settled && s.userId !== e.created_by) { balance[s.userId] = (balance[s.userId] ?? 0) - Number(s.shareKobo); balance[e.created_by] = (balance[e.created_by] ?? 0) + Number(s.shareKobo); }
  res.json({ expenses: rows, balances: balance, me: req.user.id });
});
r.post('/groups/:id/expenses', ...U, async (req, res) => {
  const b = z.object({
    title: z.string().trim().min(2).max(120), category: z.enum(['electricity', 'water', 'internet', 'gas', 'cleaning', 'security', 'waste', 'repairs', 'groceries', 'other']).default('other'),
    amountKobo: z.number().int().positive().max(100_000_000_000), incurredOn: z.string().date().optional(), receiptUrl: z.string().url().max(600).optional(),
    split: z.enum(['equal', 'custom']).default('equal'), shares: z.array(z.object({ userId: uuid, shareKobo: z.number().int().min(0) })).max(20).optional(),
  }).parse(req.body);
  const { g, live } = await groupFor(req.user.id, String(req.params.id));
  if (!live) throw forbidden('Only people living here add shared expenses');
  const people = (await membersOf(g.id)).filter((m) => ['active', 'exiting'].includes(m.status)).map((m) => m.user_id as string);
  let shares: { userId: string; shareKobo: number; settled: boolean }[];
  if (b.split === 'custom') {
    if (!b.shares?.length) throw badRequest('Give each person’s share');
    if (b.shares.some((s) => !people.includes(s.userId))) throw badRequest('Shares can only go to people living here');
    if (b.shares.reduce((s, x) => s + x.shareKobo, 0) !== b.amountKobo) throw badRequest('The shares must add up to the total');
    shares = b.shares.map((s) => ({ ...s, settled: s.userId === req.user.id }));
  } else {
    const each = Math.floor(b.amountKobo / people.length);
    shares = people.map((u, i) => ({ userId: u, shareKobo: i === 0 ? b.amountKobo - each * (people.length - 1) : each, settled: u === req.user.id }));
  }
  const e = unwrap(await db.from('co_tenancy_expenses').insert({ group_id: g.id, created_by: req.user.id, title: b.title, category: b.category, amount_kobo: b.amountKobo, incurred_on: b.incurredOn ?? today(), receipt_url: b.receiptUrl ?? null, shares }).select().single());
  for (const s of shares) if (!s.settled) void tell(s.userId, 'New shared expense', `${nm(req.user)} paid ${b.title}. Your share: ₦${(s.shareKobo / 100).toLocaleString('en-NG')}.`, { coGroupId: g.id });
  await logActivity({ groupId: g.id, actorId: req.user.id, action: 'expense.added', detail: { expenseId: e.id, amountKobo: b.amountKobo } });
  res.status(201).json({ expense: e });
});
r.post('/expenses/:id/settle', ...U, async (req, res) => {
  const { userId } = z.object({ userId: uuid }).parse(req.body);
  const { data: e } = await db.from('co_tenancy_expenses').select('*').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!e || e.created_by !== req.user.id) throw notFound('Expense not found'); // the person who paid confirms they were paid back
  if (e.status !== 'open') throw badRequest('This expense is closed', 'BAD_STATE');
  const shares = (e.shares ?? []).map((s: any) => (s.userId === userId ? { ...s, settled: true, settledAt: new Date().toISOString() } : s));
  const all = shares.every((s: any) => s.settled);
  await db.from('co_tenancy_expenses').update({ shares, status: all ? 'settled' : 'open' }).eq('id', e.id);
  void tell(userId, 'Expense settled', `${nm(req.user)} confirmed your share of ${e.title}.`, { coGroupId: e.group_id });
  res.json({ status: all ? 'settled' : 'open' });
});
r.post('/expenses/:id/dispute', ...U, async (req, res) => {
  const { reason } = z.object({ reason: z.string().trim().min(5).max(1000) }).parse(req.body);
  const { data: e } = await db.from('co_tenancy_expenses').select('*').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!e || !(e.shares ?? []).some((s: any) => s.userId === req.user.id)) throw notFound('Expense not found');
  await db.from('co_tenancy_expenses').update({ status: 'disputed' }).eq('id', e.id);
  void tell(e.created_by, 'Expense questioned', `${nm(req.user)} questioned ${e.title}: ${reason}`, { coGroupId: e.group_id });
  await logActivity({ groupId: e.group_id, actorId: req.user.id, action: 'expense.disputed', detail: { expenseId: e.id, reason } });
  res.json({ status: 'disputed' });
});

// ───────── Household board ─────────
r.get('/groups/:id/posts', ...U, async (req, res) => {
  const { g } = await groupFor(req.user.id, String(req.params.id));
  res.json({ posts: await soft(db.from('co_tenancy_posts').select(`id, body, photos, created_at, author:profiles!co_tenancy_posts_author_id_fkey(id, first_name, avatar_url)`).eq('group_id', g.id).order('created_at', { ascending: false }).limit(100), [] as any[]) });
});
r.post('/groups/:id/posts', ...U, async (req, res) => {
  const b = z.object({ body: z.string().trim().min(1).max(2000), photos: z.array(z.string().url().max(600)).max(4).default([]) }).parse(req.body);
  const { g, live, landlord } = await groupFor(req.user.id, String(req.params.id));
  if (!live && !landlord) throw forbidden('Only the household can post here');
  const p = unwrap(await db.from('co_tenancy_posts').insert({ group_id: g.id, author_id: req.user.id, body: b.body, photos: b.photos }).select().single());
  const ms = (await membersOf(g.id)).filter((m) => ['active', 'exiting', 'pending'].includes(m.status) && m.user_id !== req.user.id);
  for (const m of ms) void tell(m.user_id, g.name, `${req.user.first_name || 'Someone'}: ${b.body.slice(0, 100)}`, { coGroupId: g.id, board: true }, 'message');
  res.status(201).json({ post: p });
});

// ───────── Exit and replacement ─────────
r.post('/groups/:id/exit', ...U, async (req, res) => {
  const b = z.object({ departureDate: z.string().date(), reason: z.string().trim().min(3).max(1000), wantsReplacement: z.boolean().default(false) }).parse(req.body);
  const { g, me } = await groupFor(req.user.id, String(req.params.id));
  if (!me || me.status !== 'active') throw forbidden('Only an active co-tenant can ask to leave');
  if (b.departureDate < today()) throw badRequest('Choose today or a later date');
  const { data: obs } = await db.from('co_tenancy_obligations').select('id, label, amount_kobo, paid_kobo, due_date, status').eq('member_id', me.id);
  const s = exitSettlement({ obligations: (obs ?? []) as any[], departureDate: b.departureDate, submittedOn: today(), noticeDays: await noticeDaysFor(g.id, g.frequency) });
  const ins = await db.from('co_tenancy_exit_requests').insert({ group_id: g.id, member_id: me.id, user_id: req.user.id, departure_date: b.departureDate, reason: b.reason, wants_replacement: b.wantsReplacement, outstanding_kobo: s.outstandingKobo, settlement: s }).select().single();
  if (ins.error?.code === '23505') throw conflict('You already asked to leave', 'EXISTS');
  const exit = unwrap(ins);
  await db.from('co_tenancy_members').update({ status: 'exiting' }).eq('id', me.id);
  const others = (await membersOf(g.id)).filter((m) => ['active', 'exiting', 'pending'].includes(m.status) && m.user_id !== req.user.id);
  for (const m of others) void tell(m.user_id, 'A co-tenant wants to leave', `${nm(req.user)} plans to leave ${g.name} on ${b.departureDate}.${b.wantsReplacement ? ' They’ve asked for a replacement.' : ''}`, { coGroupId: g.id });
  if (g.landlord_id) void tell(g.landlord_id, 'Exit notice', `${nm(req.user)} plans to leave ${g.name} on ${b.departureDate}.`, { coGroupId: g.id });
  await logActivity({ groupId: g.id, actorId: req.user.id, action: 'exit.requested', detail: { departureDate: b.departureDate, outstandingKobo: s.outstandingKobo } });
  await refreshGroup(g.id);
  res.status(201).json({ exit, settlement: s });
});
async function exitFor(userId: string, id: string) {
  const { data: e } = await db.from('co_tenancy_exit_requests').select('*').eq('id', uuid.parse(id)).maybeSingle();
  if (!e) throw notFound('Exit request not found');
  const ctx = await groupFor(userId, e.group_id);
  return { e: e as any, ...ctx };
}
r.post('/exits/:id/acknowledge', ...U, async (req, res) => {
  const { e, g, landlord, canManage, live } = await exitFor(req.user.id, String(req.params.id));
  if (e.user_id === req.user.id || !(landlord || canManage || live)) throw forbidden('Another household member or the landlord acknowledges');
  if (e.status !== 'submitted') throw badRequest('Already acknowledged', 'BAD_STATE');
  await db.from('co_tenancy_exit_requests').update({ status: e.wants_replacement ? 'replacement_search' : 'notice_period', acknowledged_by: req.user.id, acknowledged_at: new Date().toISOString() }).eq('id', e.id);
  void tell(e.user_id, 'Exit acknowledged', `${nm(req.user)} acknowledged your notice for ${g.name}.`, { coGroupId: g.id });
  await logActivity({ groupId: g.id, actorId: req.user.id, action: 'exit.acknowledged', detail: { exitId: e.id } });
  await refreshGroup(g.id);
  res.json({ ok: true });
});
r.post('/exits/:id/cancel', ...U, async (req, res) => {
  const { e, g } = await exitFor(req.user.id, String(req.params.id));
  if (e.user_id !== req.user.id || ['completed', 'cancelled'].includes(e.status)) throw badRequest('Nothing to cancel', 'BAD_STATE');
  const { data: rep } = await db.from('co_tenancy_replacements').select('id, status, listing_id').eq('exit_request_id', e.id).not('status', 'in', '(completed,cancelled)');
  if ((rep ?? []).some((x: any) => ['landlord_pending', 'agreement_pending'].includes(x.status))) throw conflict('A replacement has already been accepted. Talk to your household first.', 'REPLACEMENT_ACCEPTED');
  await db.from('co_tenancy_exit_requests').update({ status: 'cancelled', closed_at: new Date().toISOString() }).eq('id', e.id);
  await db.from('co_tenancy_members').update({ status: 'active' }).eq('id', e.member_id).eq('status', 'exiting');
  for (const x of rep ?? []) {
    await db.from('co_tenancy_replacements').update({ status: 'cancelled', updated_at: new Date().toISOString() }).eq('id', x.id);
    if (x.listing_id) await db.from('co_tenancy_listings').update({ status: 'cancelled', status_note: 'The co-tenant decided to stay', updated_at: new Date().toISOString() }).eq('id', x.listing_id);
  }
  await logActivity({ groupId: g.id, actorId: req.user.id, action: 'exit.cancelled' });
  await refreshGroup(g.id);
  res.json({ ok: true });
});
/** A replacement listing linked to this household, room and remaining term. It can't transfer anything by itself. */
r.post('/exits/:id/replacement', ...U, async (req, res) => {
  const b = z.object({ note: z.string().trim().max(1000).optional() }).parse(req.body ?? {});
  const { e, g, me } = await exitFor(req.user.id, String(req.params.id));
  if (e.user_id !== req.user.id) throw forbidden('Only the person leaving asks for a replacement');
  if (['completed', 'cancelled'].includes(e.status)) throw badRequest('This exit is closed', 'BAD_STATE');
  const { data: existing } = await db.from('co_tenancy_replacements').select('id, listing_id').eq('exit_request_id', e.id).not('status', 'in', '(completed,cancelled)').maybeSingle();
  if (existing) return res.json({ listingId: existing.listing_id, existing: true });
  const { data: src } = g.listing_id ? await db.from('co_tenancy_listings').select('*').eq('id', g.listing_id).maybeSingle() : { data: null as any };
  if (!src) throw badRequest('This household wasn’t created from a listing');
  const { data: room } = me?.room_id ? await db.from('co_tenancy_rooms').select('*').eq('id', me.room_id).maybeSingle() : { data: null as any };
  const permitted = ['approved', 'not_required'].includes(src.permission_status);
  const now = new Date();
  const copy: any = { ...src };
  for (const k of ['id', 'created_at', 'updated_at', 'published_at', 'expires_at', 'views', 'featured_until', 'status_note']) delete copy[k];
  const l = unwrap(await db.from('co_tenancy_listings').insert({
    ...copy, creator_id: req.user.id, is_replacement: true, replaces_member_id: e.member_id, group_id: g.id, landlord_id: g.landlord_id ?? src.landlord_id,
    title: `Replacement: ${src.title}`.slice(0, 120), description: [b.note, src.description].filter(Boolean).join('\n\n').slice(0, 4000) || null,
    move_in_from: e.departure_date, tenancy_ends_on: g.end_date ?? src.tenancy_ends_on, creator_share_kobo: null, rules_accepted_at: now.toISOString(),
    status: permitted ? 'published' : 'pending_verification', published_at: permitted ? now.toISOString() : null, expires_at: permitted ? new Date(now.getTime() + 90 * 864e5).toISOString() : null,
  }).select().single());
  await db.from('co_tenancy_rooms').insert({ listing_id: l.id, name: room?.name ?? 'Room', arrangement: room?.arrangement ?? 'private', bathroom: room?.bathroom ?? 'shared', furnished: room?.furnished ?? false, wardrobe: room?.wardrobe ?? false, air_conditioning: room?.air_conditioning ?? false, storage: room?.storage ?? false, shared_facilities: room?.shared_facilities ?? [], photos: room?.photos ?? [], rent_kobo: Number(me?.share_kobo ?? room?.rent_kobo ?? 0), deposit_kobo: Number(me?.deposit_kobo ?? room?.deposit_kobo ?? 0), available_from: e.departure_date });
  if (!permitted) await db.from('co_tenancy_approvals').insert({ kind: 'listing_permission', listing_id: l.id, requested_by: req.user.id, approver_id: g.landlord_id ?? null, note: 'Replacement listing' });
  await db.from('co_tenancy_replacements').insert({ exit_request_id: e.id, listing_id: l.id });
  await db.from('co_tenancy_exit_requests').update({ wants_replacement: true, status: 'replacement_search' }).eq('id', e.id);
  for (const m of (await membersOf(g.id)).filter((x) => ['active', 'pending'].includes(x.status) && x.user_id !== req.user.id)) void tell(m.user_id, 'Replacement listing created', `${nm(req.user)} is looking for a replacement for ${g.name}. You’ll be asked before anyone joins.`, { coGroupId: g.id, coListingId: l.id });
  if (g.landlord_id) void tell(g.landlord_id, 'Replacement listing created', `${g.name}: any replacement needs your approval before joining.`, { coListingId: l.id });
  await logActivity({ groupId: g.id, listingId: l.id, actorId: req.user.id, action: 'replacement.listed', detail: { exitId: e.id } });
  await refreshGroup(g.id);
  res.status(201).json({ listingId: l.id, status: l.status });
});

// ───────── Renewal (nothing renews automatically) ─────────
r.post('/groups/:id/renewal', ...U, async (req, res) => {
  const { proposedEnd } = z.object({ proposedEnd: z.string().date() }).parse(req.body);
  const { g, canManage } = await groupFor(req.user.id, String(req.params.id));
  if (!canManage) throw forbidden('The household lead or landlord proposes a renewal');
  if (g.status !== 'active' || !g.end_date) throw badRequest('Only an active household with an end date can renew', 'BAD_STATE');
  if (proposedEnd <= g.end_date) throw badRequest('The new end date must be after the current one');
  await db.from('co_tenancy_groups').update({ renewal: { proposedEnd, proposedBy: req.user.id, accepted: [req.user.id], declinedBy: null, at: new Date().toISOString() }, updated_at: new Date().toISOString() }).eq('id', g.id);
  const ms = (await membersOf(g.id)).filter((m) => m.status === 'active' && m.user_id !== req.user.id);
  for (const m of ms) void tell(m.user_id, 'Renewal proposed', `${g.name}: renew until ${proposedEnd}? Accept or decline in the household.`, { coGroupId: g.id });
  if (g.landlord_id && g.landlord_id !== req.user.id) void tell(g.landlord_id, 'Renewal proposed', `${g.name}: renew until ${proposedEnd}?`, { coGroupId: g.id });
  await logActivity({ groupId: g.id, actorId: req.user.id, action: 'renewal.proposed', detail: { proposedEnd } });
  res.json({ ok: true });
});
r.post('/groups/:id/renewal/respond', ...U, async (req, res) => {
  const { accept } = z.object({ accept: z.boolean() }).parse(req.body);
  const { g, me, landlord } = await groupFor(req.user.id, String(req.params.id));
  const rn = g.renewal;
  if (!rn || rn.declinedBy) throw badRequest('No renewal to answer', 'BAD_STATE');
  if (!landlord && me?.status !== 'active') throw forbidden();
  const active = (await membersOf(g.id)).filter((m) => m.status === 'active').map((m) => m.user_id as string);
  const needed = [...new Set([...active, ...(g.landlord_id ? [g.landlord_id] : [])])];
  if (!accept) {
    await db.from('co_tenancy_groups').update({ renewal: { ...rn, declinedBy: req.user.id }, updated_at: new Date().toISOString() }).eq('id', g.id);
    for (const u of needed) if (u !== req.user.id) void tell(u, 'Renewal declined', `${nm(req.user)} declined renewing ${g.name}. Talk about next steps, or plan exits and replacements.`, { coGroupId: g.id });
    await logActivity({ groupId: g.id, actorId: req.user.id, action: 'renewal.declined' });
    return res.json({ status: 'declined' });
  }
  const accepted = [...new Set([...(rn.accepted ?? []), req.user.id])];
  const complete = needed.every((u) => accepted.includes(u));
  await db.from('co_tenancy_groups').update(complete ? { end_date: rn.proposedEnd, renewal: null, renewal_reminders_sent: [], updated_at: new Date().toISOString() } : { renewal: { ...rn, accepted }, updated_at: new Date().toISOString() }).eq('id', g.id);
  if (complete) for (const u of needed) void tell(u, 'Renewed 🎉', `${g.name} now runs until ${rn.proposedEnd}. Rent for each new period appears in Payments ahead of time.`, { coGroupId: g.id });
  await logActivity({ groupId: g.id, actorId: req.user.id, action: complete ? 'renewal.completed' : 'renewal.accepted', detail: { proposedEnd: rn.proposedEnd } });
  res.json({ status: complete ? 'renewed' : 'accepted' });
});

r.get('/groups/:id/activity', ...U, async (req, res) => {
  const { g, canManage, landlord } = await groupFor(req.user.id, String(req.params.id));
  if (!canManage && !landlord) throw forbidden();
  res.json({ activity: await soft(db.from('co_tenancy_activity_logs').select('id, action, detail, created_at, actor:profiles!co_tenancy_activity_logs_actor_id_fkey(first_name, last_name)').eq('group_id', g.id).order('created_at', { ascending: false }).limit(200), [] as any[]) });
});

// ───────── Disputes, reports and blocking ─────────
r.post('/disputes', ...U, async (req, res) => {
  const b = z.object({
    kind: z.enum(['dispute', 'report_listing', 'report_user', 'unauthorized_subletting', 'payment', 'safety']), listingId: uuid.optional(), groupId: uuid.optional(), againstUserId: uuid.optional(),
    category: z.string().trim().max(60).optional(), description: z.string().trim().min(10).max(3000), evidence: z.array(z.string().max(500)).max(6).default([]), amountKobo: z.number().int().positive().optional(),
  }).parse(req.body);
  for (const p of b.evidence) privatePath(req.user.id).parse(p);
  if (b.groupId) await groupFor(req.user.id, b.groupId);
  if (!b.groupId && !b.listingId && !b.againstUserId) throw badRequest('Say what this is about');
  const ref = `CT-${randomBytes(3).toString('hex').toUpperCase()}`;
  const d = unwrap(await db.from('co_tenancy_disputes').insert({ ref, kind: b.kind, listing_id: b.listingId ?? null, group_id: b.groupId ?? null, raised_by: req.user.id, against_user_id: b.againstUserId ?? null, category: b.category ?? null, description: b.description, evidence: b.evidence, amount_kobo: b.amountKobo ?? null }).select().single());
  if (b.listingId && ['report_listing', 'unauthorized_subletting'].includes(b.kind)) {
    const { count } = await db.from('co_tenancy_disputes').select('id', { count: 'exact', head: true }).eq('listing_id', b.listingId).in('kind', ['report_listing', 'unauthorized_subletting']).eq('status', 'open');
    if ((count ?? 0) >= 3) await logActivity({ listingId: b.listingId, action: 'listing.flagged', detail: { reports: count } });
  }
  await logActivity({ listingId: b.listingId, groupId: b.groupId, actorId: req.user.id, action: `dispute.${b.kind}`, detail: { ref } });
  res.status(201).json({ dispute: d, note: `Reference ${ref}. RentCreeb reviews reports within 2 working days.` });
});
r.get('/disputes/mine', ...U, async (req, res) => {
  res.json({ disputes: await soft(db.from('co_tenancy_disputes').select('id, ref, kind, status, description, resolution, created_at, resolved_at').eq('raised_by', req.user.id).order('created_at', { ascending: false }).limit(100), [] as any[]) });
});
r.post('/blocks', ...U, async (req, res) => {
  const { userId } = z.object({ userId: uuid }).parse(req.body);
  if (userId === req.user.id) throw badRequest('That’s you');
  await db.from('co_tenancy_blocks').upsert({ blocker_id: req.user.id, blocked_id: userId }, { onConflict: 'blocker_id,blocked_id', ignoreDuplicates: true });
  // Open applications between the two of you are withdrawn; nothing else changes.
  const { data: theirs } = await db.from('co_tenancy_listings').select('id').eq('creator_id', userId);
  const { data: mine } = await db.from('co_tenancy_listings').select('id').eq('creator_id', req.user.id);
  const open = ['submitted', 'pending_verification', 'under_review', 'viewing_requested', 'viewing_completed'];
  if ((theirs ?? []).length) await db.from('co_tenancy_applications').update({ status: 'withdrawn', decision_note: 'Blocked' }).in('listing_id', theirs!.map((x: any) => x.id)).eq('applicant_id', req.user.id).in('status', open);
  if ((mine ?? []).length) await db.from('co_tenancy_applications').update({ status: 'rejected', decision_note: 'Not available' }).in('listing_id', mine!.map((x: any) => x.id)).eq('applicant_id', userId).in('status', open);
  for (const l of [...(theirs ?? []), ...(mine ?? [])]) await refreshListing((l as any).id);
  res.json({ ok: true });
});
r.delete('/blocks/:userId', ...U, async (req, res) => {
  await db.from('co_tenancy_blocks').delete().eq('blocker_id', req.user.id).eq('blocked_id', uuid.parse(req.params.userId));
  res.status(204).end();
});

export default r;
