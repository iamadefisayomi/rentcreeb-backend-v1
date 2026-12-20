import { Router } from 'express';
import { z } from 'zod';
import { recordShortletTerms } from '../services/agreementDocs';
import { arrayValues, db, dbError, unwrap } from '../lib/supabase';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { kobo, paginate, uuid } from '../lib/common';
import { authenticate, optionalAuth, requireRole, requireVerified } from '../middleware/auth';
import { moneyLimit } from '../middleware/moneyLimit';
import { createPayment } from '../services/payments';
import { notify } from '../services/notify';
import { hostCommission } from '../services/plans';
import { describeFee, publicRates } from '../services/fees';
import { liveFor, sponsoredIds } from '../services/promotions';
import { teamAccess } from '../services/teams';
import {
  POLICIES, PRIVATE_FIELDS, cancelBooking, cancelPreview, expireStale, getSettings, lagosAt, lagosToday, nightsBetween,
  publicSettings, quote, reserve, unavailableNights, type Settings,
} from '../services/shortlets';

/**
 * Shortlet (Phase 1): search, listing, availability, quote, booking, payment, cancellation, check-in/out, reviews;
 * host settings, calendar, requests and payouts. Booking engine: services/shortlets.ts. Schema: migration 045.
 */
const r = Router();
const HOSTS = ['agent', 'landlord', 'estate_manager'] as const;
const day = z.string().date();
const LISTING_COLS = 'id, slug, title, description, area, city, state, address, lat, lng, property_type, bedrooms, bathrooms, is_verified, status, owner_id, listed_in, video_urls, property_media(url, media_type, position)';
const naira = (k: number) => `₦${Math.round(k / 100).toLocaleString('en-NG')}`;

/** Hosts who can be paid (payout account on file): only their listings are bookable. */
async function payableHosts(ids: string[]) {
  if (!ids.length) return new Set<string>();
  const { data } = await db.from('bank_accounts').select('user_id').in('user_id', ids);
  return new Set((data ?? []).map((x: any) => x.user_id));
}
async function ratings(propertyIds: string[]) {
  const m = new Map<string, { average: number; count: number }>();
  if (!propertyIds.length) return m;
  const { data } = await db.from('shortlet_reviews').select('property_id, rating').in('property_id', propertyIds).eq('hidden', false);
  const acc = new Map<string, number[]>();
  for (const x of (data ?? []) as any[]) acc.set(x.property_id, [...(acc.get(x.property_id) ?? []), x.rating]);
  for (const [k, v] of acc) m.set(k, { average: +(v.reduce((a, b) => a + b, 0) / v.length).toFixed(1), count: v.length });
  return m;
}
const card = (p: any, s: any, rt?: { average: number; count: number }) => ({
  id: p.id, slug: p.slug, title: p.title, area: p.area, city: p.city, state: p.state, lat: p.lat, lng: p.lng, propertyType: p.property_type,
  bedrooms: p.bedrooms, bathrooms: p.bathrooms, isVerified: !!p.is_verified,
  cover: [...(p.property_media ?? [])].sort((a: any, b: any) => a.position - b.position).find((m: any) => m.media_type !== 'video')?.url ?? null,
  nightlyKobo: Number(s.nightly_kobo), maxGuests: s.max_guests, beds: s.beds, minNights: s.min_nights, instant: s.booking_mode === 'instant',
  amenities: s.amenities ?? [], rating: rt ?? null,
});

// ───────────────────────── Public: search & listing ─────────────────────────
r.get('/', async (req, res) => {
  const q = z.object({
    q: z.string().trim().max(80).optional(), state: z.string().max(60).optional(),
    checkIn: day.optional(), checkOut: day.optional(), guests: z.coerce.number().int().min(1).max(50).optional(),
    minPrice: z.coerce.number().int().min(0).optional(), maxPrice: z.coerce.number().int().min(0).optional(),
    beds: z.coerce.number().int().min(0).optional(), instant: z.enum(['true', 'false']).optional(),
    amenities: z.string().max(300).optional(), sort: z.enum(['newest', 'price_asc', 'price_desc', 'rating']).default('newest'),
    page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(50).default(20),
  }).parse(req.query);
  let query = db.from('properties').select(`${LISTING_COLS}, shortlet_settings!inner(*)`).eq('status', 'approved').eq('listing_visibility', 'public').eq('listed_in', 'short-let').limit(300);
  const term = q.q?.replace(/[,()*:%."\\]/g, ' ').trim().slice(0, 80);
  if (term) query = query.or(`title.ilike.%${term}%,area.ilike.%${term}%,city.ilike.%${term}%,address.ilike.%${term}%,landmark.ilike.%${term}%`);
  if (q.state) query = query.ilike('state', q.state.replace(/[%_]/g, ''));
  if (q.guests) query = query.gte('shortlet_settings.max_guests', q.guests);
  if (q.minPrice) query = query.gte('shortlet_settings.nightly_kobo', q.minPrice);
  if (q.maxPrice) query = query.lte('shortlet_settings.nightly_kobo', q.maxPrice);
  if (q.beds) query = query.gte('bedrooms', q.beds);
  if (q.instant === 'true') query = query.eq('shortlet_settings.booking_mode', 'instant');
  const amen = q.amenities ? arrayValues(q.amenities.split(',')).slice(0, 10) : [];
  if (amen.length) query = query.contains('shortlet_settings.amenities', amen);
  const { data, error } = await query;
  if (error) throw dbError(error);
  let rows = (data ?? []) as any[];
  const payable = await payableHosts([...new Set(rows.map((p) => p.owner_id))]);
  rows = rows.filter((p) => payable.has(p.owner_id));
  // Dates given: only places free for every night of the stay.
  if (q.checkIn && q.checkOut && q.checkOut > q.checkIn && rows.length) {
    const ids = rows.map((p) => p.id);
    const [{ data: books }, { data: blocks }] = await Promise.all([
      db.from('shortlet_bookings').select('property_id').in('property_id', ids).in('status', ['pending_host', 'awaiting_payment', 'confirmed', 'completed']).lt('check_in', q.checkOut).gt('check_out', q.checkIn),
      db.from('shortlet_calendar').select('property_id').in('property_id', ids).eq('available', false).gte('day', q.checkIn).lt('day', q.checkOut),
    ]);
    const taken = new Set([...(books ?? []), ...(blocks ?? [])].map((x: any) => x.property_id));
    const nights = nightsBetween(q.checkIn, q.checkOut);
    rows = rows.filter((p) => !taken.has(p.id) && nights >= p.shortlet_settings.min_nights && nights <= p.shortlet_settings.max_nights);
  }
  const rt = await ratings(rows.map((p) => p.id));
  let cards = rows.map((p) => card(p, p.shortlet_settings, rt.get(p.id)));
  if (q.sort === 'price_asc') cards.sort((a, b) => a.nightlyKobo - b.nightlyKobo);
  else if (q.sort === 'price_desc') cards.sort((a, b) => b.nightlyKobo - a.nightlyKobo);
  else if (q.sort === 'rating') cards.sort((a, b) => (b.rating?.average ?? 0) - (a.rating?.average ?? 0));
  // Sponsored slots (migration 047): promoted stays that passed every filter and date check go first on page 1.
  const live = await liveFor('listing', cards.map((c) => c.id));
  let sponsored = new Set<string>();
  if (q.page === 1 && q.sort === 'newest' && live.size) {
    const order = await sponsoredIds('listing', { area: q.q ?? null });
    const pick = cards.filter((c) => order.includes(c.id)).sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)).slice(0, 3);
    sponsored = new Set(pick.map((c) => c.id));
    cards = [...pick, ...cards.filter((c) => !sponsored.has(c.id))];
  }
  cards = cards.map((c) => ({ ...c, sponsored: sponsored.has(c.id), promotion: live.get(c.id)?.kind ?? null }));
  const total = cards.length;
  cards = cards.slice((q.page - 1) * q.limit, q.page * q.limit);
  res.json({ shortlets: cards, total, page: q.page, hasMore: q.page * q.limit < total });
});

/** Shortlet booking terms in plain words (cancellation policies) for listing pages. */
r.get('/policies', (_req, res) => res.json({ policies: POLICIES }));

// ───────────────────────── Guest: bookings (before /:id) ─────────────────────────
r.get('/bookings', authenticate, async (req, res) => {
  await expireStale();
  const { data, error } = await db.from('shortlet_bookings').select('*, properties(id, slug, title, area, city, property_media(url, media_type, position))').eq('guest_id', req.user.id).order('check_in', { ascending: false }).limit(100);
  if (error) throw dbError(error);
  res.json({ bookings: (data ?? []).map(slimBooking) });
});

r.post('/bookings', authenticate, requireVerified, moneyLimit, async (req, res) => {
  const b = z.object({ propertyId: uuid, checkIn: day, checkOut: day, guests: z.number().int().min(1).max(50), note: z.string().trim().max(500).optional(), callbackUrl: z.string().url().optional() }).parse(req.body);
  const { p, s } = await bookable(b.propertyId);
  if (p.owner_id === req.user.id) throw badRequest('You cannot book your own place', 'OWN_LISTING');
  const booking = await reserve({ property: p, settings: s, guestId: req.user.id, checkIn: b.checkIn, checkOut: b.checkOut, guests: b.guests, note: b.note });
  // The host's house rules and booking terms, accepted by booking (shown to the guest before they book).
  void recordShortletTerms(booking.id, req.user.id, { ip: req.ip, userAgent: String(req.headers['user-agent'] ?? '').slice(0, 200) });
  if (booking.status === 'awaiting_payment') {
    const payment = await createPayment(req.user, 'shortlet', Number(booking.total_kobo), { shortlet_booking_id: booking.id }, { callbackUrl: b.callbackUrl });
    return res.status(201).json({ booking: slimBooking(booking), payment });
  }
  void notify(p.owner_id, 'shortlet_request', 'New booking request', `${p.title}: ${b.guests} guest${b.guests > 1 ? 's' : ''}, ${b.checkIn} → ${b.checkOut} (${booking.code}). Accept or decline within ${s.request_expiry_hours} hours.`, { shortletBookingId: booking.id });
  res.status(201).json({ booking: slimBooking(booking), payment: null });
});

r.get('/bookings/:id', authenticate, async (req, res) => {
  const bk = await involved(String(req.params.id), req.user.id);
  const { data: p } = await db.from('properties').select(LISTING_COLS).eq('id', bk.property_id).maybeSingle();
  const s = await getSettings(bk.property_id);
  const isHost = bk.host_id === req.user.id;
  // Check-in details: the host always; the guest only for a confirmed stay, from 24h before check-in.
  const unlocked = isHost || ((bk.status === 'confirmed' || bk.status === 'completed') && Date.now() >= lagosAt(bk.check_in, bk.policy?.checkInTime ?? '14:00').getTime() - 24 * 3600_000);
  const { data: people } = await db.from('profiles').select('id, first_name, last_name, avatar_url, phone').in('id', [bk.guest_id, bk.host_id].filter(Boolean));
  const person = (id: string | null, withPhone: boolean) => { const x = (people ?? []).find((y: any) => y.id === id); return x ? { id: x.id, name: [x.first_name, x.last_name].filter(Boolean).join(' '), avatarUrl: x.avatar_url, phone: withPhone ? x.phone : null } : null; };
  const { data: review } = await db.from('shortlet_reviews').select('*').eq('booking_id', bk.id).maybeSingle();
  res.json({
    booking: slimBooking({ ...bk, properties: p }), role: isHost ? 'host' : 'guest',
    property: p ? { id: p.id, slug: p.slug, title: p.title, area: p.area, city: p.city, state: p.state, address: unlocked ? p.address : null, lat: unlocked ? p.lat : null, lng: unlocked ? p.lng : null } : null,
    checkIn: unlocked && s ? { method: s.checkin_method, instructions: s.checkin_instructions, wifi: s.wifi_details, caretakerPhone: s.caretaker_phone, houseRules: s.house_rules, time: s.check_in_time, checkOutTime: s.check_out_time } : null,
    checkInUnlocksAt: new Date(lagosAt(bk.check_in, bk.policy?.checkInTime ?? '14:00').getTime() - 24 * 3600_000).toISOString(),
    guest: person(bk.guest_id, isHost && bk.status === 'confirmed'), host: person(bk.host_id, unlocked && !isHost),
    cancelPreview: ['pending_host', 'awaiting_payment', 'confirmed'].includes(bk.status) ? cancelPreview(bk, isHost ? 'host' : 'guest') : null,
    review: review ?? null,
  });
});

/** Pay for a booking the host accepted (request-to-book), or retry a payment whose checkout was abandoned. */
r.post('/bookings/:id/pay', authenticate, requireVerified, moneyLimit, async (req, res) => {
  const { callbackUrl } = z.object({ callbackUrl: z.string().url().optional() }).parse(req.body ?? {});
  const bk = await involved(String(req.params.id), req.user.id);
  if (bk.guest_id !== req.user.id) throw forbidden();
  await expireStale(bk.property_id);
  const { data: fresh } = await db.from('shortlet_bookings').select('*').eq('id', bk.id).single();
  if (fresh.status !== 'awaiting_payment') throw badRequest(fresh.status === 'expired' ? 'The time to pay ran out and the dates were released. Please book again.' : 'This booking is not waiting for payment', 'BAD_STATE');
  const payment = await createPayment(req.user, 'shortlet', Number(fresh.total_kobo), { shortlet_booking_id: fresh.id }, { callbackUrl });
  await db.from('shortlet_bookings').update({ payment_status: 'pending' }).eq('id', fresh.id);
  res.status(201).json({ payment });
});

r.post('/bookings/:id/cancel', authenticate, async (req, res) => {
  const { reason } = z.object({ reason: z.string().trim().max(300).optional() }).parse(req.body ?? {});
  const bk = await involved(String(req.params.id), req.user.id);
  const by = bk.host_id === req.user.id ? 'host' : 'guest';
  res.json(await cancelBooking(bk, by, reason));
});

/** Guest confirms arrival (the stay also starts automatically at check-in time). */
r.post('/bookings/:id/check-in', authenticate, async (req, res) => {
  const bk = await involved(String(req.params.id), req.user.id);
  if (bk.status !== 'confirmed') throw badRequest('Only confirmed bookings can check in', 'BAD_STATE');
  if (Date.now() < lagosAt(bk.check_in, '00:00').getTime()) throw badRequest('Check-in opens on your arrival day', 'TOO_EARLY');
  await db.from('shortlet_bookings').update({ checkin_status: 'checked_in', checked_in_at: new Date().toISOString() }).eq('id', bk.id).eq('checkin_status', 'not_checked_in');
  if (bk.host_id && req.user.id === bk.guest_id) void notify(bk.host_id, 'shortlet_reminder', 'Guest checked in', `Booking ${bk.code}: your guest has arrived.`, { shortletBookingId: bk.id });
  res.json({ checkinStatus: 'checked_in' });
});
r.post('/bookings/:id/check-out', authenticate, async (req, res) => {
  const bk = await involved(String(req.params.id), req.user.id);
  if (bk.status !== 'confirmed' || bk.checkin_status !== 'checked_in') throw badRequest('This stay is not in progress', 'BAD_STATE');
  await db.from('shortlet_bookings').update({ status: 'completed', checkin_status: 'checked_out', checked_out_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('id', bk.id).eq('status', 'confirmed');
  if (bk.host_id && req.user.id === bk.guest_id) void notify(bk.host_id, 'shortlet_reminder', 'Guest checked out', `Booking ${bk.code}: your guest has checked out. Time to prepare for the next stay.`, { shortletBookingId: bk.id });
  res.json({ status: 'completed' });
});

/** A problem during the stay: support ticket, and the host payout waits until it is resolved. */
r.post('/bookings/:id/report', authenticate, async (req, res) => {
  const b = z.object({ issue: z.enum(['no_access', 'not_as_listed', 'cleanliness', 'no_power_water', 'internet', 'host_unresponsive', 'safety', 'damage', 'noise', 'other']), message: z.string().trim().min(5).max(2000) }).parse(req.body);
  const bk = await involved(String(req.params.id), req.user.id);
  const ticket = unwrap(await db.from('support_tickets').insert({
    user_id: req.user.id, kind: 'support', category: `Shortlet: ${b.issue.replace(/_/g, ' ')}`, subject: `Booking ${bk.code}: ${b.issue.replace(/_/g, ' ')}`,
    message: b.message, severity: b.issue === 'safety' || b.issue === 'no_access' ? 'high' : 'medium', meta: { shortletBookingId: bk.id, reportedBy: bk.host_id === req.user.id ? 'host' : 'guest' },
  }).select('id').single());
  if (bk.payout_status === 'awaiting_settlement') await db.from('shortlet_bookings').update({ payout_status: 'on_hold' }).eq('id', bk.id);
  const other = req.user.id === bk.guest_id ? bk.host_id : bk.guest_id;
  if (other) void notify(other, 'shortlet_reminder', 'Problem reported', `A problem was reported on booking ${bk.code}. RentCreeb Support will be in touch.`, { shortletBookingId: bk.id });
  res.status(201).json({ ticketId: ticket.id, message: b.issue === 'safety' ? 'If anyone is in danger, call 112 now. RentCreeb Support has your report.' : 'Thanks. RentCreeb Support has your report and will contact you.' });
});

r.post('/bookings/:id/review', authenticate, async (req, res) => {
  const stars = z.number().int().min(1).max(5);
  const b = z.object({ rating: stars, cleanliness: stars.optional(), accuracy: stars.optional(), communication: stars.optional(), location: stars.optional(), value: stars.optional(), checkin: stars.optional(), comment: z.string().trim().max(2000).optional() }).parse(req.body);
  const bk = await involved(String(req.params.id), req.user.id);
  if (bk.guest_id !== req.user.id) throw forbidden('Only the guest can review the stay');
  if (bk.status !== 'completed') throw badRequest('You can review once your stay is complete', 'NOT_COMPLETED');
  const { error } = await db.from('shortlet_reviews').insert({ booking_id: bk.id, property_id: bk.property_id, guest_id: bk.guest_id, host_id: bk.host_id, ...b });
  if (error?.code === '23505') throw badRequest('You have already reviewed this stay', 'ALREADY_REVIEWED');
  if (error) throw dbError(error);
  if (bk.host_id) void notify(bk.host_id, 'new_review', 'New stay review', `${'★'.repeat(b.rating)} for booking ${bk.code}.`, { shortletBookingId: bk.id });
  res.status(201).json({ ok: true });
});

// ───────────────────────── Host ─────────────────────────
const host = Router();
host.use(authenticate, requireRole(...HOSTS));

/** The host's shortlet listings (settings included, private fields too). */
host.get('/listings', async (req, res) => {
  const { data, error } = await db.from('properties').select(`${LISTING_COLS}, shortlet_settings(*)`).eq('owner_id', req.user.id).eq('listed_in', 'short-let').neq('status', 'archived').order('created_at', { ascending: false });
  if (error) throw dbError(error);
  const { data: bank } = await db.from('bank_accounts').select('user_id').eq('user_id', req.user.id).maybeSingle();
  res.json({ listings: data ?? [], payoutAccount: !!bank });
});

const settingsBody = z.object({
  nightlyKobo: kobo, weekendKobo: kobo.nullable().optional(), weeklyDiscountPct: z.number().int().min(0).max(80).default(0), monthlyDiscountPct: z.number().int().min(0).max(80).default(0),
  cleaningFeeKobo: z.number().int().min(0).default(0), depositKobo: z.number().int().min(0).default(0), extraGuestFeeKobo: z.number().int().min(0).default(0),
  guestsIncluded: z.number().int().min(1).max(50).default(2), maxGuests: z.number().int().min(1).max(50), beds: z.number().int().min(0).max(50).default(1),
  minNights: z.number().int().min(1).max(365).default(1), maxNights: z.number().int().min(1).max(365).default(90),
  checkInTime: z.string().regex(/^[0-2]\d:[0-5]\d$/).default('14:00'), checkOutTime: z.string().regex(/^[0-2]\d:[0-5]\d$/).default('12:00'),
  checkinMethod: z.enum(['meet_greet', 'key_handover', 'lockbox', 'smart_lock', 'reception', 'caretaker']).default('meet_greet'),
  checkinInstructions: z.string().trim().max(2000).nullable().optional(), wifiDetails: z.string().trim().max(300).nullable().optional(), caretakerPhone: z.string().trim().max(30).nullable().optional(),
  houseRules: z.string().trim().max(3000).nullable().optional(), amenities: z.array(z.string().trim().max(40)).max(60).default([]),
  cancellationPolicy: z.enum(['flexible', 'moderate', 'strict', 'non_refundable']).default('moderate'), bookingMode: z.enum(['instant', 'request']).default('request'),
  requestExpiryHours: z.number().int().min(1).max(72).default(24), advanceDays: z.number().int().min(1).max(730).default(365),
}).refine((b) => b.maxGuests >= b.guestsIncluded, { message: 'Max guests must be at least the guests included', path: ['maxGuests'] })
  .refine((b) => b.maxNights >= b.minNights, { message: 'Maximum stay must be at least the minimum stay', path: ['maxNights'] });

/** Create or update a listing's shortlet settings; the listing becomes a shortlet priced per night. */
host.put('/listings/:propertyId/settings', async (req, res) => {
  const p = await ownListing(String(req.params.propertyId), req.user.id);
  const b = settingsBody.parse(req.body);
  const row = {
    property_id: p.id, nightly_kobo: b.nightlyKobo, weekend_kobo: b.weekendKobo ?? null, weekly_discount_pct: b.weeklyDiscountPct, monthly_discount_pct: b.monthlyDiscountPct,
    cleaning_fee_kobo: b.cleaningFeeKobo, deposit_kobo: b.depositKobo, extra_guest_fee_kobo: b.extraGuestFeeKobo, guests_included: b.guestsIncluded, max_guests: b.maxGuests, beds: b.beds,
    min_nights: b.minNights, max_nights: b.maxNights, check_in_time: b.checkInTime, check_out_time: b.checkOutTime, checkin_method: b.checkinMethod,
    checkin_instructions: b.checkinInstructions ?? null, wifi_details: b.wifiDetails ?? null, caretaker_phone: b.caretakerPhone ?? null, house_rules: b.houseRules ?? null,
    amenities: b.amenities, cancellation_policy: b.cancellationPolicy, booking_mode: b.bookingMode, request_expiry_hours: b.requestExpiryHours, advance_days: b.advanceDays,
    updated_at: new Date().toISOString(),
  };
  const saved = unwrap(await db.from('shortlet_settings').upsert(row).select().single());
  await db.from('properties').update({ listed_in: 'short-let', price_kobo: b.nightlyKobo, price_period: 'night', updated_at: new Date().toISOString() }).eq('id', p.id);
  res.json({ settings: saved });
});

/** Calendar for a date range: booked, blocked and price per night. */
host.get('/listings/:propertyId/calendar', async (req, res) => {
  const p = await ownListing(String(req.params.propertyId), req.user.id);
  const q = z.object({ from: day.default(lagosToday()), to: day.optional() }).parse(req.query);
  const to = q.to ?? new Date(Date.parse(`${q.from}T00:00:00Z`) + 120 * 86_400_000).toISOString().slice(0, 10);
  res.json(await calendar(p.id, q.from, to, true));
});

/** Open / block nights and set special prices. Nights with a live booking can't be blocked. */
host.put('/listings/:propertyId/calendar', async (req, res) => {
  const p = await ownListing(String(req.params.propertyId), req.user.id);
  const b = z.object({ days: z.array(z.object({ date: day, available: z.boolean(), priceKobo: kobo.nullable().optional(), note: z.string().trim().max(120).optional() })).min(1).max(366) }).parse(req.body);
  const dates = b.days.map((d) => d.date).sort();
  const booked = await unavailableNights(p.id, dates[0], new Date(Date.parse(`${dates.at(-1)}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10));
  const { data: blocks } = await db.from('shortlet_calendar').select('day').eq('property_id', p.id).eq('available', false).in('day', dates);
  const hostBlocked = new Set((blocks ?? []).map((x: any) => x.day));
  const clash = b.days.filter((d) => !d.available && booked.has(d.date) && !hostBlocked.has(d.date)).map((d) => d.date);
  if (clash.length) throw badRequest(`These nights already have a booking: ${clash.slice(0, 5).join(', ')}${clash.length > 5 ? '…' : ''}`, 'NIGHTS_BOOKED');
  const { error } = await db.from('shortlet_calendar').upsert(b.days.map((d) => ({ property_id: p.id, day: d.date, available: d.available, price_kobo: d.priceKobo ?? null, note: d.note ?? null })));
  if (error) throw dbError(error);
  res.json({ ok: true });
});

/** Bookings on the host's listings. */
host.get('/bookings', async (req, res) => {
  await expireStale();
  const q = z.object({ status: z.string().max(100).optional() }).parse(req.query);
  let query = db.from('shortlet_bookings').select('*, properties(id, slug, title, area, city, property_media(url, media_type, position)), guest:profiles!shortlet_bookings_guest_id_fkey(first_name, last_name, avatar_url)').eq('host_id', req.user.id).order('check_in', { ascending: true }).limit(200);
  if (q.status) query = query.in('status', q.status.split(','));
  const { data, error } = await query;
  if (error) throw dbError(error);
  res.json({ bookings: (data ?? []).map((b: any) => ({ ...slimBooking(b), guestName: b.guest ? [b.guest.first_name, b.guest.last_name].filter(Boolean).join(' ') : 'Guest', guestAvatar: b.guest?.avatar_url ?? null })) });
});

host.post('/bookings/:id/accept', async (req, res) => {
  const bk = await hostBooking(String(req.params.id), req.user.id);
  await expireStale(bk.property_id);
  const hours = 12;
  const { data } = await db.from('shortlet_bookings').update({ status: 'awaiting_payment', payment_status: 'unpaid', hold_expires_at: new Date(Date.now() + hours * 3600_000).toISOString(), request_expires_at: null, updated_at: new Date().toISOString() })
    .eq('id', bk.id).eq('status', 'pending_host').select().maybeSingle();
  if (!data) throw badRequest('This request has expired or was already answered', 'BAD_STATE');
  if (bk.guest_id) void notify(bk.guest_id, 'shortlet_request', 'Booking request accepted 🎉', `Your request ${bk.code} was accepted. Pay within ${hours} hours to confirm your stay.`, { shortletBookingId: bk.id });
  res.json({ booking: slimBooking(data) });
});

host.post('/bookings/:id/decline', async (req, res) => {
  const { reason } = z.object({ reason: z.string().trim().max(300).optional() }).parse(req.body ?? {});
  const bk = await hostBooking(String(req.params.id), req.user.id);
  const { data } = await db.from('shortlet_bookings').update({ status: 'declined', cancel_reason: reason ?? null, cancelled_by: 'host', cancelled_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', bk.id).eq('status', 'pending_host').select().maybeSingle();
  if (!data) throw badRequest('This request has expired or was already answered', 'BAD_STATE');
  if (bk.guest_id) void notify(bk.guest_id, 'shortlet_cancelled', 'Booking request declined', `The host couldn't accept request ${bk.code}. You haven't been charged.${reason ? ` Reason: ${reason}` : ''}`, { shortletBookingId: bk.id });
  res.json({ booking: slimBooking(data) });
});

/** Damage / loss after check-out: the deposit is kept on hold for RentCreeb to review (never paid out automatically). */
host.post('/bookings/:id/deposit-claim', async (req, res) => {
  const b = z.object({ reason: z.string().trim().min(10).max(2000), amountKobo: kobo }).parse(req.body);
  const bk = await hostBooking(String(req.params.id), req.user.id);
  if (bk.deposit_status !== 'held') throw badRequest('There is no deposit held for this booking', 'NO_DEPOSIT');
  if (b.amountKobo > Number(bk.deposit_kobo)) throw badRequest('The claim is more than the deposit', 'BAD_AMOUNT');
  const { data: claimed } = await db.from('shortlet_bookings').update({ deposit_status: 'claimed' }).eq('id', bk.id).eq('deposit_status', 'held').select('id').maybeSingle();
  if (!claimed) throw badRequest('There is no deposit held for this booking', 'NO_DEPOSIT');
  unwrap(await db.from('support_tickets').insert({ user_id: req.user.id, kind: 'support', category: 'Shortlet: deposit claim', subject: `Deposit claim ${bk.code}: ${naira(b.amountKobo)}`, message: b.reason, severity: 'medium', meta: { shortletBookingId: bk.id, amountKobo: b.amountKobo } }).select('id').single());
  if (bk.guest_id) void notify(bk.guest_id, 'shortlet_reminder', 'Deposit claim opened', `The host has made a claim on your deposit for ${bk.code}. RentCreeb will contact you so you can respond before any decision.`, { shortletBookingId: bk.id });
  res.status(201).json({ ok: true });
});

/** Host dashboard numbers. */
host.get('/summary', async (req, res) => {
  const today = lagosToday();
  const monthStart = `${today.slice(0, 7)}-01`;
  const { data } = await db.from('shortlet_bookings').select('status, check_in, check_out, payout_status, host_payout_kobo, nights, confirmed_at').eq('host_id', req.user.id).limit(2000);
  const b = (data ?? []) as any[];
  const live = b.filter((x) => ['confirmed', 'completed'].includes(x.status));
  const commission = await hostCommission(req.user.id);
  const planPcts = (await publicRates().catch(() => null))?.hostPlanPcts ?? [];
  const lower = commission.mode === 'pct' ? planPcts.filter((x) => x < commission.value) : planPcts;
  const span = lower.length ? `${lower[0]}%${lower.length > 1 ? ` or ${lower[lower.length - 1]}%` : ''}` : '';
  res.json({
    pendingRequests: b.filter((x) => x.status === 'pending_host').length,
    upcomingCheckIns: live.filter((x) => x.status === 'confirmed' && x.check_in >= today).length,
    inStayNow: live.filter((x) => x.check_in <= today && x.check_out > today).length,
    monthRevenueKobo: live.filter((x) => (x.confirmed_at ?? '') >= monthStart).reduce((a, x) => a + Number(x.host_payout_kobo), 0),
    pendingPayoutKobo: live.filter((x) => ['awaiting_settlement', 'on_hold', 'scheduled'].includes(x.payout_status)).reduce((a, x) => a + Number(x.host_payout_kobo), 0),
    paidOutKobo: b.filter((x) => x.payout_status === 'paid').reduce((a, x) => a + Number(x.host_payout_kobo), 0),
    cancellations: b.filter((x) => x.status === 'cancelled').length,
    // Host plan (services/plans): current booking commission, and the lower rates paid host plans offer.
    commissionPct: commission.mode === 'pct' ? commission.value : null, lowerWithPlanPcts: lower,
    commissionLabel: commission.mode === 'pct' ? `${commission.value}%` : describeFee('shortletHost', commission),
    planHint: !span ? null : commission.mode === 'pct' ? `Lower it to ${span} with a host plan` : `Host plans charge ${span} of the stay instead`,
  });
});
r.use('/host', host);

// ───────────────────────── Public listing (after /bookings and /host) ─────────────────────────
r.get('/:id', optionalAuth, async (req, res) => {
  const { p, s } = await bookable(String(req.params.id), true);
  const rt = (await ratings([p.id])).get(p.id) ?? null;
  const [{ data: reviews }, { data: owner }] = await Promise.all([
    db.from('shortlet_reviews').select('rating, cleanliness, accuracy, communication, location, value, checkin, comment, host_reply, created_at, guest:profiles!shortlet_reviews_guest_id_fkey(first_name, avatar_url)').eq('property_id', p.id).eq('hidden', false).order('created_at', { ascending: false }).limit(20),
    db.from('profiles').select('id, first_name, last_name, avatar_url, nin_verified, created_at').eq('id', p.owner_id).maybeSingle(),
  ]);
  const media = [...(p.property_media ?? [])].sort((a: any, b: any) => a.position - b.position);
  res.json({
    shortlet: { ...card(p, s, rt ?? undefined), description: p.description, address: null, media, videoUrls: p.video_urls ?? [] },
    settings: publicSettings(s), policy: POLICIES[s.cancellation_policy],
    host: owner ? { id: owner.id, name: [owner.first_name, owner.last_name].filter(Boolean).join(' '), avatarUrl: owner.avatar_url, verified: !!owner.nin_verified, since: owner.created_at } : null,
    reviews: reviews ?? [], bookable: p.bookable,
  });
});

/** Availability for a date range (public): booked / blocked nights and price per night. */
r.get('/:id/availability', async (req, res) => {
  const { p } = await bookable(String(req.params.id), true);
  const q = z.object({ from: day.default(lagosToday()), to: day.optional() }).parse(req.query);
  const to = q.to ?? new Date(Date.parse(`${q.from}T00:00:00Z`) + 120 * 86_400_000).toISOString().slice(0, 10);
  res.json(await calendar(p.id, q.from, to, false));
});

/** Full price breakdown (shown before paying: no hidden fees), with availability. */
r.post('/quote', async (req, res) => {
  const b = z.object({ propertyId: uuid, checkIn: day, checkOut: day, guests: z.number().int().min(1).max(50) }).parse(req.body);
  const { p, s } = await bookable(b.propertyId, true);
  await expireStale(p.id);
  const q = await quote(s, b.checkIn, b.checkOut, b.guests);
  const taken = await unavailableNights(p.id, b.checkIn, b.checkOut);
  // The guest sees what they pay; commission / payout are host-side numbers.
  const { commissionKobo: _c, hostPayoutKobo: _h, commissionPct: _r, ...guestView } = q;
  res.json({ quote: guestView, available: taken.size === 0, unavailableNights: [...taken].sort(), bookingMode: s.booking_mode });
});

// ───────────────────────── Helpers ─────────────────────────
async function bookable(idOrSlug: string, allowUnbookable = false): Promise<{ p: any; s: Settings }> {
  const isId = /^[0-9a-f-]{36}$/i.test(idOrSlug);
  const { data: p } = await db.from('properties').select(LISTING_COLS).eq(isId ? 'id' : 'slug', idOrSlug).maybeSingle();
  if (!p || p.listed_in !== 'short-let' || p.status !== 'approved') throw notFound('Shortlet not found');
  const s = await getSettings(p.id);
  if (!s) throw notFound('Shortlet not found');
  const payable = (await payableHosts([p.owner_id])).has(p.owner_id);
  if (!payable && !allowUnbookable) throw badRequest('This place is not taking bookings yet', 'HOST_NOT_READY');
  return { p: { ...p, bookable: payable }, s };
}
async function ownListing(id: string, userId: string) {
  const { data: p } = await db.from('properties').select('id, owner_id, status').eq('id', id).maybeSingle();
  if (!p || (p.owner_id !== userId && !(await teamAccess(userId, p.owner_id, 'listings')))) throw notFound('Listing not found');
  return p;
}
async function involved(id: string, userId: string) {
  const { data } = await db.from('shortlet_bookings').select('*').eq('id', id).maybeSingle();
  if (!data || (data.guest_id !== userId && data.host_id !== userId)) throw notFound('Booking not found');
  return data;
}
async function hostBooking(id: string, userId: string) {
  const { data: bk } = await db.from('shortlet_bookings').select('*').eq('id', id).maybeSingle();
  if (!bk || (bk.host_id !== userId && !(bk.host_id && await teamAccess(userId, bk.host_id, 'bookings')))) throw notFound('Booking not found');
  return bk;
}
async function calendar(propertyId: string, from: string, to: string, forHost: boolean) {
  const s = await getSettings(propertyId);
  const [{ data: overrides }, { data: books }] = await Promise.all([
    db.from('shortlet_calendar').select('day, available, price_kobo, note').eq('property_id', propertyId).gte('day', from).lt('day', to),
    db.from('shortlet_bookings').select('id, code, check_in, check_out, status, guests').eq('property_id', propertyId).in('status', ['pending_host', 'awaiting_payment', 'confirmed', 'completed']).lt('check_in', to).gt('check_out', from),
  ]);
  const o = new Map((overrides ?? []).map((x: any) => [x.day, x]));
  const days: any[] = [];
  for (let d = from; d < to; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)) {
    const ov: any = o.get(d);
    const bk: any = (books ?? []).find((b: any) => b.check_in <= d && b.check_out > d);
    const dow = new Date(`${d}T12:00:00Z`).getUTCDay();
    const price = ov?.price_kobo ? Number(ov.price_kobo) : (dow === 5 || dow === 6) && s?.weekend_kobo ? Number(s.weekend_kobo) : Number(s?.nightly_kobo ?? 0);
    days.push({ date: d, priceKobo: price, status: bk ? 'booked' : ov && !ov.available ? 'blocked' : 'available', ...(forHost ? { note: ov?.note ?? null, booking: bk ? { id: bk.id, code: bk.code, status: bk.status } : null } : {}) });
  }
  return { days, minNights: s?.min_nights ?? 1, maxNights: s?.max_nights ?? 90 };
}
/** What clients need about a booking (no internal ids beyond the booking's own). */
function slimBooking(b: any) {
  const media = [...(b.properties?.property_media ?? [])].sort((x: any, y: any) => x.position - y.position);
  return {
    id: b.id, code: b.code, propertyId: b.property_id, title: b.properties?.title ?? null, slug: b.properties?.slug ?? null, area: [b.properties?.area, b.properties?.city].filter(Boolean).join(', '),
    cover: media.find((m: any) => m.media_type !== 'video')?.url ?? null,
    checkIn: b.check_in, checkOut: b.check_out, nights: b.nights, guests: b.guests,
    status: b.status, paymentStatus: b.payment_status, checkinStatus: b.checkin_status, refundStatus: b.refund_status, payoutStatus: b.payout_status, depositStatus: b.deposit_status,
    pricing: b.pricing, policy: b.policy, totalKobo: Number(b.total_kobo), refundKobo: Number(b.refund_kobo ?? 0), hostPayoutKobo: Number(b.host_payout_kobo),
    holdExpiresAt: b.hold_expires_at, requestExpiresAt: b.request_expires_at, conversationId: b.conversation_id, note: b.guest_note,
    cancelledBy: b.cancelled_by, cancelReason: b.cancel_reason, createdAt: b.created_at,
  };
}
void PRIVATE_FIELDS; void paginate;

export default r;
