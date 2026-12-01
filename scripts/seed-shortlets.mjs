// Shortlet sample data (migration 045): listings with booking settings, calendar, bookings in every state, reviews and
// booking chats, attached to the demo accounts.
//
//   node scripts/seed-shortlets.mjs           insert / refresh (safe to re-run)
//   node scripts/seed-shortlets.mjs --clean   remove everything this script added
//
// Every row has a deterministic id, so re-running updates instead of duplicating. No payments, escrows or wallet money
// are created: the bookings show how things look, and no payout or deposit return can be triggered from them.
import 'dotenv/config';
import { createHash } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const CLEAN = process.argv.includes('--clean');

const sid = (key) => {
  const h = createHash('sha1').update('rentcreeb-shortlet-seed:' + key).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const code = (key) => 'RCS-' + createHash('sha1').update('code:' + key).digest('hex').slice(0, 6).toUpperCase();
const N = (naira) => Math.round(naira * 100);
const img = (id) => `https://images.unsplash.com/photo-${id}?w=1200&q=80`;
// Dates in Lagos (UTC+1).
const TODAY = new Date(Date.now() + 3600e3).toISOString().slice(0, 10);
const day = (n) => { const d = new Date(`${TODAY}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const iso = (n, hour = 10) => { const d = new Date(`${day(Math.floor(n))}T00:00:00Z`); d.setUTCHours(hour - 1); return new Date(d.getTime() + (n - Math.floor(n)) * 864e5).toISOString(); };

const U = {
  tunde: '33333333-3333-4333-8333-333333333333',   // tenant@rentcreeb.test (guest)
  amara: '44444444-4444-4444-8444-444444444444',   // tenant (guest)
  isreal: 'd7127eb9-e837-46fd-8599-e42ee319869b',  // tenant (guest)
  adebayo: '11111111-1111-4111-8111-111111111111', // landlord@rentcreeb.test (host, has payout account)
  chinedu: '55555555-5555-4555-8555-555555555555', // agent@rentcreeb.test (host, has payout account)
  olapade: 'a61bb547-618a-4203-983d-fd5fd9e22566', // estate manager (host, has payout account)
};

const POLICIES = {
  flexible: { name: 'Flexible', summary: 'Full refund until 24 hours before check-in. After that, everything except the first night is refunded.' },
  moderate: { name: 'Moderate', summary: 'Full refund until 5 days before check-in, 50% until 24 hours before, then no refund of the stay.' },
  strict: { name: 'Strict', summary: 'Full refund within 48 hours of booking if check-in is at least 14 days away. 50% until 7 days before, then no refund of the stay.' },
  non_refundable: { name: 'Non-refundable', summary: 'The stay is not refundable. Cleaning fee and deposit are refunded if you cancel before check-in.' },
};
const NOTE = 'Cleaning fee and deposit are refunded for any cancellation before check-in. The guest service fee is refunded when the stay is refunded in full. If the host cancels, you get everything back.';
const FEE_PCT = Number(process.env.SHORTLET_GUEST_FEE_PCT ?? 5), COMMISSION_PCT = Number(process.env.SHORTLET_COMMISSION_PCT ?? 10);

const rows = { properties: [], property_media: [], shortlet_settings: [], shortlet_calendar: [], shortlet_bookings: [], shortlet_reviews: [], conversations: [], messages: [] };
const L = {};

// ───────── listings ─────────
function listing(key, owner, p, s) {
  const id = sid('prop:' + key);
  L[key] = { id, owner, s, title: p.title };
  rows.properties.push({
    id, owner_id: owner, title: p.title, description: p.description, address: p.address, area: p.area, city: p.city ?? 'Lagos', state: p.state ?? 'Lagos',
    lat: p.lat, lng: p.lng, price_kobo: s.nightly_kobo, price_period: 'night', listed_in: 'short-let', property_type: p.type, bedrooms: p.beds, bathrooms: p.baths,
    size_sqm: p.size ?? null, parking: true, parking_spaces: p.parking ?? 1, amenities: p.amenities ?? [], security_features: p.security ?? [],
    inspection_fee_kobo: null, caution_fee_kobo: null, agency_fee_kobo: null, landmark: p.landmark ?? null,
    status: p.status ?? 'approved', is_verified: (p.status ?? 'approved') === 'approved', unit_mode: 'single',
    created_at: iso(p.createdDays ?? -90), updated_at: iso(p.createdDays ?? -90),
  });
  p.photos.forEach((ph, i) => rows.property_media.push({ id: sid(`media:${key}:${i}`), property_id: id, url: img(ph), media_type: 'image', position: i }));
  rows.shortlet_settings.push({
    property_id: id, weekend_kobo: null, weekly_discount_pct: 0, monthly_discount_pct: 0, cleaning_fee_kobo: 0, deposit_kobo: 0, extra_guest_fee_kobo: 0,
    guests_included: 2, beds: p.beds, min_nights: 1, max_nights: 90, check_in_time: '14:00', check_out_time: '12:00', checkin_method: 'meet_greet',
    checkin_instructions: null, wifi_details: null, caretaker_phone: null, house_rules: null, cancellation_policy: 'moderate', booking_mode: 'request',
    request_expiry_hours: 24, advance_days: 365, updated_at: new Date().toISOString(), ...s,
  });
}

listing('lekkiStudio', U.chinedu, {
  title: 'Cosy Studio Apartment in Lekki Phase 1', type: 'studio', beds: 1, baths: 1, size: 45, area: 'Lekki Phase 1', lat: 6.4474, lng: 3.4723,
  address: '18 Admiralty Way, Lekki Phase 1, Lagos', landmark: 'Near Lekki Phase 1 roundabout',
  description: 'A bright, fully furnished studio a short walk from Admiralty Way restaurants and the Lekki Conservation Centre. Queen bed, work desk, fast fibre Wi-Fi and 24-hour power. Ideal for business trips and short city breaks.',
  amenities: ['24/7 Power', 'Air Conditioning', 'Furnished'], security: ['Access Gate', 'Security Guard', 'CCTV'],
  photos: ['1522708323590-d24dbb6b0267', '1502672260266-1c1ef2d93688', '1554995207-c18c203602cb', '1556909114-f6e7ad7d3136'],
}, {
  nightly_kobo: N(45_000), weekend_kobo: N(55_000), weekly_discount_pct: 10, monthly_discount_pct: 25, cleaning_fee_kobo: N(10_000), deposit_kobo: N(30_000),
  guests_included: 2, max_guests: 2, beds: 1, min_nights: 1, checkin_method: 'lockbox', booking_mode: 'instant', cancellation_policy: 'flexible',
  checkin_instructions: 'Enter through the main gate and tell security you are staying in Flat 3B. The key is in the black lockbox beside the door: code 4821.',
  wifi_details: 'Network: RC-Lekki-3B  ·  Password: welcome2lagos', caretaker_phone: '08031234567',
  house_rules: 'No parties or events.\nNo smoking indoors.\nQuiet hours 10pm – 7am.\nVisitors must be registered with security.',
  amenities: ['Wi-Fi', 'Air conditioning', 'Electricity backup', 'Water supply', 'Clean towels', 'Bed linen', 'Smart TV', "Netflix (host's account)", 'Refrigerator', 'Microwave', 'Kitchen utensils', 'Workspace', 'Gated premises', 'Security personnel'],
});

listing('viLuxury', U.adebayo, {
  title: 'Luxury 2 Bedroom Apartment with Ocean View, Victoria Island', type: 'serviced-apartment', beds: 2, baths: 2, size: 120, area: 'Victoria Island', lat: 6.4281, lng: 3.4219,
  address: '7 Ahmadu Bello Way, Victoria Island, Lagos', landmark: 'Opposite Eko Atlantic gate',
  description: 'Elegant two-bedroom apartment on the 9th floor with views over Eko Atlantic. Both rooms are en-suite. The building has a pool, gym, lifts and round-the-clock security. Minutes from the business district, restaurants and nightlife.',
  amenities: ['Swimming Pool', 'Gym', 'Elevator', '24/7 Power'], security: ['Access Gate', 'CCTV', 'Security Guard'],
  photos: ['1600596542815-ffad4c1539a9', '1600585154340-be6161a56a0c', '1600566753190-17f0baa2a6c3', '1484154218962-a197022b5858', '1556911220-bff31c812dba'],
}, {
  nightly_kobo: N(120_000), weekend_kobo: N(140_000), weekly_discount_pct: 10, monthly_discount_pct: 20, cleaning_fee_kobo: N(20_000), deposit_kobo: N(100_000),
  extra_guest_fee_kobo: N(10_000), guests_included: 2, max_guests: 4, beds: 2, min_nights: 2, checkin_method: 'reception', booking_mode: 'request', cancellation_policy: 'moderate',
  checkin_instructions: 'Collect your access card from the front desk in the lobby (show your ID and booking code). Apartment 9C, take lift B.',
  wifi_details: 'Network: Ocean9C  ·  Password: VI-9c-guest', caretaker_phone: '08029876543',
  house_rules: 'No parties.\nNo smoking anywhere in the building.\nPool open 7am – 9pm.\nMaximum 4 guests.',
  amenities: ['Wi-Fi', 'Air conditioning', 'Electricity backup', 'Water supply', 'Clean towels', 'Bed linen', 'Toiletries', 'Smart TV', "Netflix (host's account)", 'Cable TV', 'Refrigerator', 'Microwave', 'Cooker', 'Coffee machine', 'Swimming pool', 'Balcony', 'Gym', 'Parking', 'Elevator', 'Gated premises', 'Security personnel', 'CCTV (outdoor / shared areas only)', 'Fire safety equipment'],
});

listing('ikoyiPenthouse', U.olapade, {
  title: '3 Bedroom Penthouse with Rooftop Terrace, Ikoyi', type: 'penthouse', beds: 3, baths: 4, size: 260, area: 'Ikoyi', lat: 6.4549, lng: 3.4366, parking: 2,
  address: '3 Bourdillon Road, Ikoyi, Lagos', landmark: 'Off Bourdillon Road',
  description: 'Top-floor penthouse with a private rooftop terrace, a chef’s kitchen and three en-suite bedrooms. Perfect for families and small groups. Two parking spaces, private lift and a resident caretaker.',
  amenities: ['Rooftop Terrace', 'Elevator', '24/7 Power', 'Parking'], security: ['Access Gate', 'CCTV', 'Security Guard', 'Electric Fencing'],
  photos: ['1613490493576-7fde63acd811', '1600047509807-ba8f99d2cdde', '1600573472550-8090b5e0745e', '1512917774080-9991f1c4c750', '1505691938895-1758d7feb511'],
}, {
  nightly_kobo: N(250_000), weekend_kobo: N(300_000), weekly_discount_pct: 15, monthly_discount_pct: 30, cleaning_fee_kobo: N(35_000), deposit_kobo: N(200_000),
  extra_guest_fee_kobo: N(15_000), guests_included: 4, max_guests: 6, beds: 3, min_nights: 2, checkin_method: 'caretaker', booking_mode: 'instant', cancellation_policy: 'strict',
  checkin_instructions: 'Mr. Sunday, the caretaker, will meet you at the gate and hand over the keys. Call him 30 minutes before you arrive.',
  wifi_details: 'Network: Penthouse-Ikoyi  ·  Password: rooftop2026', caretaker_phone: '08055551234',
  house_rules: 'No parties or loud music on the terrace after 10pm.\nNo smoking indoors.\nChildren must be supervised on the terrace.',
  amenities: ['Wi-Fi', 'Air conditioning', 'Electricity backup', 'Water supply', 'Clean towels', 'Bed linen', 'Toiletries', 'Smart TV', "Netflix (host's account)", 'Cable TV', 'Gaming console', 'Refrigerator', 'Microwave', 'Cooker', 'Kitchen utensils', 'Coffee machine', 'Balcony', 'Parking', 'Elevator', 'Workspace', 'Gated premises', 'Security personnel', 'CCTV (outdoor / shared areas only)', 'Secure access', 'Fire safety equipment'],
});

listing('yabaLoft', U.chinedu, {
  title: 'Modern 1 Bedroom Loft near Yaba Tech Hub', type: 'apartment', beds: 1, baths: 1, size: 55, area: 'Yaba', lat: 6.5095, lng: 3.3711,
  address: '24 Herbert Macaulay Way, Yaba, Lagos', landmark: 'Near the Yaba tech cluster',
  description: 'A stylish, affordable loft for founders, students and visiting professionals. Fibre internet, a proper desk and a quiet street a few minutes from Yaba’s tech hubs and UNILAG.',
  amenities: ['Furnished', 'Prepaid Meter'], security: ['Access Gate'],
  photos: ['1560448204-e02f11c3d0e2', '1493809842364-78817add7ffb', '1586023492125-27b2c045efd7'],
}, {
  nightly_kobo: N(28_000), cleaning_fee_kobo: N(5_000), guests_included: 1, max_guests: 2, extra_guest_fee_kobo: N(5_000), beds: 1, min_nights: 1,
  checkin_method: 'key_handover', booking_mode: 'instant', cancellation_policy: 'flexible', weekly_discount_pct: 10, monthly_discount_pct: 20,
  checkin_instructions: 'Chinedu will hand over the keys in person. Message him in the booking chat with your arrival time.',
  wifi_details: 'Network: YabaLoft  ·  Password: buildthings', house_rules: 'No smoking indoors.\nNo parties.',
  amenities: ['Wi-Fi', 'Air conditioning', 'Electricity backup', 'Water supply', 'Bed linen', 'Clean towels', 'Smart TV', 'Refrigerator', 'Microwave', 'Kitchen utensils', 'Workspace'],
});

listing('ikejaServiced', U.adebayo, {
  title: 'Serviced 2 Bedroom Apartment, Ikeja GRA', type: 'serviced-apartment', beds: 2, baths: 2, size: 110, area: 'Ikeja GRA', lat: 6.5833, lng: 3.3583,
  address: '15 Isaac John Street, Ikeja GRA, Lagos', landmark: '10 minutes from the airport',
  description: 'Quiet serviced apartment in leafy Ikeja GRA, ten minutes from the airport. Daily housekeeping, 24-hour power and a backup water supply. Great for airport stopovers and longer work stays (big discounts for weekly and monthly stays).',
  amenities: ['24/7 Power', 'Borehole', 'Furnished'], security: ['Access Gate', 'Security Guard'],
  photos: ['1574362848149-11496d93a7c7', '1595428774223-ef52624120d2', '1584622650111-993a426fbf0a', '1560185127-6ed189bf02f4'],
}, {
  nightly_kobo: N(75_000), weekly_discount_pct: 15, monthly_discount_pct: 30, cleaning_fee_kobo: N(15_000), deposit_kobo: N(50_000),
  guests_included: 2, max_guests: 4, extra_guest_fee_kobo: N(7_500), beds: 2, min_nights: 1, max_nights: 120,
  checkin_method: 'meet_greet', booking_mode: 'instant', cancellation_policy: 'moderate', check_in_time: '13:00', check_out_time: '11:00',
  checkin_instructions: 'The housekeeper, Mrs. Bisi, will welcome you at the apartment and show you around.',
  wifi_details: 'Network: GRA-Suite  ·  Password: ikeja2026', caretaker_phone: '08061112233',
  house_rules: 'No parties.\nNo smoking indoors.\nHousekeeping comes daily at 11am (let us know if you prefer a different time).',
  amenities: ['Wi-Fi', 'Air conditioning', 'Electricity backup', 'Water supply', 'Clean towels', 'Bed linen', 'Toiletries', 'Smart TV', 'Cable TV', 'Refrigerator', 'Microwave', 'Cooker', 'Kitchen utensils', 'Parking', 'Workspace', 'Gated premises', 'Security personnel'],
});

listing('abujaWuse', U.olapade, {
  title: 'Executive 1 Bedroom Apartment, Wuse 2', type: 'apartment', beds: 1, baths: 1, size: 70, area: 'Wuse 2', city: 'Abuja', state: 'FCT', lat: 9.0790, lng: 7.4720,
  address: '12 Aminu Kano Crescent, Wuse 2, Abuja', landmark: 'Off Banex junction',
  description: 'Smart, well-located apartment on Aminu Kano Crescent, close to restaurants, malls and the business district. Ideal for business travellers visiting Abuja.',
  amenities: ['Furnished', '24/7 Power'], security: ['Access Gate', 'CCTV'],
  photos: ['1505691938895-1758d7feb511', '1536376072261-38c75010e6c9', '1524758631624-e2822e304c36'],
}, {
  nightly_kobo: N(60_000), cleaning_fee_kobo: N(10_000), deposit_kobo: N(40_000), guests_included: 2, max_guests: 2, beds: 1, min_nights: 2,
  checkin_method: 'smart_lock', booking_mode: 'request', cancellation_policy: 'non_refundable', request_expiry_hours: 12,
  checkin_instructions: 'A smart-lock code is sent in the booking chat on the morning of your arrival. Flat 2A, second floor.',
  wifi_details: 'Network: Wuse2-2A  ·  Password: abuja-stay', house_rules: 'No smoking.\nNo parties.\nNo extra overnight guests.',
  amenities: ['Wi-Fi', 'Air conditioning', 'Electricity backup', 'Water supply', 'Clean towels', 'Bed linen', 'Smart TV', 'Refrigerator', 'Microwave', 'Workspace', 'Gated premises', 'Secure access'],
});

// Under review (shows "Under review" in Hosting; not in search).
listing('ajahNew', U.chinedu, {
  title: 'Family 2 Bedroom Flat near Novare Mall, Ajah', type: 'apartment', beds: 2, baths: 2, size: 95, area: 'Ajah', lat: 6.4698, lng: 3.5852, status: 'pending', createdDays: -1,
  address: '5 Abraham Adesanya Road, Ajah, Lagos',
  description: 'Spacious two-bedroom flat for families, close to Novare Mall and the beach. Newly furnished.',
  photos: ['1570129477492-45c003edd2be', '1568605114967-8130f3a36994', '1580587771525-78b9dba3b914'],
}, {
  nightly_kobo: N(50_000), cleaning_fee_kobo: N(10_000), guests_included: 3, max_guests: 5, extra_guest_fee_kobo: N(5_000), beds: 2, min_nights: 1,
  booking_mode: 'request', cancellation_policy: 'moderate', amenities: ['Wi-Fi', 'Air conditioning', 'Electricity backup', 'Smart TV', 'Refrigerator', 'Parking'],
});

// ───────── calendar: blocked nights and special prices ─────────
const cal = (key, offset, available, priceNaira = null, note = null) => rows.shortlet_calendar.push({ property_id: L[key].id, day: day(offset), available, price_kobo: priceNaira ? N(priceNaira) : null, note });
[20, 21, 22].forEach((d) => cal('viLuxury', d, false, null, 'Owner using the apartment'));
cal('ikoyiPenthouse', 24, true, 400_000, 'Christmas Eve');
cal('ikoyiPenthouse', 30, true, 450_000, "New Year's Eve");
cal('lekkiStudio', 30, true, 85_000, "New Year's Eve");
[9, 10].forEach((d) => cal('yabaLoft', d, false, null, 'Maintenance: repainting'));

// ───────── pricing (same rules as services/shortlets.ts quote()) ─────────
function quote(s, ci, co, guests) {
  const nightly = [];
  for (let d = ci; d < co; d = new Date(Date.parse(`${d}T00:00:00Z`) + 864e5).toISOString().slice(0, 10)) {
    const ov = rows.shortlet_calendar.find((c) => c.property_id === s.property_id && c.day === d && c.price_kobo);
    const dow = new Date(`${d}T12:00:00Z`).getUTCDay();
    nightly.push({ date: d, priceKobo: ov ? ov.price_kobo : (dow === 5 || dow === 6) && s.weekend_kobo ? s.weekend_kobo : s.nightly_kobo });
  }
  const nights = nightly.length;
  const before = nightly.reduce((a, n) => a + n.priceKobo, 0);
  const discountPct = nights >= 28 ? s.monthly_discount_pct : nights >= 7 ? s.weekly_discount_pct : 0;
  const discountKobo = Math.round(before * discountPct / 100);
  const accommodationKobo = before - discountKobo;
  const extraGuestKobo = Math.max(0, guests - s.guests_included) * s.extra_guest_fee_kobo * nights;
  const cleaningKobo = s.cleaning_fee_kobo, depositKobo = s.deposit_kobo;
  const serviceFeeKobo = Math.round((accommodationKobo + extraGuestKobo) * FEE_PCT / 100);
  const commissionKobo = Math.round((accommodationKobo + extraGuestKobo) * COMMISSION_PCT / 100);
  const hostGross = accommodationKobo + extraGuestKobo + cleaningKobo;
  const p = POLICIES[s.cancellation_policy];
  return { checkIn: ci, checkOut: co, nights, guests, nightly, accommodationBeforeDiscountKobo: before, discountPct, discountKobo, accommodationKobo, extraGuestKobo,
    cleaningKobo, serviceFeeKobo, depositKobo, totalKobo: hostGross + serviceFeeKobo + depositKobo, commissionKobo, hostPayoutKobo: hostGross - commissionKobo,
    policy: { key: s.cancellation_policy, name: p.name, summary: p.summary, note: NOTE } };
}

// ───────── bookings ─────────
const settingsOf = (key) => rows.shortlet_settings.find((x) => x.property_id === L[key].id);
function booking(key, listingKey, guest, ciOff, coOff, guests, status, extra = {}) {
  const s = settingsOf(listingKey); const ci = day(ciOff), co = day(coOff);
  const q = quote(s, ci, co, guests);
  const paid = ['confirmed', 'completed'].includes(status) || extra.payment_status === 'refunded' || extra.payment_status === 'partially_refunded';
  // Upcoming bookings were made today (so this month's earnings show); past ones well before their stay.
  const created = ciOff >= 0 ? iso(-0.3) : iso(Math.min(ciOff - 10, -1));
  const b = {
    id: sid('booking:' + key), code: code(key), property_id: L[listingKey].id, guest_id: guest, host_id: L[listingKey].owner,
    check_in: ci, check_out: co, nights: q.nights, guests, status, payment_status: paid ? 'paid' : 'unpaid',
    checkin_status: 'not_checked_in', refund_status: 'none', payout_status: 'awaiting_settlement', deposit_status: paid && q.depositKobo ? 'held' : 'none',
    pricing: q, policy: { ...q.policy, checkInTime: s.check_in_time, checkOutTime: s.check_out_time },
    accommodation_kobo: q.accommodationKobo, extra_guest_kobo: q.extraGuestKobo, cleaning_kobo: q.cleaningKobo, service_fee_kobo: q.serviceFeeKobo,
    deposit_kobo: q.depositKobo, total_kobo: q.totalKobo, commission_kobo: q.commissionKobo, host_payout_kobo: q.hostPayoutKobo,
    hold_expires_at: null, request_expires_at: null, payment_id: null, escrow_id: null, conversation_id: null, guest_note: null,
    cancelled_by: null, cancel_reason: null, cancelled_at: null, refund_kobo: 0,
    confirmed_at: paid ? created : null, checked_in_at: null, checked_out_at: null, payout_released_at: null, created_at: created, updated_at: created,
    ...extra,
  };
  rows.shortlet_bookings.push(b);
  return b;
}
function chat(b, lines) {
  const conv = { id: sid('conv:' + b.id), context_type: 'shortlet', context_id: b.id, participant_a: b.guest_id, participant_b: b.host_id, created_at: b.created_at };
  rows.conversations.push(conv); b.conversation_id = conv.id;
  lines.forEach(([from, body, hoursAfter], i) => {
    const at = new Date(Date.parse(b.created_at) + hoursAfter * 3600e3).toISOString();
    rows.messages.push({ id: sid(`msg:${b.id}:${i}`), conversation_id: conv.id, sender_id: from === 'guest' ? b.guest_id : b.host_id, body, read_at: i === lines.length - 1 ? null : at, created_at: at, reply_to_id: null, attachment_url: null });
  });
}
const done = (b, outAt) => Object.assign(b, { status: 'completed', checkin_status: 'checked_out', checked_in_at: iso(Date.parse(b.check_in) / 864e5 - Date.parse(TODAY) / 864e5, 15), checked_out_at: outAt ?? iso(Date.parse(b.check_out) / 864e5 - Date.parse(TODAY) / 864e5, 11), payout_status: 'paid', payout_released_at: iso(Date.parse(b.check_in) / 864e5 - Date.parse(TODAY) / 864e5 + 1, 15), deposit_status: b.deposit_kobo ? 'refunded' : 'none' });
function review(b, r) { rows.shortlet_reviews.push({ booking_id: b.id, property_id: b.property_id, guest_id: b.guest_id, host_id: b.host_id, hidden: false, created_at: new Date(Date.parse(b.check_out) + 2 * 864e5).toISOString(), ...r }); }

// Past stays with reviews (give each live listing a rating).
review(done(booking('p1', 'lekkiStudio', U.amara, -40, -37, 2, 'completed')), { rating: 5, cleanliness: 5, accuracy: 5, communication: 5, location: 5, value: 4, checkin: 5, comment: 'Spotless studio and the lockbox check-in was so easy. Power never went off once. Would stay again!', host_reply: 'Thank you Amara, you were a wonderful guest!' });
review(done(booking('p2', 'lekkiStudio', U.isreal, -25, -23, 1, 'completed')), { rating: 4, cleanliness: 4, accuracy: 5, communication: 5, location: 5, value: 4, checkin: 5, comment: 'Great location close to restaurants. The Wi-Fi was fast enough for video calls.' });
review(done(booking('p3', 'viLuxury', U.tunde, -60, -56, 3, 'completed')), { rating: 5, cleanliness: 5, accuracy: 5, communication: 4, location: 5, value: 4, checkin: 5, comment: 'The view is unreal and the pool was a highlight. Reception made check-in smooth.', host_reply: 'Glad you enjoyed the view, Tunde. Welcome back any time.' });
review(done(booking('p4', 'viLuxury', U.amara, -30, -27, 2, 'completed')), { rating: 4, cleanliness: 5, accuracy: 4, communication: 4, location: 5, value: 3, checkin: 4, comment: 'Beautiful apartment. A little pricey but worth it for a special weekend.' });
review(done(booking('p5', 'ikoyiPenthouse', U.isreal, -45, -41, 5, 'completed')), { rating: 5, cleanliness: 5, accuracy: 5, communication: 5, location: 5, value: 5, checkin: 5, comment: 'We celebrated a birthday here. The rooftop terrace is amazing and Mr. Sunday was very helpful.' });
review(done(booking('p6', 'yabaLoft', U.tunde, -20, -17, 1, 'completed')), { rating: 4, cleanliness: 4, accuracy: 4, communication: 5, location: 5, value: 5, checkin: 4, comment: 'Excellent value and a proper desk to work from. Short walk to the hubs.' });
review(done(booking('p7', 'ikejaServiced', U.amara, -70, -60, 2, 'completed')), { rating: 5, cleanliness: 5, accuracy: 5, communication: 5, location: 4, value: 5, checkin: 5, comment: 'Ten nights for a work project. The weekly discount and daily housekeeping made it feel like home.' });
review(done(booking('p8', 'abujaWuse', U.tunde, -35, -32, 1, 'completed')), { rating: 4, cleanliness: 5, accuracy: 4, communication: 4, location: 5, value: 4, checkin: 4, comment: 'Quiet, clean and close to everything in Wuse 2. Smart-lock code arrived on time.' });

// Completed stay without a review yet (guest sees "Review your stay").
const toReview = done(booking('p9', 'ikejaServiced', U.tunde, -8, -5, 2, 'completed'));
chat(toReview, [['guest', 'Hi! We land at 3pm. Is early check-in possible?', 1], ['host', 'Hi Tunde, check-in is from 1pm so you are fine. Mrs. Bisi will be there.', 2], ['guest', 'Thanks for a lovely stay!', 72]]);

// Just checked out: deposit still held (host sees "Claim deposit"; no money moves for sample bookings).
const justOut = booking('p10', 'viLuxury', U.isreal, -4, -1, 2, 'completed', { checkin_status: 'checked_out', checked_in_at: iso(-4, 15), checked_out_at: iso(-1, 11), payout_status: 'paid', payout_released_at: iso(-3, 15) });
chat(justOut, [['guest', 'Checked out and left the keys at reception. Thank you!', 70]]);

// In the middle of a stay right now (guest can check out or report a problem).
const inStay = booking('n1', 'lekkiStudio', U.tunde, -1, 2, 2, 'confirmed', { checkin_status: 'checked_in', checked_in_at: iso(-1, 15), guest_note: 'In Lagos for a conference.' });
chat(inStay, [['guest', 'Arrived and settled in. The lockbox worked perfectly.', 26], ['host', 'Wonderful! Shout if you need anything at all.', 27]]);

// Upcoming confirmed stays (guest sees check-in details from 24h before).
const soon = booking('u1', 'ikoyiPenthouse', U.tunde, 1, 4, 4, 'confirmed', { guest_note: 'Family visit for my parents’ anniversary.' });
chat(soon, [['guest', 'Looking forward to it! Can we have a cot for a baby?', 1], ['host', 'Of course, Mr. Sunday will set one up in the second bedroom.', 3], ['guest', 'Perfect, thank you.', 4]]);
const later = booking('u2', 'yabaLoft', U.amara, 12, 15, 1, 'confirmed');
chat(later, [['host', 'Thanks for booking! Message me your arrival time closer to the day.', 1]]);
const xmas = booking('u3', 'ikoyiPenthouse', U.amara, 23, 26, 6, 'confirmed', { guest_note: 'Christmas with family.' });
chat(xmas, [['guest', 'Can we arrive at 12pm on Christmas Eve?', 2]]);
booking('u4', 'ikejaServiced', U.isreal, 5, 12, 2, 'confirmed'); // 7 nights: weekly discount applied

// Request waiting for the host (Adebayo / landlord@ sees Accept / Decline).
booking('r1', 'viLuxury', U.tunde, 8, 11, 3, 'pending_host', { request_expires_at: new Date(Date.now() + 20 * 3600e3).toISOString(), guest_note: 'Three of us coming for a friend’s wedding in VI. We are quiet and tidy!' });
booking('r2', 'abujaWuse', U.amara, 14, 17, 2, 'pending_host', { request_expires_at: new Date(Date.now() + 10 * 3600e3).toISOString(), guest_note: 'Business trip to Abuja for a client meeting.' });

// Accepted, waiting for the guest to pay (guest sees "Pay now").
booking('a1', 'viLuxury', U.amara, 15, 17, 2, 'awaiting_payment', { hold_expires_at: new Date(Date.now() + 11 * 3600e3).toISOString(), guest_note: 'Anniversary weekend.' });

// Cancelled, declined, expired history.
booking('c1', 'lekkiStudio', U.isreal, 6, 8, 1, 'cancelled', { payment_status: 'refunded', refund_status: 'processed', payout_status: 'none', deposit_status: 'refunded', cancelled_by: 'guest', cancel_reason: 'Change of travel plans', cancelled_at: iso(-3, 12), confirmed_at: iso(-12) });
Object.assign(rows.shortlet_bookings.at(-1), { refund_kobo: rows.shortlet_bookings.at(-1).total_kobo });
booking('d1', 'abujaWuse', U.isreal, -12, -10, 2, 'declined', { cancelled_by: 'host', cancel_reason: 'The apartment is under maintenance on those dates.', cancelled_at: iso(-20), payout_status: 'none' });
booking('e1', 'ikoyiPenthouse', U.tunde, -15, -13, 2, 'expired', { hold_expires_at: iso(-25), payout_status: 'none' });

// ───────── write / clean ─────────
const ORDER = ['properties', 'property_media', 'shortlet_settings', 'shortlet_calendar', 'shortlet_bookings', 'shortlet_reviews', 'conversations', 'messages'];
const KEY = { shortlet_settings: 'property_id', shortlet_calendar: 'property_id,day', shortlet_reviews: 'booking_id' };
async function must(p, what) { const { error } = await p; if (error) throw new Error(`${what}: ${error.message}`); }

if (CLEAN) {
  const propIds = Object.values(L).map((l) => l.id);
  await must(db.from('messages').delete().in('id', rows.messages.map((m) => m.id)), 'messages');
  await must(db.from('conversations').delete().in('id', rows.conversations.map((c) => c.id)), 'conversations');
  await must(db.from('shortlet_reviews').delete().in('property_id', propIds), 'shortlet_reviews');
  await must(db.from('shortlet_bookings').delete().in('property_id', propIds), 'shortlet_bookings');
  await must(db.from('shortlet_calendar').delete().in('property_id', propIds), 'shortlet_calendar');
  await must(db.from('shortlet_settings').delete().in('property_id', propIds), 'shortlet_settings');
  await must(db.from('property_media').delete().in('property_id', propIds), 'property_media');
  await must(db.from('properties').delete().in('id', propIds), 'properties');
  console.log('Shortlet sample data removed.');
} else {
  // Bookings first come out (their dates may have moved since the last run, which the no-overlap rule would refuse).
  await must(db.from('shortlet_reviews').delete().in('property_id', Object.values(L).map((l) => l.id)), 'reset reviews');
  await must(db.from('shortlet_bookings').update({ conversation_id: null }).in('id', rows.shortlet_bookings.map((b) => b.id)), 'reset links');
  await must(db.from('shortlet_bookings').delete().in('id', rows.shortlet_bookings.map((b) => b.id)), 'reset bookings');
  for (const t of ORDER) {
    const list = t === 'shortlet_bookings' ? rows[t].map((b) => ({ ...b, conversation_id: null })) : rows[t];
    if (!list.length) continue;
    await must(db.from(t).upsert(list, { onConflict: KEY[t] ?? 'id' }), t);
    console.log(`seeded   ${t.padEnd(20)} ${list.length}`);
  }
  // Link each booking to its chat now that both exist.
  for (const b of rows.shortlet_bookings.filter((x) => x.conversation_id)) await must(db.from('shortlet_bookings').update({ conversation_id: b.conversation_id }).eq('id', b.id), 'link chat');
  console.log('\nDone. Remove it all later with: node scripts/seed-shortlets.mjs --clean');
}
