// Co-Tenancy rules (services/coTenancy.ts, migration 058): pure functions, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addPeriod, agreementClauses, agreementHash, compatibility, defaultStructure, exitSettlement, householdPrefs, landlordMustApprove, matchScore, moveInLines,
  nextGroupStatus, paymentReminderDue, publishOutcome, splitCheck,
} from '../src/services/coTenancy.ts';

test('publishing: a tenant needs permission; joint searches and owners do not', () => {
  const tenant = { model: 'existing_tenant' as const, permission_status: 'not_submitted', permission_basis: null };
  const no = publishOutcome(tenant, true, true, 1);
  assert.equal(no.ok, false);
  assert.match((no as any).problems.join(' '), /allowed to bring in a co-tenant/);
  assert.deepEqual(publishOutcome({ ...tenant, permission_status: 'pending', permission_basis: 'landlord_approval' }, true, true, 1), { ok: true, status: 'pending_landlord_approval' });
  assert.deepEqual(publishOutcome({ ...tenant, permission_status: 'pending', permission_basis: 'landlord_consent_document' }, true, true, 1), { ok: true, status: 'pending_verification' });
  assert.deepEqual(publishOutcome({ ...tenant, permission_status: 'approved' }, true, true, 1), { ok: true, status: 'published' });
  assert.deepEqual(publishOutcome({ model: 'joint_acquisition', permission_status: 'not_required' }, true, true, 0), { ok: true, status: 'published' }, 'joint searches have no rooms yet');
  assert.deepEqual(publishOutcome({ model: 'landlord_managed', permission_status: 'approved' }, true, true, 2), { ok: true, status: 'published' });
  assert.equal(publishOutcome({ model: 'landlord_managed', permission_status: 'approved' }, false, true, 2).ok, false, 'identity first');
  assert.equal(publishOutcome({ model: 'landlord_managed', permission_status: 'approved' }, true, false, 2).ok, false, 'rules first');
  assert.equal(publishOutcome({ model: 'landlord_managed', permission_status: 'approved' }, true, true, 0).ok, false, 'needs a room');
  assert.equal(publishOutcome({ ...tenant, permission_status: 'rejected' }, true, true, 1).ok, false, 'a refusal blocks publishing');
});

test('structures and landlord approval follow the arrangement', () => {
  assert.equal(defaultStructure('existing_tenant'), 'approved_occupancy');
  assert.equal(defaultStructure('joint_acquisition'), 'joint_tenancy');
  assert.equal(defaultStructure('landlord_managed'), 'room_licence');
  assert.equal(landlordMustApprove({ model: 'existing_tenant', landlord_id: 'L', creator_id: 'T' }), true);
  assert.equal(landlordMustApprove({ model: 'existing_tenant', landlord_id: null, creator_id: 'T' }), false, 'consent document covers it');
  assert.equal(landlordMustApprove({ model: 'landlord_managed', landlord_id: 'L', creator_id: 'L' }), false, 'the landlord is deciding');
  assert.equal(landlordMustApprove({ model: 'landlord_managed', landlord_id: 'L', creator_id: 'M' }), false, 'an authorised manager decides');
  assert.equal(landlordMustApprove({ model: 'landlord_managed', landlord_id: 'L', creator_id: 'T', is_replacement: true }), true, 'replacements always go to the landlord');
});

test('shares are never assumed equal; a mismatch only warns', () => {
  assert.deepEqual(splitCheck(2_400_000_00, 1_200_000_00, [1_200_000_00]), { ok: true, warning: null });
  assert.deepEqual(splitCheck(2_400_000_00, 1_400_000_00, [1_000_000_00]), { ok: true, warning: null }, 'unequal is fine');
  const over = splitCheck(2_400_000_00, 1_400_000_00, [1_200_000_00]);
  assert.equal(over.ok, false); assert.match(over.warning!, /200,000 more than the total/);
  assert.match(splitCheck(2_400_000_00, 1_000_000_00, [1_000_000_00]).warning!, /400,000 of the total rent isn’t assigned/);
  assert.deepEqual(splitCheck(null, 5, [1]), { ok: true, warning: null }, 'no total stated');
});

test('move-in costs list every charge separately and skip zero lines', () => {
  const c = moveInLines({ roomRentKobo: 1_200_000_00, depositKobo: 100_000_00, agencyFeeKobo: 0, agreementFeeKobo: 0, frequency: 'yearly' });
  assert.deepEqual(c.lines.map((l) => l.kind), ['rent', 'deposit']);
  assert.equal(c.totalKobo, 1_300_000_00);
  assert.equal(c.lines[1].refundable, true);
  const withFee = moveInLines({ roomRentKobo: 100, depositKobo: 0, agencyFeeKobo: 10, agreementFeeKobo: 5, frequency: 'monthly', placementFeeKobo: 1_000_000 });
  assert.deepEqual(withFee.lines.map((l) => l.kind), ['rent', 'agency_fee', 'agreement_fee', 'platform_fee']);
  assert.match(withFee.lines[0].label, /per month/);
});

test('compatibility: factor by factor, from disclosed answers only, never decisive', () => {
  const a = { work_schedule: 'day', cleanliness: 5, noise_tolerance: 2, visitors: 2, shared_expenses: 'split_equally', smoking: 'no', pets: 'none' };
  const same = compatibility(a, a);
  assert.equal(same.overall, 100);
  assert.equal(same.factors.length, 7);
  assert.match(same.note, /never decides/);
  const clash = compatibility(a, { ...a, smoking: 'yes', cleanliness: 1 });
  assert.equal(clash.factors.find((f) => f.key === 'smoking')!.score, 0);
  assert.equal(clash.factors.find((f) => f.key === 'cleanliness')!.score, 0);
  assert.ok(clash.overall! < same.overall!);
  assert.equal(compatibility({ cleanliness: 3, smoking: 'no' }, a).overall, null, 'fewer than 3 shared answers → no headline score');
  assert.equal(compatibility({ pets: 'has_pets', cleanliness: 3, visitors: 3 }, { pets: 'no_pets_please', cleanliness: 3, visitors: 3 }).factors.find((f) => f.key === 'pets')!.score, 0);
  assert.equal(compatibility({ work_schedule: 'night', cleanliness: 3, visitors: 3 }, householdPrefs({ workSchedule: 'flexible', cleanliness: 3, visitors: 3 })).overall, 100, 'household answers map across');
});

test('matching ranks by budget, area, move-in, room and stay', () => {
  const l = { lga: 'Eti-Osa', neighbourhood: 'Lekki Phase 1', state: 'Lagos', move_in_from: '2027-01-01', min_stay_months: 12, rooms: [{ rent_kobo: 1_200_000_00, bathroom: 'private', status: 'available' }] };
  assert.equal(matchScore(l, { budget_max_kobo: 1_300_000_00, areas: ['Lekki'], move_in_from: '2027-01-15', stay_months: 12, wants_private_bathroom: true }), 100);
  const pricey = matchScore(l, { budget_max_kobo: 800_000_00, areas: ['Lekki'] });
  const far = matchScore(l, { budget_max_kobo: 1_300_000_00, areas: ['Ikeja'] });
  assert.ok(pricey! < 100 && far! < 100);
  assert.ok(far! > pricey!, 'budget weighs more than area');
  assert.equal(matchScore(l, {}), null, 'no preferences → no score');
  assert.equal(matchScore({ ...l, rooms: [{ rent_kobo: 1, status: 'occupied' }] }, { budget_max_kobo: 5 }), 0, 'occupied rooms don’t count');
});

test('household status: never active until everyone signed and the newcomer’s required payments cleared', () => {
  const base = { kind: 'household' as const, current: 'pending_agreement', pendingMembers: 1, agreementCoversPending: false, agreementSigned: false, pendingRequiredUnpaid: 2, activeMembers: 1, openExit: null };
  assert.deepEqual(nextGroupStatus(base), { status: 'pending_agreement', activate: false });
  assert.deepEqual(nextGroupStatus({ ...base, agreementCoversPending: true }), { status: 'pending_agreement', activate: false }, 'covered but unsigned');
  assert.deepEqual(nextGroupStatus({ ...base, agreementCoversPending: true, agreementSigned: true }), { status: 'pending_payment', activate: false });
  assert.deepEqual(nextGroupStatus({ ...base, agreementCoversPending: true, agreementSigned: true, pendingRequiredUnpaid: 0 }), { status: 'active', activate: true });
  assert.deepEqual(nextGroupStatus({ ...base, openExit: 'replacement_search' }), { status: 'replacement_pending', activate: false }, 'a replacement in progress is the headline');
  assert.deepEqual(nextGroupStatus({ ...base, pendingMembers: 0, current: 'active', openExit: 'submitted' }), { status: 'exit_requested', activate: false });
  assert.deepEqual(nextGroupStatus({ ...base, pendingMembers: 0, current: 'active', openExit: 'notice_period' }), { status: 'notice_period', activate: false });
  assert.deepEqual(nextGroupStatus({ ...base, pendingMembers: 0, current: 'active', activeMembers: 0 }), { status: 'completed', activate: false });
  assert.deepEqual(nextGroupStatus({ ...base, kind: 'search_group', current: 'searching' }), { status: 'searching', activate: false });
  assert.deepEqual(nextGroupStatus({ ...base, current: 'terminated' }), { status: 'terminated', activate: false });
});

test('exit: what is owed stays owed until departure or the end of notice, whichever is later', () => {
  const obligations = [
    { id: 'a', label: 'Rent Jan', amount_kobo: 100, paid_kobo: 0, due_date: '2027-01-01', status: 'overdue' },
    { id: 'b', label: 'Rent Feb', amount_kobo: 100, paid_kobo: 40, due_date: '2027-02-01', status: 'partially_paid' },
    { id: 'c', label: 'Rent Mar', amount_kobo: 100, paid_kobo: 0, due_date: '2027-03-01', status: 'due' },
    { id: 'd', label: 'Deposit', amount_kobo: 50, paid_kobo: 50, due_date: '2026-12-01', status: 'paid' },
  ];
  const s = exitSettlement({ obligations, departureDate: '2027-01-20', submittedOn: '2027-01-15', noticeDays: 30 });
  assert.equal(s.noticeEnd, '2027-02-14'); assert.equal(s.liableUntil, '2027-02-14'); assert.equal(s.shortNotice, true);
  assert.deepEqual(s.lines.map((l) => l.id), ['a', 'b']);
  assert.equal(s.outstandingKobo, 160);
  assert.match(s.note, /30 days’ notice/);
  const later = exitSettlement({ obligations, departureDate: '2027-03-05', submittedOn: '2027-01-15', noticeDays: 30 });
  assert.equal(later.shortNotice, false); assert.equal(later.outstandingKobo, 260);
});

test('agreements: each structure says what it is, and the fingerprint changes with any edit', () => {
  const f = { propertyAddress: '12 Admiralty Way, Lekki', state: 'Lagos', structure: 'approved_occupancy' as const, startDate: '2027-01-01', endDate: '2027-12-31', frequency: 'yearly' as const, totalRentKobo: 2_400_000_00, noticeDays: 90,
    landlord: { name: 'Mrs Bello', onPlatform: true, consent: 'signs' as const }, parties: [{ userId: 'a', name: 'Tenant A', role: 'primary_tenant' as const, room: null, shareKobo: 1_200_000_00, depositKobo: 0 }, { userId: 'b', name: 'Tenant B', role: 'co_tenant' as const, room: 'Master bedroom', shareKobo: 1_200_000_00, depositKobo: 100_000_00 }],
    utilities: null, maintenance: null, sharedSpaces: ['Kitchen', 'Living room'], houseRules: 'No smoking indoors.', visitors: null };
  const occ = agreementClauses(f).map((c) => `${c.heading}: ${c.body}`).join('\n');
  assert.match(occ, /not a sublease or an assignment/);
  assert.match(occ, /Tenant B \(Master bedroom\): ₦1,200,000 per year, security deposit ₦100,000/);
  assert.match(occ, /Mrs Bello consents to this arrangement by signing/);
  assert.match(occ, /No one may transfer their place or their obligations/);
  const joint = agreementClauses({ ...f, structure: 'joint_tenancy' }).map((c) => c.body).join('\n');
  assert.match(joint, /Each Tenant is named as a tenant/);
  assert.doesNotMatch(joint, /not a sublease/);
  assert.match(agreementClauses({ ...f, landlord: { name: 'the Landlord', onPlatform: false, consent: 'document' } }).map((c) => c.body).join('\n'), /consent to this arrangement was provided and reviewed by RentCreeb/);
  const c1 = agreementClauses(f);
  assert.notEqual(agreementHash(f, c1), agreementHash({ ...f, noticeDays: 60 }, c1));
  assert.equal(agreementHash(f, c1), agreementHash(f, agreementClauses(f)));
});

test('periods add whole months and clamp to month end', () => {
  assert.equal(addPeriod('2027-01-31', 'monthly'), '2027-02-28');
  assert.equal(addPeriod('2027-01-15', 'quarterly'), '2027-04-15');
  assert.equal(addPeriod('2028-02-29', 'yearly'), '2029-02-28');
});

test('payment reminders: one per mark, late joiners get one, overdue weekly', () => {
  assert.equal(paymentReminderDue(7, []), 7);
  assert.equal(paymentReminderDue(5, [7]), null);
  assert.equal(paymentReminderDue(5, []), 7, 'added late: the nearest mark once');
  assert.equal(paymentReminderDue(3, [7]), 3);
  assert.equal(paymentReminderDue(2, [7, 3]), null);
  assert.equal(paymentReminderDue(0, [7, 3, 1]), 0);
  assert.equal(paymentReminderDue(10, []), null);
  assert.equal(paymentReminderDue(-1, [0]), -1);
  assert.equal(paymentReminderDue(-1, [-1]), null);
  assert.equal(paymentReminderDue(-4, []), null);
  assert.equal(paymentReminderDue(-8, [-1]), -8);
});
