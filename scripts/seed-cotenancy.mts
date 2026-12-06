// Co-Tenancy sample data (migration 058), attached to the demo accounts.
//
//   npx tsx scripts/seed-cotenancy.mts           insert / refresh (safe to re-run; dates move with today)
//   npx tsx scripts/seed-cotenancy.mts --clean   remove everything this script added
//
// Scenarios:
//   A. Tunde (tenant@) shares his Yaba 2-bed tenancy. Landlord Adebayo approved; Amara's application waits for the
//      landlord's occupant approval; Isreal asked for a viewing; Dolapo hasn't verified yet.
//   B. Adebayo (landlord@) lets rooms in his Lekki 3-bed. Amara + Isreal live there (signed agreement, monthly rent);
//      Isreal is part-paid with an offline payment waiting for Adebayo to confirm; shared electricity bill; notice board;
//      Isreal has given notice. Room 3 is free and Tunde has applied.
//   C. Amara leads a search group looking for a 3-bed in Yaba/Surulere; Dolapo asked to join.
//   D. Dolapo's room listing waits for RentCreeb to review her landlord's consent (admin queue).
//   E. Open reports for the admin: a household disagreement and a subletting report.
// No real payments, escrows or wallet money are created.
import 'dotenv/config';
import { createHash } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { agreementClauses, agreementHash, AGREEMENT_TITLE, type AgreementFields } from '../src/services/coTenancy';

const raw = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
// Rows in one insert don't all set the same columns: missing ones take the column default instead of null.
const db = { from: (t: string) => { const q: any = raw.from(t); const ins = q.insert.bind(q); q.insert = (v: any, o: any = {}) => ins(v, { defaultToNull: false, ...o }); return q; } };
const CLEAN = process.argv.includes('--clean');
const sid = (key: string) => {
  const h = createHash('sha1').update('rentcreeb-cotenancy-seed:' + key).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const N = (naira: number) => Math.round(naira * 100);
const img = (id: string) => `https://images.unsplash.com/photo-${id}?w=1200&q=80`;
const TODAY = new Date(Date.now() + 3600e3).toISOString().slice(0, 10);
const day = (n: number) => { const d = new Date(`${TODAY}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const at = (n: number, hour = 10) => new Date(`${day(n)}T${String(hour - 1).padStart(2, '0')}:00:00Z`).toISOString();
const monthStart = (offset: number) => { const d = new Date(`${TODAY.slice(0, 7)}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + offset); return d.toISOString().slice(0, 10); };
const monthEnd = (offset: number) => { const d = new Date(`${monthStart(offset + 1)}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); };

const U = {
  tunde: '33333333-3333-4333-8333-333333333333', amara: '44444444-4444-4444-8444-444444444444', isreal: 'd7127eb9-e837-46fd-8599-e42ee319869b',
  dolapo: 'ce84bc22-659b-4079-868c-f9a2bc7c7355', adebayo: '11111111-1111-4111-8111-111111111111', manager: '88888888-8888-4888-8888-888888888888',
};
const TENANCY_A = 'a003bfc5-0cd7-4157-9e4c-adde085a9570', PROP_A = '06792d0f-56a9-408a-9873-157f07b4e550';
const PROP_B = 'a1111111-1111-4111-8111-111111111111';
const TENANCY_D = '50d6782e-d491-4608-93aa-745530b67a7c', PROP_D = '49af01b6-4dc9-4652-a2f7-9a46b526e376';

const L = { a: sid('listing:a'), b: sid('listing:b'), c: sid('listing:c'), d: sid('listing:d') };
const G = { a: sid('group:a'), b: sid('group:b'), c: sid('group:c') };
const R = { a1: sid('room:a1'), b1: sid('room:b1'), b2: sid('room:b2'), b3: sid('room:b3'), d1: sid('room:d1') };
const M = { aTunde: sid('member:a:tunde'), bAmara: sid('member:b:amara'), bIsreal: sid('member:b:isreal'), cAmara: sid('member:c:amara') };
const APP = { aAmara: sid('app:a:amara'), aIsreal: sid('app:a:isreal'), aDolapo: sid('app:a:dolapo'), bTunde: sid('app:b:tunde'), bAmara: sid('app:b:amara'), bIsreal: sid('app:b:isreal'), cDolapo: sid('app:c:dolapo') };
const AG = sid('agreement:b:v1');
const DISPUTES = [sid('dispute:b:noise'), sid('dispute:a:sublet')];

async function must(label: string, p: PromiseLike<{ error: any }>) {
  const { error } = await p;
  if (error) { console.error(`✗ ${label}: ${error.message}`); process.exit(1); }
  console.log(`✓ ${label}`);
}

async function clean() {
  const listings = Object.values(L), groups = Object.values(G);
  await must('unlink listings', db.from('co_tenancy_listings').update({ group_id: null }).in('id', listings));
  await must('activity', db.from('co_tenancy_activity_logs').delete().or(`listing_id.in.(${listings.join(',')}),group_id.in.(${groups.join(',')})`));
  await must('disputes', db.from('co_tenancy_disputes').delete().in('id', DISPUTES));
  await must('payments', db.from('co_tenancy_payments').delete().like('reference', 'SEED-%'));
  for (const t of ['co_tenancy_posts', 'co_tenancy_expenses', 'co_tenancy_exit_requests', 'co_tenancy_obligations', 'co_tenancy_approvals']) await must(t, db.from(t).delete().in('group_id', groups));
  await must('approvals (listing)', db.from('co_tenancy_approvals').delete().in('listing_id', listings));
  await must('agreements', db.from('co_tenancy_agreements').delete().in('group_id', groups));
  await must('members', db.from('co_tenancy_members').delete().in('group_id', groups));
  await must('groups', db.from('co_tenancy_groups').delete().in('id', groups));
  await must('listings (rooms, applications, viewings cascade)', db.from('co_tenancy_listings').delete().in('id', listings));
}

async function seed() {
  await clean(); // re-running replaces everything so dates stay current
  const now = new Date().toISOString();
  const household = (o: Record<string, unknown>) => ({ smoking: 'no', pets: 'none', workSchedule: 'day', cleanliness: 4, noise: 2, visitors: 3, sharedExpenses: 'split_equally', ...o });

  // ── Listings ──
  await must('listings', db.from('co_tenancy_listings').insert([
    { id: L.a, creator_id: U.tunde, model: 'existing_tenant', source: 'my_tenancy', property_id: PROP_A, tenancy_id: TENANCY_A, landlord_id: U.adebayo, structure: 'approved_occupancy',
      title: 'Spare room in a calm 2-bed flat, Yaba', description: 'I work in tech and I’m out most weekdays. The second bedroom is free from January. Close to the Yaba tech hub, 5 minutes to the main road. Looking for a tidy, respectful professional.',
      address: '12 Herbert Macaulay Way, Yaba, Lagos', state: 'Lagos', lga: 'Lagos Mainland', neighbourhood: 'Yaba', property_type: 'apartment', bedrooms: 2, bathrooms: 2,
      photos: [img('1502672260266-1c1ef2d93688'), img('1505691938895-1758d7feb511'), img('1556909114-f6e7ad7d3136')],
      total_rent_kobo: N(3_000_000), creator_share_kobo: N(1_600_000), frequency: 'yearly', agency_fee_kobo: 0, agreement_fee_kobo: N(20_000),
      utilities_note: 'Prepaid meter, we split tokens by usage. Internet ₦25k/month split equally.', maintenance_note: 'Minor repairs shared; major repairs by the landlord.', electricity: 'prepaid_meter', water: 'borehole', rent_payee: 'landlord',
      household: household({ visitorPolicy: 'Visitors welcome; overnight guests with a day’s notice', cleaning: 'Weekly rota for shared areas', kitchen: 'Shared, clean as you go', wfh: true }),
      gender_preference: 'any', furnished: false, move_in_from: day(25), min_stay_months: 6, tenancy_ends_on: '2027-11-15', occupancy_limit: 2,
      permission_basis: 'landlord_approval', permission_status: 'approved', permission_note: 'Approved in the app by the landlord', rules_accepted_at: at(-12), status: 'application_in_progress', views: 148, published_at: at(-11), expires_at: at(79), created_at: at(-13), updated_at: now },
    { id: L.b, creator_id: U.adebayo, model: 'landlord_managed', source: 'rentcreeb_property', property_id: PROP_B, landlord_id: U.adebayo, structure: 'room_licence',
      title: 'Furnished rooms in a 3-bed apartment, Lekki Phase 1', description: 'Three en-suite rooms let individually in a serviced apartment. 24-hour power from a shared inverter and generator, security, weekly cleaning of shared areas. Each person has their own room agreement with me.',
      address: '7 Admiralty Way, Lekki Phase 1, Lagos', state: 'Lagos', lga: 'Eti-Osa', neighbourhood: 'Lekki Phase 1', property_type: 'apartment', bedrooms: 3, bathrooms: 4,
      photos: [img('1493809842364-78817add7ffb'), img('1522708323590-d24dbb6b0267'), img('1484154218962-a197022b5858'), img('1560448204-e02f11c3d0e2')],
      total_rent_kobo: N(480_000), frequency: 'monthly', agency_fee_kobo: 0, agreement_fee_kobo: 0, utilities_note: 'Service charge covers power backup, water and cleaning. Prepaid electricity is shared by the household.', maintenance_note: 'All repairs by the landlord.',
      electricity: 'shared_meter', water: 'borehole', rent_payee: 'landlord', household: household({ visitorPolicy: 'No overnight guests more than 2 nights a week', cleaning: 'Cleaner comes on Saturdays', kitchen: 'Shared kitchen with labelled shelves', workSchedule: 'flexible' }),
      gender_preference: 'any', furnished: true, move_in_from: day(5), min_stay_months: 6, occupancy_limit: 3,
      permission_basis: 'owner', permission_status: 'approved', rules_accepted_at: at(-120), status: 'published', views: 412, published_at: at(-120), expires_at: at(60), created_at: at(-121), updated_at: now },
    { id: L.c, creator_id: U.amara, model: 'joint_acquisition', source: 'new', structure: 'joint_tenancy',
      title: 'Two professionals looking for a 3-bed in Yaba or Surulere', description: 'I’m a nurse at LUTH (shifts) and want to rent a 3-bedroom with two calm housemates from March. We apply for the flat together and each pay our own share.',
      state: 'Lagos', lga: 'Lagos Mainland', neighbourhood: 'Yaba', property_type: 'apartment', bedrooms: 3, photos: [], budget_min_kobo: N(900_000), budget_max_kobo: N(1_400_000), frequency: 'yearly', agency_fee_kobo: 0, agreement_fee_kobo: 0,
      household: household({ workSchedule: 'shifts', noise: 1, notes: 'Quiet home please: I sleep in the day after night shifts.' }), gender_preference: 'female', move_in_from: day(80), min_stay_months: 12, areas: ['Yaba', 'Surulere', 'Akoka'],
      permission_basis: 'not_required', permission_status: 'not_required', rules_accepted_at: at(-6), status: 'published', views: 61, published_at: at(-6), expires_at: at(84), created_at: at(-6), updated_at: now },
    { id: L.d, creator_id: U.dolapo, model: 'existing_tenant', source: 'new', property_id: PROP_D, tenancy_id: TENANCY_D, structure: 'approved_occupancy',
      title: 'Room in Palm Grove Residences, Surulere', description: 'Second room in my flat at Palm Grove. Gated estate, good water, close to Adeniran Ogunsanya.',
      address: 'Palm Grove Residences, Surulere, Lagos', state: 'Lagos', lga: 'Surulere', neighbourhood: 'Surulere', property_type: 'apartment', bedrooms: 2, bathrooms: 1, photos: [img('1513694203232-719a280e022f')],
      total_rent_kobo: N(1_800_000), creator_share_kobo: N(1_000_000), frequency: 'yearly', agency_fee_kobo: 0, agreement_fee_kobo: 0, electricity: 'prepaid_meter', water: 'borehole', rent_payee: 'primary_tenant',
      household: household({}), gender_preference: 'female', move_in_from: day(30), min_stay_months: 6, tenancy_ends_on: '2027-11-24',
      permission_basis: 'landlord_consent_document', permission_status: 'pending', permission_note: 'Clause 9 of my tenancy allows one approved occupant. Sample data: no document attached.', rules_accepted_at: at(-2),
      status: 'pending_verification', status_note: 'RentCreeb is checking the landlord’s consent.', views: 0, created_at: at(-2), updated_at: now },
  ]));
  await must('rooms', db.from('co_tenancy_rooms').insert([
    { id: R.a1, listing_id: L.a, name: 'Second bedroom', arrangement: 'private', bathroom: 'private', furnished: false, wardrobe: true, air_conditioning: true, storage: true, shared_facilities: ['Kitchen', 'Living room', 'Balcony'], photos: [img('1505691938895-1758d7feb511')], rent_kobo: N(1_400_000), deposit_kobo: N(100_000), available_from: day(25), status: 'reserved', position: 0 },
    { id: R.b1, listing_id: L.b, name: 'Room 1 (en-suite)', arrangement: 'private', bathroom: 'private', furnished: true, wardrobe: true, air_conditioning: true, storage: false, shared_facilities: ['Kitchen', 'Living room', 'Laundry'], photos: [img('1522708323590-d24dbb6b0267')], rent_kobo: N(150_000), deposit_kobo: N(150_000), status: 'occupied', position: 0 },
    { id: R.b2, listing_id: L.b, name: 'Room 2 (en-suite)', arrangement: 'private', bathroom: 'private', furnished: true, wardrobe: true, air_conditioning: true, storage: false, shared_facilities: ['Kitchen', 'Living room', 'Laundry'], photos: [], rent_kobo: N(150_000), deposit_kobo: N(150_000), status: 'occupied', position: 1 },
    { id: R.b3, listing_id: L.b, name: 'Master room with balcony', arrangement: 'private', bathroom: 'private', furnished: true, wardrobe: true, air_conditioning: true, storage: true, shared_facilities: ['Kitchen', 'Living room', 'Laundry'], photos: [img('1484154218962-a197022b5858')], rent_kobo: N(180_000), deposit_kobo: N(180_000), available_from: day(5), status: 'available', position: 2 },
    { id: R.d1, listing_id: L.d, name: 'Second room', arrangement: 'private', bathroom: 'shared', furnished: false, wardrobe: true, air_conditioning: false, storage: false, shared_facilities: ['Kitchen', 'Bathroom'], photos: [], rent_kobo: N(800_000), deposit_kobo: 0, status: 'available', position: 0 },
  ]));

  // ── Households / groups ──
  const B_START = monthStart(-3);
  await must('groups', db.from('co_tenancy_groups').insert([
    { id: G.a, listing_id: L.a, kind: 'household', name: 'Yaba 2-bed (Herbert Macaulay)', lead_id: U.tunde, landlord_id: U.adebayo, property_id: PROP_A, tenancy_id: TENANCY_A, structure: 'approved_occupancy', frequency: 'yearly', total_rent_kobo: N(3_000_000), start_date: '2026-11-16', end_date: '2027-11-15', max_members: 2, status: 'forming', created_at: at(-11), updated_at: now },
    { id: G.b, listing_id: L.b, kind: 'household', name: 'Admiralty Way rooms, Lekki', lead_id: U.adebayo, landlord_id: U.adebayo, property_id: PROP_B, structure: 'room_licence', frequency: 'monthly', total_rent_kobo: N(480_000), start_date: B_START, end_date: day(270), max_members: 3, status: 'exit_requested',
      house_rules: 'Quiet hours 10pm–6am. Clean the kitchen after use. Guests sign in with security.', activated_at: at(-92), created_at: at(-120), updated_at: now },
    { id: G.c, listing_id: L.c, kind: 'search_group', name: 'Yaba / Surulere 3-bed search', lead_id: U.amara, structure: 'joint_tenancy', frequency: 'yearly', max_members: 3, status: 'forming', created_at: at(-6), updated_at: now },
  ]));
  for (const [l, g] of [[L.a, G.a], [L.b, G.b], [L.c, G.c]]) await must('link listing → group', db.from('co_tenancy_listings').update({ group_id: g }).eq('id', l));

  // ── Applications ──
  const app = (id: string, listing: string, room: string | null, applicant: string, status: string, o: Record<string, unknown>) => ({
    id, listing_id: listing, room_id: room, applicant_id: applicant, status, employment_status: 'employed', income_band: '250k_500k', can_afford: true, stay_months: 12, consent_at: at(-5), documents: [],
    emergency_contact: { name: 'Next of kin', phone: '+2348010000000', relation: 'Sibling' }, answers: { work_schedule: 'day', cleanliness: 4, noise_tolerance: 2, visitors: 2, smoking: 'no', pets: 'none', shared_expenses: 'split_equally' },
    last_activity_at: now, created_at: at(-5), updated_at: now, ...o,
  });
  await must('applications', db.from('co_tenancy_applications').insert([
    app(APP.aAmara, L.a, R.a1, U.amara, 'pending_landlord_approval', { intro: 'Hi Tunde, I’m Amara, a nurse at LUTH. I’m tidy, quiet and rarely have guests. Your flat is 10 minutes from work.', occupation: 'Nurse', employer: 'LUTH', move_in_date: day(25),
      decided_by: U.tunde, decided_at: at(-1), decision_note: 'Lovely chat at the viewing. Over to the landlord.', answers: { work_schedule: 'shifts', cleanliness: 5, noise_tolerance: 1, visitors: 1, smoking: 'no', pets: 'none', shared_expenses: 'split_equally' } }),
    app(APP.aIsreal, L.a, R.a1, U.isreal, 'viewing_requested', { intro: 'Software developer working mostly from home. I keep shared spaces clean and I’m happy to split internet.', occupation: 'Software developer', employment_status: 'self_employed', income_band: '500k_1m', move_in_date: day(30),
      answers: { work_schedule: 'remote', cleanliness: 4, noise_tolerance: 3, visitors: 2, smoking: 'no', pets: 'none', shared_expenses: 'split_equally' } }),
    app(APP.aDolapo, L.a, R.a1, U.dolapo, 'pending_verification', { intro: 'Hello! I’m relocating from Ibadan for a new job in Yaba and need a room from January.', occupation: 'Accountant', move_in_date: day(35), income_band: 'prefer_not' }),
    app(APP.bTunde, L.b, R.b3, U.tunde, 'under_review', { intro: 'Considering a move closer to Lekki for work. Clean, quiet, no smoking.', occupation: 'Product designer', employer: 'Paystack', move_in_date: day(20), income_band: '500k_1m' }),
    app(APP.bAmara, L.b, R.b1, U.amara, 'accepted', { intro: 'Moving for a new hospital job.', occupation: 'Nurse', move_in_date: B_START, decided_by: U.adebayo, decided_at: at(-100), created_at: at(-110) }),
    app(APP.bIsreal, L.b, R.b2, U.isreal, 'accepted', { intro: 'Remote developer, very quiet.', occupation: 'Software developer', move_in_date: B_START, decided_by: U.adebayo, decided_at: at(-100), created_at: at(-108) }),
    app(APP.cDolapo, L.c, null, U.dolapo, 'submitted', { intro: 'I’d love to join! I work 9–5 in Surulere and I’m very tidy.', occupation: 'Accountant', move_in_date: day(80), income_band: '250k_500k' }),
  ]));
  await must('viewings', db.from('co_tenancy_viewings').insert([
    { id: sid('viewing:a:amara'), application_id: APP.aAmara, requested_by: U.amara, proposed_at: at(-3, 17), method: 'in_person', message: 'After my shift if that works?', status: 'completed', created_at: at(-4), updated_at: at(-3) },
    { id: sid('viewing:a:isreal'), application_id: APP.aIsreal, requested_by: U.isreal, proposed_at: at(2, 16), method: 'video', message: 'Could we do a video walk-through first?', status: 'requested', created_at: at(-1), updated_at: at(-1) },
    { id: sid('viewing:b:tunde'), application_id: APP.bTunde, requested_by: U.adebayo, proposed_at: at(3, 11), method: 'in_person', message: 'Saturday morning works for me.', status: 'accepted', created_at: at(-1), updated_at: now },
  ]));
  await must('approvals', db.from('co_tenancy_approvals').insert([
    { id: sid('approval:a:permission'), kind: 'listing_permission', listing_id: L.a, group_id: G.a, requested_by: U.tunde, approver_id: U.adebayo, status: 'approved', note: 'Fine by me, as long as I meet them first.', decided_by: U.adebayo, decided_at: at(-12), created_at: at(-13) },
    { id: sid('approval:a:amara'), kind: 'occupant', listing_id: L.a, application_id: APP.aAmara, group_id: G.a, requested_by: U.tunde, approver_id: U.adebayo, status: 'pending', created_at: at(-1) },
    { id: sid('approval:d:permission'), kind: 'listing_permission', listing_id: L.d, requested_by: U.dolapo, approver_id: null, status: 'pending', note: 'Consent document to review', created_at: at(-2) },
  ]));

  // ── Members ──
  await must('members', db.from('co_tenancy_members').insert([
    { id: M.aTunde, group_id: G.a, user_id: U.tunde, role: 'primary_tenant', share_kobo: N(1_600_000), deposit_kobo: 0, status: 'active', starts_on: '2026-11-16', joined_at: at(-11) },
    { id: M.bAmara, group_id: G.b, user_id: U.amara, room_id: R.b1, application_id: APP.bAmara, role: 'occupant', share_kobo: N(150_000), deposit_kobo: N(150_000), status: 'active', starts_on: B_START, joined_at: at(-100) },
    { id: M.bIsreal, group_id: G.b, user_id: U.isreal, room_id: R.b2, application_id: APP.bIsreal, role: 'occupant', share_kobo: N(150_000), deposit_kobo: N(150_000), status: 'exiting', starts_on: B_START, joined_at: at(-100) },
    { id: M.cAmara, group_id: G.c, user_id: U.amara, role: 'lead', share_kobo: 0, deposit_kobo: 0, status: 'active', joined_at: at(-6) },
  ]));

  // ── Household B agreement (signed, fingerprint valid) ──
  const fields: AgreementFields = {
    propertyAddress: '7 Admiralty Way, Lekki Phase 1, Lagos', state: 'Lagos', structure: 'room_licence', startDate: B_START, endDate: day(270), frequency: 'monthly', totalRentKobo: N(480_000), noticeDays: 30,
    landlord: { name: 'Adebayo Okafor', onPlatform: true, consent: 'signs' },
    parties: [{ userId: U.amara, name: 'Amara Eze', role: 'occupant', room: 'Room 1 (en-suite)', shareKobo: N(150_000), depositKobo: N(150_000) }, { userId: U.isreal, name: 'Isreal', role: 'occupant', room: 'Room 2 (en-suite)', shareKobo: N(150_000), depositKobo: N(150_000) }],
    utilities: 'Service charge covers power backup, water and cleaning. Prepaid electricity is shared by the household.', maintenance: 'All repairs by the landlord.', sharedSpaces: ['Kitchen', 'Living room', 'Laundry'],
    houseRules: 'Quiet hours 10pm–6am. Clean the kitchen after use. Guests sign in with security.', visitors: 'No overnight guests more than 2 nights a week',
  };
  const clauses = agreementClauses(fields);
  await must('agreement', db.from('co_tenancy_agreements').insert({ id: AG, group_id: G.b, version: 1, structure: 'room_licence', title: AGREEMENT_TITLE.room_licence, fields, clauses, content_hash: agreementHash(fields, clauses), status: 'signed', created_by: U.adebayo, signed_at: at(-95), created_at: at(-98) }));
  await must('signatures', db.from('co_tenancy_signatures').insert([
    { id: sid('sig:b:landlord'), agreement_id: AG, user_id: U.adebayo, party_role: 'landlord', signature: 'Adebayo Okafor', signed_at: at(-97), meta: { seed: true } },
    { id: sid('sig:b:amara'), agreement_id: AG, user_id: U.amara, party_role: 'occupant', signature: 'Amara Eze', signed_at: at(-96), meta: { seed: true } },
    { id: sid('sig:b:isreal'), agreement_id: AG, user_id: U.isreal, party_role: 'occupant', signature: 'Isreal', signed_at: at(-95), meta: { seed: true } },
  ]));

  // ── Household B money: deposits + 3 past months paid, this month Amara paid / Isreal part-paid (offline ₦50k awaiting confirmation) ──
  const obligations: any[] = []; const payments: any[] = [];
  const ob = (key: string, member: string, user: string, kind: string, label: string, amount: number, paid: number, due: string, status: string, o: Record<string, unknown> = {}) => {
    const id = sid('ob:' + key); obligations.push({ id, group_id: G.b, member_id: member, user_id: user, payee_id: U.adebayo, kind, label, amount_kobo: amount, paid_kobo: paid, due_date: due, status, created_at: at(-98), ...o }); return id;
  };
  const pay = (key: string, obligation: string, payer: string, amount: number, o: Record<string, unknown>) => payments.push({ id: sid('pay:' + key), obligation_id: obligation, payer_id: payer, amount_kobo: amount, reference: 'SEED-' + key.toUpperCase().replace(/[^A-Z0-9]/g, ''), created_at: at(-1), ...o });
  for (const [who, member, uid] of [['amara', M.bAmara, U.amara], ['isreal', M.bIsreal, U.isreal]] as const) {
    const dep = ob(`dep:${who}`, member, uid, 'deposit', 'Refundable deposit', N(150_000), N(150_000), B_START, 'paid', { required_for_activation: true });
    pay(`dep:${who}`, dep, uid, N(150_000), { source: 'rentcreeb', status: 'confirmed', method: 'card', confirmed_at: at(-94), created_at: at(-94) });
    for (const m of [-3, -2, -1]) {
      const o = ob(`rent:${who}:${m}`, member, uid, 'rent', `Rent ${monthStart(m).slice(0, 7)}`, N(150_000), N(150_000), monthStart(m), 'paid', { period_start: monthStart(m), period_end: monthEnd(m), required_for_activation: m === -3 });
      pay(`rent:${who}:${m}`, o, uid, N(150_000), { source: 'rentcreeb', status: 'confirmed', method: 'card', confirmed_at: at(-90 + (m + 3) * 30), created_at: at(-90 + (m + 3) * 30) });
    }
  }
  const nowA = ob('rent:amara:0', M.bAmara, U.amara, 'rent', `Rent ${monthStart(0).slice(0, 7)}`, N(150_000), N(150_000), monthStart(0), 'paid', { period_start: monthStart(0), period_end: monthEnd(0) });
  pay('rent:amara:0', nowA, U.amara, N(150_000), { source: 'rentcreeb', status: 'confirmed', method: 'card', confirmed_at: at(-4), created_at: at(-4) });
  const nowI = ob('rent:isreal:0', M.bIsreal, U.isreal, 'rent', `Rent ${monthStart(0).slice(0, 7)}`, N(150_000), N(100_000), monthStart(0), 'partially_paid', { period_start: monthStart(0), period_end: monthEnd(0), reminders_sent: [3, 1] });
  pay('rent:isreal:0a', nowI, U.isreal, N(100_000), { source: 'rentcreeb', status: 'confirmed', method: 'card', confirmed_at: at(-3), created_at: at(-3) });
  pay('rent:isreal:0b', nowI, U.isreal, N(50_000), { source: 'offline', status: 'pending', method: 'bank_transfer', note: 'Sent the balance by transfer to GTBank.' });
  await must('obligations', db.from('co_tenancy_obligations').insert(obligations));
  await must('payments', db.from('co_tenancy_payments').insert(payments));

  await must('expenses', db.from('co_tenancy_expenses').insert([
    { id: sid('exp:b:power'), group_id: G.b, created_by: U.amara, title: 'Electricity token, this month', category: 'electricity', amount_kobo: N(30_000), incurred_on: day(-6), status: 'open',
      shares: [{ userId: U.amara, shareKobo: N(15_000), settled: true }, { userId: U.isreal, shareKobo: N(15_000), settled: false }], created_at: at(-6) },
    { id: sid('exp:b:wifi'), group_id: G.b, created_by: U.isreal, title: 'Starlink subscription', category: 'internet', amount_kobo: N(38_000), incurred_on: day(-35), status: 'settled',
      shares: [{ userId: U.amara, shareKobo: N(19_000), settled: true }, { userId: U.isreal, shareKobo: N(19_000), settled: true }], created_at: at(-35) },
  ]));
  await must('posts', db.from('co_tenancy_posts').insert([
    { id: sid('post:b:1'), group_id: G.b, author_id: U.adebayo, body: 'The plumber is coming on Thursday at 10am to service the water heaters. Please leave your bathroom doors unlocked.', photos: [], created_at: at(-8) },
    { id: sid('post:b:2'), group_id: G.b, author_id: U.amara, body: 'I’ve bought the electricity token for this month, it’s in the expenses tab.', photos: [], created_at: at(-6) },
  ]));
  await must('exit request', db.from('co_tenancy_exit_requests').insert({ id: sid('exit:b:isreal'), group_id: G.b, member_id: M.bIsreal, user_id: U.isreal, departure_date: day(45), reason: 'Relocating to Abuja for a new contract.', wants_replacement: true,
    status: 'notice_period', outstanding_kobo: N(50_000), settlement: { outstandingKobo: N(50_000), noticeDays: 30, noticeOk: true, note: 'You still owe ₦50,000 under the agreement. Leaving does not cancel it.' }, acknowledged_by: U.adebayo, acknowledged_at: at(-1), created_at: at(-2) }));

  // ── Reports for the admin ──
  await must('disputes', db.from('co_tenancy_disputes').insert([
    { id: DISPUTES[0], ref: 'CT-SD0001', kind: 'dispute', group_id: G.b, listing_id: L.b, raised_by: U.amara, against_user_id: U.isreal, category: 'noise', description: 'Loud calls after midnight most weekdays despite the quiet-hours rule. I’ve asked twice on the board.', evidence: [], status: 'open', created_at: at(-2), updated_at: at(-2) },
    { id: DISPUTES[1], ref: 'CT-SD0002', kind: 'unauthorized_subletting', listing_id: L.d, raised_by: U.tunde, against_user_id: U.dolapo, category: 'permission', description: 'Sample report: I don’t think the estate allows subletting at Palm Grove.', evidence: [], status: 'investigating', created_at: at(-1), updated_at: at(-1) },
  ]));

  // ── Preferences (only for people who haven't set their own) ──
  const prefs = [
    { user_id: U.tunde, work_schedule: 'day', cleanliness: 4, noise_tolerance: 2, visitors: 3, shared_expenses: 'split_equally', smoking: 'no', pets: 'none', cooking: 'sometimes', sleep: 'late', budget_max_kobo: N(2_000_000), areas: ['Yaba', 'Lekki'], stay_months: 12 },
    { user_id: U.amara, work_schedule: 'shifts', cleanliness: 5, noise_tolerance: 1, visitors: 1, shared_expenses: 'split_equally', smoking: 'no', pets: 'none', cooking: 'often', sleep: 'varies', budget_max_kobo: N(1_500_000), areas: ['Yaba', 'Surulere'], stay_months: 12, wants_private_bathroom: true },
    { user_id: U.isreal, work_schedule: 'remote', cleanliness: 4, noise_tolerance: 3, visitors: 2, shared_expenses: 'by_usage', smoking: 'no', pets: 'ok_with_pets', cooking: 'rarely', sleep: 'late', budget_max_kobo: N(1_800_000), areas: ['Lekki', 'Yaba'], stay_months: 6 },
  ];
  const { data: have } = await db.from('co_tenancy_preferences').select('user_id').in('user_id', prefs.map((p) => p.user_id));
  const missing = prefs.filter((p) => !(have ?? []).some((h: any) => h.user_id === p.user_id));
  if (missing.length) await must('preferences', db.from('co_tenancy_preferences').insert(missing.map((p) => ({ ...p, updated_at: now }))));

  await must('activity', db.from('co_tenancy_activity_logs').insert([
    { listing_id: L.a, group_id: G.a, actor_id: U.tunde, action: 'listing.published', detail: { seed: true }, created_at: at(-11) },
    { listing_id: L.a, application_id: APP.aAmara, actor_id: U.tunde, action: 'application.accepted', detail: { seed: true }, created_at: at(-1) },
    { group_id: G.b, actor_id: U.adebayo, action: 'agreement.generated', detail: { version: 1, seed: true }, created_at: at(-98) },
    { group_id: G.b, actor_id: null, action: 'group.activated', detail: { seed: true }, created_at: at(-92) },
    { group_id: G.b, actor_id: U.isreal, action: 'payment.offline_recorded', detail: { amountKobo: N(50_000), seed: true }, created_at: at(-1) },
    { group_id: G.b, actor_id: U.isreal, action: 'exit.requested', detail: { departure: day(45), seed: true }, created_at: at(-2) },
    { listing_id: L.d, actor_id: U.dolapo, action: 'listing.permission_submitted', detail: { basis: 'landlord_consent_document', seed: true }, created_at: at(-2) },
  ]));
  console.log('\nCo-Tenancy sample data ready. Sign in as tenant@, tenant2@ (Amara), landlord@ (Adebayo) or as an admin to explore.');
}

if (CLEAN) { await clean(); console.log('Removed Co-Tenancy sample data.'); } else await seed();
