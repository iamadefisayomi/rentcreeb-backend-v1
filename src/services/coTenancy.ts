import { createHash } from 'crypto';
import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import { env } from '../config/env';
import { notify } from './notify';
import { describeFee, feeOn, feesNow } from './fees';

/**
 * Co-Tenancy (migration 058). Pure rules first (tested in tests/co-tenancy.test.ts), then the database helpers that
 * apply them. Principles:
 *  - three arrangements (existing tenant, joint acquisition, landlord-managed) are never treated as the same thing;
 *  - a tenant can't publish a room without evidence that the arrangement is permitted;
 *  - compatibility supports people's decisions: it never accepts or rejects anyone;
 *  - every person's money is recorded separately; a home is "fully funded" only when every required share has cleared;
 *  - an outgoing person can't hand their place or their obligations to someone else: the landlord's consent (where
 *    one is needed) and a re-signed agreement come first.
 */

export const MODELS = ['existing_tenant', 'joint_acquisition', 'landlord_managed'] as const;
export type Model = typeof MODELS[number];
export type Structure = 'joint_tenancy' | 'approved_occupancy' | 'room_licence';
export const LIVE_LISTING = ['published', 'application_in_progress', 'reserved', 'occupied'] as const;
export const OPEN_APPLICATION = ['submitted', 'pending_verification', 'under_review', 'viewing_requested', 'viewing_completed', 'pending_landlord_approval'] as const;
export const MAX_OPEN_APPLICATIONS = 10;

/**
 * RentCreeb's placement fee for a new co-tenant (Admin → Fees & commissions): flat, or a % of their first rent share.
 * Read after `await getFees()` wherever it is charged.
 */
export const placementFeeKobo = (rentShareKobo: number) => feeOn(feesNow().cotenancyPlacement, rentShareKobo, false);
/** For listings: the flat amount (null when it is a %), and words that fit "a ___ placement fee" ("₦20,000" / "5% (of your first rent share)"). */
export const placementFeeInfo = () => { const f = feesNow().cotenancyPlacement; return { kobo: f.mode === 'flat' ? f.value : null, label: !f.value ? null : f.mode === 'flat' ? describeFee('cotenancyPlacement', f, true) : `${f.value}% (of your first rent share)` }; };

// ───────── Compatibility (illustrative, from disclosed preferences only) ─────────
export type Prefs = {
  work_schedule?: string | null; cleanliness?: number | null; noise_tolerance?: number | null; visitors?: number | null;
  shared_expenses?: string | null; smoking?: string | null; pets?: string | null;
};
const scale = (a?: number | null, b?: number | null) => (a == null || b == null ? null : Math.round(100 - (Math.abs(a - b) / 4) * 100));
function scheduleMatch(a?: string | null, b?: string | null) {
  if (!a || !b) return null;
  if (a === b || a === 'flexible' || b === 'flexible') return 100;
  const quiet = new Set(['night', 'shifts']);
  if (quiet.has(a) !== quiet.has(b)) return 60; // one sleeps while the other is home: workable with care
  return 85;
}
function expensesMatch(a?: string | null, b?: string | null) {
  if (!a || !b) return null;
  if (a === b || a === 'flexible' || b === 'flexible') return 100;
  return a === 'separate' || b === 'separate' ? 50 : 75;
}
function smokingMatch(a?: string | null, b?: string | null) {
  if (!a || !b) return null;
  if (a === b) return 100;
  if ((a === 'no' && b === 'yes') || (a === 'yes' && b === 'no')) return 0;
  return 60;
}
function petsMatch(a?: string | null, b?: string | null) {
  if (!a || !b) return null;
  const has = (x: string) => x === 'has_pets', against = (x: string) => x === 'no_pets_please';
  if ((has(a) && against(b)) || (has(b) && against(a))) return 0;
  return 100;
}
/** Factor-by-factor match between two people's disclosed answers. Overall is null when fewer than 3 factors overlap. */
export function compatibility(a: Prefs, b: Prefs) {
  const factors = [
    { key: 'work_schedule', label: 'Work schedule', score: scheduleMatch(a.work_schedule, b.work_schedule) },
    { key: 'cleanliness', label: 'Cleanliness', score: scale(a.cleanliness, b.cleanliness) },
    { key: 'noise', label: 'Noise tolerance', score: scale(a.noise_tolerance, b.noise_tolerance) },
    { key: 'visitors', label: 'Visitor expectations', score: scale(a.visitors, b.visitors) },
    { key: 'shared_expenses', label: 'Shared expenses', score: expensesMatch(a.shared_expenses, b.shared_expenses) },
    { key: 'smoking', label: 'Smoking', score: smokingMatch(a.smoking, b.smoking) },
    { key: 'pets', label: 'Pets', score: petsMatch(a.pets, b.pets) },
  ].filter((f) => f.score != null) as { key: string; label: string; score: number }[];
  const overall = factors.length >= 3 ? Math.round(factors.reduce((s, f) => s + f.score, 0) / factors.length) : null;
  return { overall, factors, note: 'Illustrative: based only on preferences both of you chose to share. It never decides who gets a room.' };
}
/** The household side of a listing, in the same shape as a person's preferences. */
export const householdPrefs = (h: any = {}): Prefs => ({
  work_schedule: h.workSchedule ?? null, cleanliness: h.cleanliness ?? null, noise_tolerance: h.noise ?? null, visitors: h.visitors ?? null,
  shared_expenses: h.sharedExpenses ?? null, smoking: h.smoking ?? null, pets: h.pets ?? null,
});

// ───────── Matching (ranking only) ─────────
export type SearchPrefs = { budget_max_kobo?: number | null; areas?: string[] | null; move_in_from?: string | null; stay_months?: number | null; wants_private_bathroom?: boolean | null };
type ListingForMatch = { state?: string | null; lga?: string | null; neighbourhood?: string | null; areas?: string[] | null; move_in_from?: string | null; min_stay_months?: number | null; budget_min_kobo?: number | null; budget_max_kobo?: number | null; rooms?: { rent_kobo: number; bathroom?: string; status?: string }[] };
/** Budget, location, move-in date, room and length of stay, in that order of weight. 0–100. */
export function matchScore(l: ListingForMatch, p: SearchPrefs) {
  let s = 0, max = 0;
  const open = (l.rooms ?? []).filter((r) => !r.status || r.status === 'available');
  const cheapest = open.length ? Math.min(...open.map((r) => Number(r.rent_kobo))) : (l.budget_min_kobo ?? null);
  if (p.budget_max_kobo) { max += 35; if (cheapest != null && cheapest <= p.budget_max_kobo) s += 35; else if (cheapest != null && cheapest <= p.budget_max_kobo * 1.15) s += 15; }
  if (p.areas?.length) {
    max += 25;
    const where = [l.neighbourhood, l.lga, l.state, ...(l.areas ?? [])].filter(Boolean).map((x) => String(x).toLowerCase());
    if (p.areas.some((a) => where.some((w) => w.includes(a.toLowerCase()) || a.toLowerCase().includes(w)))) s += 25;
  }
  if (p.move_in_from) { max += 15; if (!l.move_in_from || l.move_in_from <= p.move_in_from) s += 15; else if (daysBetween(p.move_in_from, l.move_in_from) <= 30) s += 8; }
  if (p.wants_private_bathroom != null) { max += 15; if (!p.wants_private_bathroom || open.some((r) => r.bathroom === 'private')) s += 15; }
  if (p.stay_months) { max += 10; if (!l.min_stay_months || l.min_stay_months <= p.stay_months) s += 10; }
  return max ? Math.round((s / max) * 100) : null;
}

// ───────── Dates ─────────
export const iso = (d: Date) => d.toISOString().slice(0, 10);
export const daysBetween = (a: string, b: string) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 864e5);
export function addPeriod(start: string, freq: 'monthly' | 'quarterly' | 'yearly', n = 1) {
  const d = new Date(start + 'T00:00:00Z');
  const months = (freq === 'monthly' ? 1 : freq === 'quarterly' ? 3 : 12) * n;
  const day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return iso(d);
}
export const dayBefore = (date: string) => iso(new Date(Date.parse(date + 'T00:00:00Z') - 864e5));
/**
 * Which reminder mark (if any) to send today. Before the due date: the nearest of 7/3/1/0 days at or above `daysUntil`
 * that wasn't sent (someone added late gets one reminder, not four). After it: 1, 8, 15… days late, once each.
 */
export function paymentReminderDue(daysUntil: number, sent: number[]): number | null {
  if (daysUntil >= 0) {
    const m = [0, 1, 3, 7].find((x) => x >= daysUntil);
    return m != null && !sent.includes(m) ? m : null;
  }
  return -daysUntil % 7 === 1 && !sent.includes(daysUntil) ? daysUntil : null;
}

// ───────── Publishing ─────────
/**
 * Where a listing goes when its creator publishes. Joint searches need no property permission. A landlord or
 * authorised manager's own rooms are permitted by their authority. An existing tenant needs the landlord's approval
 * in the app, or an uploaded consent RentCreeb has reviewed.
 */
export function publishOutcome(l: { model: Model; permission_status: string; permission_basis?: string | null }, creatorVerified: boolean, rulesAccepted: boolean, roomCount: number) {
  const problems: string[] = [];
  if (!creatorVerified) problems.push('Verify your identity first');
  if (!rulesAccepted) problems.push('Accept the co-tenancy listing rules');
  if (l.model !== 'joint_acquisition' && roomCount < 1) problems.push('Add at least one available room');
  if (l.model === 'existing_tenant' && ['not_submitted', 'rejected'].includes(l.permission_status)) problems.push('Show that you are allowed to bring in a co-tenant (landlord approval or a consent document)');
  if (problems.length) return { ok: false as const, problems };
  if (l.model !== 'existing_tenant' || l.permission_status === 'approved' || l.permission_status === 'not_required') return { ok: true as const, status: 'published' as const };
  return { ok: true as const, status: (l.permission_basis === 'landlord_approval' ? 'pending_landlord_approval' : 'pending_verification') as 'pending_landlord_approval' | 'pending_verification' };
}
/** The legal shape that matches each arrangement unless the creator says otherwise. */
export const defaultStructure = (m: Model): Structure => (m === 'landlord_managed' ? 'room_licence' : m === 'joint_acquisition' ? 'joint_tenancy' : 'approved_occupancy');
/** Does accepting an occupant also need the landlord's decision? (the creator can't approve on the landlord's behalf) */
export const landlordMustApprove = (l: { model: Model; landlord_id?: string | null; creator_id: string; is_replacement?: boolean }) =>
  !!l.landlord_id && l.landlord_id !== l.creator_id && (l.model === 'existing_tenant' || !!l.is_replacement);

/** Shares never have to be equal. This only warns when the stated numbers don't add up. */
export function splitCheck(totalKobo: number | null | undefined, creatorShareKobo: number | null | undefined, roomRents: number[]) {
  if (!totalKobo) return { ok: true, warning: null as string | null };
  const sum = Number(creatorShareKobo ?? 0) + roomRents.reduce((s, x) => s + Number(x), 0);
  if (sum === totalKobo) return { ok: true, warning: null };
  const diff = Math.abs(sum - totalKobo) / 100;
  return { ok: false, warning: sum > totalKobo ? `The shares add up to ₦${diff.toLocaleString('en-NG')} more than the total rent.` : `₦${diff.toLocaleString('en-NG')} of the total rent isn’t assigned to anyone.` };
}

/** Everything the incoming person pays to move in, line by line, each to a named payee. */
export function moveInLines(input: { roomRentKobo: number; depositKobo: number; agencyFeeKobo: number; agreementFeeKobo: number; frequency: string; placementFeeKobo?: number }) {
  const per = input.frequency === 'monthly' ? 'month' : input.frequency === 'quarterly' ? 'quarter' : 'year';
  const lines = [
    { kind: 'rent', label: `First rent (per ${per})`, amountKobo: input.roomRentKobo, refundable: false },
    { kind: 'deposit', label: 'Security deposit', amountKobo: input.depositKobo, refundable: true },
    { kind: 'agency_fee', label: 'Agency fee', amountKobo: input.agencyFeeKobo, refundable: false },
    { kind: 'agreement_fee', label: 'Agreement / legal fee', amountKobo: input.agreementFeeKobo, refundable: false },
    { kind: 'platform_fee', label: 'RentCreeb placement fee', amountKobo: input.placementFeeKobo ?? 0, refundable: false },
  ].filter((l) => l.amountKobo > 0);
  return { lines, totalKobo: lines.reduce((s, l) => s + l.amountKobo, 0) };
}

// ───────── Group status ─────────
type GroupFacts = {
  kind: 'household' | 'search_group'; current: string;
  pendingMembers: number; agreementCoversPending: boolean; agreementSigned: boolean; pendingRequiredUnpaid: number;
  activeMembers: number; openExit?: string | null;
};
/** What the household's status should be, from facts. 'activate' means: switch the pending members on now. */
export function nextGroupStatus(f: GroupFacts): { status: string; activate: boolean } {
  if (f.kind === 'search_group') return { status: f.current, activate: false };
  if (['terminated', 'completed'].includes(f.current)) return { status: f.current, activate: false };
  if (f.pendingMembers > 0) {
    const ready = f.agreementCoversPending && f.agreementSigned && f.pendingRequiredUnpaid === 0;
    // Already living there and someone is leaving: the exit is the headline until the newcomer is active.
    const base = !f.agreementCoversPending || !f.agreementSigned ? 'pending_agreement' : f.pendingRequiredUnpaid > 0 ? 'pending_payment' : 'active';
    if (ready) return { status: 'active', activate: true }; // caller recomputes after activating (a replacement closes the exit)
    return { status: f.activeMembers && f.openExit ? exitStatus(f.openExit) : base, activate: false };
  }
  if (f.openExit) return { status: exitStatus(f.openExit), activate: false };
  if (f.activeMembers > 0) return { status: 'active', activate: false };
  return { status: f.current === 'active' ? 'completed' : f.current, activate: false };
}
const exitStatus = (s: string) => (s === 'replacement_search' || s === 'replacement_pending' ? 'replacement_pending' : s === 'notice_period' ? 'notice_period' : 'exit_requested');

// ───────── Exit settlement ─────────
/**
 * What a departing person still owes under the agreement: unpaid obligations due on or before the later of their
 * departure date and the end of the agreed notice. Nothing is moved to anyone else.
 */
export function exitSettlement(input: { obligations: { id: string; label: string; amount_kobo: number; paid_kobo: number; due_date: string; status: string }[]; departureDate: string; submittedOn: string; noticeDays: number }) {
  const noticeEnd = iso(new Date(Date.parse(input.submittedOn + 'T00:00:00Z') + input.noticeDays * 864e5));
  const liableUntil = input.departureDate > noticeEnd ? input.departureDate : noticeEnd;
  const lines = input.obligations
    .filter((o) => !['paid', 'waived', 'cancelled'].includes(o.status) && o.due_date <= liableUntil)
    .map((o) => ({ id: o.id, label: o.label, dueDate: o.due_date, outstandingKobo: Number(o.amount_kobo) - Number(o.paid_kobo) }))
    .filter((l) => l.outstandingKobo > 0);
  const shortNotice = input.departureDate < noticeEnd;
  return {
    outstandingKobo: lines.reduce((s, l) => s + l.outstandingKobo, 0), lines, noticeEnd, liableUntil, shortNotice,
    note: shortNotice ? `The agreement needs ${input.noticeDays} days’ notice. Leaving earlier, you stay responsible for your share until ${liableUntil} unless an approved replacement takes over sooner.` : 'You stay responsible for your share until you leave or an approved replacement takes over.',
  };
}

// ───────── Agreement ─────────
export type AgreementFields = {
  propertyAddress: string; state: string; structure: Structure; startDate: string; endDate: string | null; frequency: 'monthly' | 'quarterly' | 'yearly';
  totalRentKobo: number | null; noticeDays: number;
  landlord: { name: string; onPlatform: boolean; consent: 'signs' | 'document' | 'none' } | null;
  parties: { userId: string; name: string; role: 'primary_tenant' | 'co_tenant' | 'occupant'; room: string | null; shareKobo: number; depositKobo: number }[];
  utilities: string | null; maintenance: string | null; sharedSpaces: string[]; houseRules: string | null; visitors: string | null;
};
const naira = (k: number) => `₦${(k / 100).toLocaleString('en-NG')}`;
const per = { monthly: 'per month', quarterly: 'per quarter', yearly: 'per year' } as const;
const fmt = (d?: string | null) => (d ? new Date(d + 'T12:00:00Z').toLocaleDateString('en-NG', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : 'the end of the agreed term');
export const AGREEMENT_TITLE: Record<Structure, string> = {
  joint_tenancy: 'Joint Tenancy Agreement', approved_occupancy: 'Approved Additional Occupancy Agreement', room_licence: 'Shared Accommodation (Room) Agreement',
};
/**
 * A starting template for each legal structure. It is not legal advice and must be reviewed by a Nigerian property
 * lawyer (especially for Lagos tenancy requirements) before launch; the app says so beside every agreement.
 */
export function agreementClauses(f: AgreementFields) {
  const names = f.parties.map((p) => p.name).join(', ');
  const L = f.landlord?.name ?? 'the Landlord';
  const primary = f.parties.find((p) => p.role === 'primary_tenant');
  const shares = f.parties.map((p) => `${p.name}${p.room ? ` (${p.room})` : ''}: ${naira(p.shareKobo)} ${per[f.frequency]}${p.depositKobo ? `, security deposit ${naira(p.depositKobo)}` : ''}`).join('; ');
  const c: { heading: string; body: string }[] = [];
  if (f.structure === 'joint_tenancy') {
    c.push({ heading: 'Parties', body: `This agreement is between ${L} ("the Landlord") and ${names} (together "the Tenants", each "a Tenant"). Each Tenant is named as a tenant of the Premises.` });
  } else if (f.structure === 'approved_occupancy') {
    c.push({ heading: 'Parties', body: `This agreement is between ${primary?.name ?? 'the Primary Tenant'} ("the Primary Tenant") and ${f.parties.filter((p) => p.role !== 'primary_tenant').map((p) => p.name).join(', ') || 'the Occupant'} ("the Occupant"), with the consent of ${L} ("the Landlord").` });
    c.push({ heading: 'Nature of the arrangement', body: 'The Primary Tenant remains the tenant under their tenancy with the Landlord. The Occupant joins the household under this agreement with the Landlord’s consent. This is not a sublease or an assignment, and it gives the Occupant no tenancy with the Landlord unless the Landlord agrees otherwise in writing.' });
  } else {
    c.push({ heading: 'Parties', body: `This agreement is between ${L} ("the Landlord") and ${names} (each "an Occupant"). Each Occupant has the use of their own room and shares the common areas listed below.` });
  }
  c.push({ heading: 'Premises', body: `${f.propertyAddress}, ${f.state} State ("the Premises").${f.sharedSpaces.length ? ` Shared areas: ${f.sharedSpaces.join(', ')}.` : ''}` });
  c.push({ heading: 'Term', body: `From ${fmt(f.startDate)} until ${fmt(f.endDate)}, unless renewed or ended earlier under this agreement.` });
  c.push({ heading: 'Individual contributions', body: `${f.totalRentKobo ? `The total rent is ${naira(f.totalRentKobo)} ${per[f.frequency]}. ` : ''}Each person’s contribution is: ${shares}. Each person is responsible for their own contribution and it is recorded separately on RentCreeb.` });
  c.push({ heading: 'Liability', body: f.structure === 'joint_tenancy'
    ? 'As between the Tenants, each is responsible only for their own contribution. The Landlord’s rights against the Tenants under the law are not reduced by this split, and a Tenant who pays more than their share because another did not pay may recover the difference from that Tenant.'
    : f.structure === 'approved_occupancy'
      ? 'The Occupant pays their contribution as recorded on RentCreeb. The Primary Tenant remains responsible to the Landlord under their own tenancy. A missed contribution by the Occupant does not change the Primary Tenant’s obligations to the Landlord.'
      : 'Each Occupant is responsible only for their own room charge and their share of agreed shared costs.' });
  c.push({ heading: 'Payments', body: 'Contributions are paid through RentCreeb or as otherwise recorded there. A payment made outside RentCreeb counts once the person receiving it confirms it in the app. RentCreeb issues a receipt for every confirmed payment.' });
  c.push({ heading: 'Security deposit', body: 'Each person’s deposit is recorded against them, is refundable at the end of their stay less the reasonable cost of damage they caused beyond fair wear and tear, and any deduction is explained in writing with evidence.' });
  c.push({ heading: 'Utilities and shared costs', body: f.utilities || 'Utilities and shared costs (electricity, water, internet, cleaning) are shared as recorded in the household’s expenses on RentCreeb.' });
  c.push({ heading: 'Maintenance', body: f.maintenance || 'Repairs are reported through RentCreeb. Damage caused by a person or their visitors is that person’s responsibility. Structural and major repairs remain the Landlord’s responsibility.' });
  c.push({ heading: 'Shared spaces and household rules', body: `Everyone keeps shared spaces clean and respects others’ privacy and quiet enjoyment.${f.houseRules ? ` Household rules: ${f.houseRules}` : ''}` });
  c.push({ heading: 'Visitors', body: f.visitors || 'Overnight visitors are allowed only occasionally and with notice to the household. No visitor may become a resident without everyone’s and (where needed) the Landlord’s written agreement.' });
  c.push({ heading: 'Damage', body: 'A person who damages the Premises, or whose visitor does, is responsible for the repair cost beyond fair wear and tear.' });
  c.push({ heading: 'Leaving and replacements', body: `A person who wants to leave gives at least ${f.noticeDays} days’ notice in the app. They remain responsible for their contribution until they leave or until an approved replacement’s obligations start, whichever is later. No one may transfer their place or their obligations to another person without the household’s agreement, the Landlord’s consent where required, and a new signed agreement.` });
  c.push({ heading: 'Ending the agreement', body: `This agreement may end at the end of the term, by everyone’s written agreement, or for a serious breach after written notice and a reasonable chance to fix it, subject to the law of ${f.state} State.` });
  c.push({ heading: 'Landlord consent', body: f.landlord?.consent === 'signs' ? `${L} consents to this arrangement by signing below.` : f.landlord?.consent === 'document' ? 'The Landlord’s written consent to this arrangement was provided and reviewed by RentCreeb before this listing was published.' : 'No landlord consent is needed because the parties rent directly from the owner named above.' });
  c.push({ heading: 'Disputes', body: 'The parties will first try to settle disagreements in good faith, then through RentCreeb’s dispute process, before any court or tribunal. Nothing here removes a right anyone has under the law.' });
  c.push({ heading: 'Electronic signatures', body: 'Everyone signs electronically in RentCreeb. Each signature is recorded with the time and a fingerprint of this document’s contents and is as binding as a handwritten signature.' });
  return c;
}
/** Placeholder values for a user's own co-tenancy template (Agreement templates: joint_tenancy, approved_occupancy, room_licence). */
export function coTenancyValues(f: AgreementFields): Record<string, string> {
  const primary = f.parties.find((p) => p.role === 'primary_tenant');
  const others = f.parties.filter((p) => p.role !== 'primary_tenant');
  const shares = f.parties.map((p) => `${p.name}${p.room ? ` (${p.room})` : ''}: ${naira(p.shareKobo)} ${per[f.frequency]}${p.depositKobo ? `, deposit ${naira(p.depositKobo)}` : ''}`).join('; ');
  const plain = (k: number) => (k / 100).toLocaleString('en-NG');
  return {
    date: fmt(new Date().toISOString().slice(0, 10)), landlord_name: f.landlord?.name ?? 'the Landlord', tenant_names: f.parties.map((p) => p.name).join(', '),
    tenant_name: primary?.name ?? f.parties[0]?.name ?? '', occupant_name: (others.length ? others : f.parties).map((p) => p.name).join(', '),
    property_address: f.propertyAddress, state: f.state, shared_areas: f.sharedSpaces.join(', ') || 'the kitchen, living room and other common areas',
    start_date: fmt(f.startDate), end_date: fmt(f.endDate), rent_amount: f.totalRentKobo ? plain(f.totalRentKobo) : plain(f.parties.reduce((t, p) => t + p.shareKobo, 0)),
    rent_frequency: per[f.frequency], shares, house_rules: f.houseRules ?? '', notice_days: String(f.noticeDays),
    room: (others.length ? others : f.parties).map((p) => p.room).filter(Boolean).join(', '),
    share_amount: plain((others.length ? others : f.parties).reduce((t, p) => t + p.shareKobo, 0)), deposit_amount: plain((others.length ? others : f.parties).reduce((t, p) => t + p.depositKobo, 0)),
    bills_split: f.utilities ?? 'equally between everyone in the household', included_services: f.utilities ?? '',
  };
}
/** Key-order-independent JSON: Postgres jsonb reorders object keys, so a plain JSON.stringify of the stored copy never matches. */
const canonical = (v: unknown): string => {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonical(x))).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
};
export const agreementHash = (fields: unknown, clauses: unknown) => createHash('sha256').update(canonical({ fields, clauses })).digest('hex');

// ───────── Database helpers ─────────
export const soft = <T>(p: PromiseLike<{ data: T | null; error: any }>, fb: T) => Promise.resolve(p).then((x) => (x.error ? fb : (x.data ?? fb)), () => fb);
export async function logActivity(e: { listingId?: string | null; applicationId?: string | null; groupId?: string | null; actorId?: string | null; action: string; detail?: Record<string, unknown> }) {
  await Promise.resolve(db.from('co_tenancy_activity_logs').insert({ listing_id: e.listingId ?? null, application_id: e.applicationId ?? null, group_id: e.groupId ?? null, actor_id: e.actorId ?? null, action: e.action, detail: e.detail ?? {} })).catch(() => null);
}
export const tell = (userId: string | null | undefined, title: string, body: string, data: Record<string, unknown> = {}, type = 'cotenancy') => (userId ? notify(userId, type, title, body, data) : Promise.resolve());

/** Re-derives a listing's status from its rooms and open applications (draft / pending / suspended states are left alone). */
export async function refreshListing(listingId: string) {
  const { data: l } = await db.from('co_tenancy_listings').select('id, status, model').eq('id', listingId).maybeSingle();
  if (!l || !['published', 'application_in_progress', 'reserved', 'occupied', 'fully_occupied'].includes(l.status)) return;
  const [{ data: rooms }, { count: open }] = await Promise.all([
    db.from('co_tenancy_rooms').select('status').eq('listing_id', listingId),
    db.from('co_tenancy_applications').select('id', { count: 'exact', head: true }).eq('listing_id', listingId).in('status', OPEN_APPLICATION as unknown as string[]),
  ]);
  const rs = (rooms ?? []).map((r: any) => r.status).filter((s: string) => s !== 'unavailable');
  let status = 'published';
  if (l.model !== 'joint_acquisition' && rs.length && rs.every((s: string) => s === 'occupied')) status = rs.length > 1 ? 'fully_occupied' : 'occupied';
  else if (rs.length && !rs.includes('available')) status = 'reserved';
  else if ((open ?? 0) > 0) status = 'application_in_progress';
  if (status !== l.status) await db.from('co_tenancy_listings').update({ status, updated_at: new Date().toISOString() }).eq('id', listingId);
}

/** Recomputes a household's status; activates incoming members once their agreement is signed and required payments clear. */
export async function refreshGroup(groupId: string, depth = 0): Promise<string | null> {
  const { data: g } = await db.from('co_tenancy_groups').select('*').eq('id', groupId).maybeSingle();
  if (!g) return null;
  const [{ data: members }, { data: ag }, { data: exits }] = await Promise.all([
    db.from('co_tenancy_members').select('*').eq('group_id', groupId).in('status', ['pending', 'active', 'exiting']),
    db.from('co_tenancy_agreements').select('id, status, fields').eq('group_id', groupId).in('status', ['sent', 'signed']).order('version', { ascending: false }).limit(1).maybeSingle(),
    db.from('co_tenancy_exit_requests').select('status').eq('group_id', groupId).not('status', 'in', '(completed,cancelled)'),
  ]);
  const pending = (members ?? []).filter((m: any) => m.status === 'pending');
  const covered = !!ag && pending.every((m: any) => (ag.fields?.parties ?? []).some((p: any) => p.userId === m.user_id));
  let unpaid = 0;
  if (pending.length) {
    const { count } = await db.from('co_tenancy_obligations').select('id', { count: 'exact', head: true }).in('member_id', pending.map((m: any) => m.id)).eq('required_for_activation', true).in('status', ['due', 'partially_paid', 'overdue']);
    unpaid = count ?? 0;
  }
  const order = ['replacement_pending', 'replacement_search', 'notice_period', 'submitted'];
  const openExit = (exits ?? []).map((e: any) => e.status).sort((a: string, b: string) => order.indexOf(a) - order.indexOf(b))[0] ?? null;
  const next = nextGroupStatus({ kind: g.kind, current: g.status, pendingMembers: pending.length, agreementCoversPending: covered, agreementSigned: ag?.status === 'signed', pendingRequiredUnpaid: unpaid, activeMembers: (members ?? []).filter((m: any) => m.status !== 'pending').length, openExit });
  const now = new Date().toISOString();
  if (next.activate) {
    for (const m of pending as any[]) {
      const { data: on } = await db.from('co_tenancy_members').update({ status: 'active', starts_on: m.starts_on ?? iso(new Date()) }).eq('id', m.id).eq('status', 'pending').select('id').maybeSingle();
      if (!on) continue;
      if (m.room_id) await db.from('co_tenancy_rooms').update({ status: 'occupied' }).eq('id', m.room_id);
      await completeReplacementFor(m, g);
      await logActivity({ groupId, actorId: null, action: 'member.activated', detail: { userId: m.user_id } });
      void tell(m.user_id, 'Welcome home 🎉', `Your place in ${g.name} is active. Your household dashboard has payments, expenses and the agreement.`, { coGroupId: groupId });
      for (const o of (members ?? []) as any[]) if (o.user_id !== m.user_id && o.status !== 'pending') void tell(o.user_id, 'Co-tenancy activated', `A new co-tenant has joined ${g.name}.`, { coGroupId: groupId });
      if (g.landlord_id) void tell(g.landlord_id, 'Co-tenancy activated', `A new occupant is now active at ${g.name}.`, { coGroupId: groupId });
    }
    if (g.listing_id) await refreshListing(g.listing_id);
    if (!depth) return refreshGroup(groupId, 1); // members changed (and an exit may have closed): derive again
  }
  if (next.status !== g.status) {
    await db.from('co_tenancy_groups').update({ status: next.status, updated_at: now, ...(next.status === 'active' && !g.activated_at ? { activated_at: now } : {}), ...(next.status === 'completed' ? { closed_at: now } : {}) }).eq('id', groupId);
    await logActivity({ groupId, action: 'group.status', detail: { from: g.status, to: next.status } });
  }
  return next.status;
}

/** A replacement's agreement is signed and paid: close the outgoing person's record and stop their future charges. */
async function completeReplacementFor(m: any, g: any) {
  if (!m.application_id) return;
  const { data: rep } = await db.from('co_tenancy_replacements').select('*, co_tenancy_exit_requests(*)').eq('application_id', m.application_id).not('status', 'in', '(completed,cancelled)').maybeSingle();
  if (!rep) return;
  const exit = (rep as any).co_tenancy_exit_requests;
  const start = m.starts_on ?? iso(new Date());
  await db.from('co_tenancy_replacements').update({ status: 'completed', incoming_user_id: m.user_id, starts_on: start, updated_at: new Date().toISOString() }).eq('id', rep.id);
  if (exit) {
    await db.from('co_tenancy_members').update({ status: 'left', left_on: dayBefore(start) }).eq('id', exit.member_id);
    // Only charges for periods the replacement now covers stop. Anything already due stays owed.
    await db.from('co_tenancy_obligations').update({ status: 'cancelled' }).eq('member_id', exit.member_id).gte('period_start', start).in('status', ['due', 'overdue']);
    await db.from('co_tenancy_exit_requests').update({ status: 'completed', closed_at: new Date().toISOString() }).eq('id', exit.id);
    void tell(exit.user_id, 'Your replacement has moved in', `Your place in ${g.name} has passed to your approved replacement from ${start}. Anything you still owe stays on your record.`, { coGroupId: g.id });
  }
}

/** Payment handler (payments.purpose = 'cotenancy'): record, apply, credit the payee once, recompute. */
export async function onCoTenancyPaid(p: { id: string; user_id: string; amount_kobo: number; cotenancy_obligation_id?: string | null }) {
  if (!p.cotenancy_obligation_id) { logger.error({ payment: p.id }, 'CO-TENANCY PAYMENT WITHOUT OBLIGATION'); return; }
  const { data: o } = await db.from('co_tenancy_obligations').select('*, co_tenancy_groups(id, name)').eq('id', p.cotenancy_obligation_id).maybeSingle();
  if (!o) return;
  const { error } = await db.from('co_tenancy_payments').insert({ obligation_id: o.id, payer_id: p.user_id, amount_kobo: p.amount_kobo, source: 'rentcreeb', status: 'confirmed', payment_id: p.id, confirmed_at: new Date().toISOString() });
  if (error) return; // duplicate webhook (unique payment_id)
  const { data: after } = await db.rpc('co_tenancy_apply_payment', { p_obligation: o.id, p_amount: Number(p.amount_kobo) });
  if (['waived', 'cancelled'].includes(o.status)) logger.warn({ payment: p.id, obligation: o.id }, 'co-tenancy payment for a closed obligation: needs refund review');
  // Collect and remit: the payee's wallet, under a reference that can only be credited once. RentCreeb's own fee stays with RentCreeb.
  if (o.payee_id) await db.rpc('wallet_credit', { p_user: o.payee_id, p_amount: Number(p.amount_kobo), p_kind: 'cotenancy', p_desc: `${o.label}: ${(o as any).co_tenancy_groups?.name ?? 'co-tenancy'}`, p_ref: `cotenancy:${p.id}` });
  const amt = `₦${(Number(p.amount_kobo) / 100).toLocaleString('en-NG')}`;
  void tell(p.user_id, 'Payment received', `${o.label}: ${amt}. Your receipt is in the household’s payments.`, { coGroupId: o.group_id }, 'cotenancy_payment');
  if (o.payee_id) void tell(o.payee_id, 'Co-tenancy payment received', `${amt} for ${o.label} was paid to your RentCreeb wallet.`, { coGroupId: o.group_id }, 'cotenancy_payment');
  await logActivity({ groupId: o.group_id, actorId: p.user_id, action: 'payment.confirmed', detail: { obligationId: o.id, amountKobo: p.amount_kobo, source: 'rentcreeb', status: (after as any)?.status } });
  await refreshGroup(o.group_id);
}

/** Notice period from the newest agreement (defaults: 30 days monthly, 90 otherwise). */
export async function noticeDaysFor(groupId: string, frequency: string) {
  const { data: ag } = await db.from('co_tenancy_agreements').select('fields').eq('group_id', groupId).in('status', ['signed', 'sent']).order('version', { ascending: false }).limit(1).maybeSingle();
  return Number(ag?.fields?.noticeDays ?? (frequency === 'monthly' ? 30 : 90));
}
