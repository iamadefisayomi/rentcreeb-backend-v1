import { randomBytes } from 'node:crypto';
import { db, unwrap } from '../lib/supabase';
import { env } from '../config/env';
import { logger } from '../lib/logger';
import { HttpError, badRequest, conflict } from '../lib/errors';
import { paystack } from '../lib/paystack';
import { notify } from './notify';
import { hostCommission } from './plans';
import { feeOn, getFees, type Fee } from './fees';

/**
 * Shortlet booking engine (migration 045). Pricing, availability, reservations, payment confirmation, cancellations
 * with refunds by the policy snapshot, payouts after check-in, deposit returns and the timed sweeps.
 * Invariants: overlapping live bookings are refused by the database; every money move is idempotent; a booking's
 * price and policy are fixed when it is made.
 */

// ───────── Time (Nigeria is UTC+1 all year) ─────────
const LAGOS_MS = 60 * 60 * 1000;
export const lagosToday = () => new Date(Date.now() + LAGOS_MS).toISOString().slice(0, 10);
/** UTC instant of a Lagos date + "HH:MM". */
export const lagosAt = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+01:00`);
const addDays = (day: string, n: number) => { const d = new Date(`${day}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
export const nightsBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const naira = (k: number) => `₦${Math.round(k / 100).toLocaleString('en-NG')}`;
const pct = (amount: number, p: number) => Math.round((amount * p) / 100);

// ───────── Cancellation policies (snapshotted onto every booking) ─────────
export type PolicyKey = 'flexible' | 'moderate' | 'strict' | 'non_refundable';
export const POLICIES: Record<PolicyKey, { name: string; summary: string }> = {
  flexible: { name: 'Flexible', summary: 'Full refund until 24 hours before check-in. After that, everything except the first night is refunded.' },
  moderate: { name: 'Moderate', summary: 'Full refund until 5 days before check-in, 50% until 24 hours before, then no refund of the stay.' },
  strict: { name: 'Strict', summary: 'Full refund within 48 hours of booking if check-in is at least 14 days away. 50% until 7 days before, then no refund of the stay.' },
  non_refundable: { name: 'Non-refundable', summary: 'The stay is not refundable. Cleaning fee and deposit are refunded if you cancel before check-in.' },
};
const POLICY_NOTE = 'Cleaning fee and deposit are refunded for any cancellation before check-in. The guest service fee is refunded when the stay is refunded in full. If the host cancels, you get everything back.';

// ───────── Settings & pricing ─────────
export type Settings = {
  property_id: string; nightly_kobo: number; weekend_kobo: number | null; weekly_discount_pct: number; monthly_discount_pct: number;
  cleaning_fee_kobo: number; deposit_kobo: number; extra_guest_fee_kobo: number; guests_included: number; max_guests: number; beds: number;
  min_nights: number; max_nights: number; check_in_time: string; check_out_time: string; checkin_method: string;
  checkin_instructions: string | null; wifi_details: string | null; caretaker_phone: string | null; house_rules: string | null;
  amenities: string[]; cancellation_policy: PolicyKey; booking_mode: 'instant' | 'request'; request_expiry_hours: number; advance_days: number;
};
/** Private fields: only the confirmed guest (from 24h before check-in) and the host ever see them. */
export const PRIVATE_FIELDS = ['checkin_instructions', 'wifi_details', 'caretaker_phone'] as const;
export const publicSettings = (s: Settings) => { const o: any = { ...s }; for (const k of PRIVATE_FIELDS) delete o[k]; return o; };

export async function getSettings(propertyId: string): Promise<Settings | null> {
  const { data } = await db.from('shortlet_settings').select('*').eq('property_id', propertyId).maybeSingle();
  return (data as Settings) ?? null;
}

export type Quote = {
  checkIn: string; checkOut: string; nights: number; guests: number;
  nightly: { date: string; priceKobo: number }[];
  accommodationBeforeDiscountKobo: number; discountPct: number; discountKobo: number; accommodationKobo: number;
  extraGuestKobo: number; cleaningKobo: number; serviceFeeKobo: number; depositKobo: number; totalKobo: number;
  commissionKobo: number; hostPayoutKobo: number;
  /** The host's booking commission at booking time (host plan: 12% Casual, 8% Plus, 5% Pro, 3–5% Multi-property). */
  commissionPct: number;
  policy: { key: PolicyKey; name: string; summary: string; note: string };
};

/** Price a stay. Throws a clear 400 when dates or guests break the listing's rules. Does NOT check availability. */
/** The host's booking commission for a listing (their host plan, or the no-plan commission). */
async function commissionFor(propertyId: string): Promise<Fee> {
  const { data } = await db.from('properties').select('owner_id').eq('id', propertyId).maybeSingle();
  return data?.owner_id ? hostCommission(data.owner_id) : (await getFees()).shortletHost;
}

export async function quote(s: Settings, checkIn: string, checkOut: string, guests: number, commissionPct?: number): Promise<Quote> {
  const today = lagosToday();
  if (checkIn < today) throw badRequest('Check-in cannot be in the past', 'BAD_DATES');
  const nights = nightsBetween(checkIn, checkOut);
  if (nights < 1) throw badRequest('Check-out must be after check-in', 'BAD_DATES');
  if (nights < s.min_nights) throw badRequest(`This place needs at least ${s.min_nights} night${s.min_nights > 1 ? 's' : ''}`, 'MIN_STAY');
  if (nights > s.max_nights) throw badRequest(`This place allows at most ${s.max_nights} nights`, 'MAX_STAY');
  if (nightsBetween(today, checkIn) > s.advance_days) throw badRequest(`Bookings open ${s.advance_days} days ahead`, 'TOO_FAR_AHEAD');
  if (guests < 1 || guests > s.max_guests) throw badRequest(`This place sleeps up to ${s.max_guests} guest${s.max_guests > 1 ? 's' : ''}`, 'TOO_MANY_GUESTS');
  const { data: overrides } = await db.from('shortlet_calendar').select('day, price_kobo').eq('property_id', s.property_id).gte('day', checkIn).lt('day', checkOut);
  const special = new Map((overrides ?? []).filter((o: any) => o.price_kobo).map((o: any) => [o.day, Number(o.price_kobo)]));
  const nightly: Quote['nightly'] = [];
  for (let i = 0; i < nights; i++) {
    const date = addDays(checkIn, i);
    const dow = new Date(`${date}T12:00:00Z`).getUTCDay(); // 5 = Friday night, 6 = Saturday night
    nightly.push({ date, priceKobo: special.get(date) ?? ((dow === 5 || dow === 6) && s.weekend_kobo ? Number(s.weekend_kobo) : Number(s.nightly_kobo)) });
  }
  const before = nightly.reduce((a, n) => a + n.priceKobo, 0);
  const discountPct = nights >= 28 ? s.monthly_discount_pct : nights >= 7 ? s.weekly_discount_pct : 0;
  const discountKobo = pct(before, discountPct);
  const accommodationKobo = before - discountKobo;
  const extraGuestKobo = Math.max(0, guests - s.guests_included) * Number(s.extra_guest_fee_kobo) * nights;
  const cleaningKobo = Number(s.cleaning_fee_kobo);
  // Guest service fee (off by default; Admin → Fees & commissions) and host commission: a % of the stay
  // (accommodation + extra guests, never cleaning or the deposit) or a flat amount per booking. The guest fee is paid on
  // top; a flat host commission never exceeds the stay. The commission comes from the host's plan.
  const stayKobo = accommodationKobo + extraGuestKobo;
  const serviceFeeKobo = feeOn((await getFees()).shortletGuest, stayKobo, false);
  const commission: Fee = commissionPct != null ? { mode: 'pct', value: commissionPct } : await commissionFor(s.property_id);
  const depositKobo = Number(s.deposit_kobo);
  const commissionKobo = feeOn(commission, stayKobo);
  // Stored on the booking: the effective percentage, so a cancellation charges the same share of what the host keeps.
  const rate = commission.mode === 'pct' ? commission.value : stayKobo ? Math.round((commissionKobo / stayKobo) * 10000) / 100 : 0;
  const hostGross = accommodationKobo + extraGuestKobo + cleaningKobo;
  const p = POLICIES[s.cancellation_policy];
  return {
    checkIn, checkOut, nights, guests, nightly, accommodationBeforeDiscountKobo: before, discountPct, discountKobo, accommodationKobo,
    extraGuestKobo, cleaningKobo, serviceFeeKobo, depositKobo, totalKobo: hostGross + serviceFeeKobo + depositKobo,
    commissionKobo, hostPayoutKobo: hostGross - commissionKobo, commissionPct: rate,
    policy: { key: s.cancellation_policy, name: p.name, summary: p.summary, note: POLICY_NOTE },
  };
}

// ───────── Availability ─────────
const LIVE = ['pending_host', 'awaiting_payment', 'confirmed', 'completed'];

/** Mark unpaid holds and unanswered requests whose time ran out as expired (frees their dates). */
export async function expireStale(propertyId?: string) {
  const now = new Date().toISOString();
  let h = db.from('shortlet_bookings').update({ status: 'expired', updated_at: now }).eq('status', 'awaiting_payment').lt('hold_expires_at', now);
  let r = db.from('shortlet_bookings').update({ status: 'expired', updated_at: now }).eq('status', 'pending_host').lt('request_expires_at', now);
  if (propertyId) { h = h.eq('property_id', propertyId); r = r.eq('property_id', propertyId); }
  const [a, b] = await Promise.all([h.select('id, guest_id, code'), r.select('id, guest_id, host_id, code')]);
  for (const x of (b.data ?? []) as any[]) {
    if (x.guest_id) void notify(x.guest_id, 'shortlet_cancelled', 'Booking request expired', `The host didn't respond to request ${x.code} in time. You haven't been charged. Try other dates or another place.`, { shortletBookingId: x.id });
  }
  return (a.data?.length ?? 0) + (b.data?.length ?? 0);
}

/** Nights in [from, to) that are taken (live bookings) or blocked by the host. */
export async function unavailableNights(propertyId: string, from: string, to: string) {
  const [{ data: books }, { data: blocks }] = await Promise.all([
    db.from('shortlet_bookings').select('check_in, check_out').eq('property_id', propertyId).in('status', LIVE).lt('check_in', to).gt('check_out', from),
    db.from('shortlet_calendar').select('day').eq('property_id', propertyId).eq('available', false).gte('day', from).lt('day', to),
  ]);
  const out = new Set<string>((blocks ?? []).map((b: any) => b.day));
  for (const b of (books ?? []) as any[]) for (let d = b.check_in; d < b.check_out; d = addDays(d, 1)) if (d >= from && d < to) out.add(d);
  return out;
}

// ───────── Reservations ─────────
const newCode = () => `RCS-${randomBytes(4).toString('hex').toUpperCase().slice(0, 6)}`;
const HOLD_MIN = 20;        // instant booking: time to finish paying
const PAY_AFTER_ACCEPT_H = 12; // request accepted: time to pay

/**
 * Reserve dates. Instant: an `awaiting_payment` hold for 20 minutes. Request: `pending_host` until the host answers
 * (request_expiry_hours). The database refuses overlaps, so two simultaneous guests can't both get the dates.
 */
export async function reserve(o: { property: any; settings: Settings; guestId: string; checkIn: string; checkOut: string; guests: number; note?: string }) {
  const { property: p, settings: s } = o;
  await expireStale(p.id);
  const q = await quote(s, o.checkIn, o.checkOut, o.guests);
  const blocked = await unavailableNights(p.id, o.checkIn, o.checkOut);
  if (blocked.size) throw conflict('Some of those nights are not available. Choose other dates.', 'DATES_TAKEN');
  const instant = s.booking_mode === 'instant';
  const now = Date.now();
  const row = {
    code: newCode(), property_id: p.id, guest_id: o.guestId, host_id: p.owner_id, check_in: o.checkIn, check_out: o.checkOut, nights: q.nights, guests: o.guests,
    status: instant ? 'awaiting_payment' : 'pending_host', payment_status: instant ? 'pending' : 'unpaid',
    pricing: q, policy: { ...q.policy, checkInTime: s.check_in_time, checkOutTime: s.check_out_time },
    accommodation_kobo: q.accommodationKobo, extra_guest_kobo: q.extraGuestKobo, cleaning_kobo: q.cleaningKobo, service_fee_kobo: q.serviceFeeKobo,
    deposit_kobo: q.depositKobo, total_kobo: q.totalKobo, commission_kobo: q.commissionKobo, host_payout_kobo: q.hostPayoutKobo,
    hold_expires_at: instant ? new Date(now + HOLD_MIN * 60_000).toISOString() : null,
    request_expires_at: instant ? null : new Date(now + s.request_expiry_hours * 3600_000).toISOString(),
    guest_note: o.note ?? null,
  };
  const ins = await db.from('shortlet_bookings').insert(row).select().single();
  if (ins.error) {
    if (ins.error.code === '23P01') throw conflict('Someone just booked some of those nights. Choose other dates.', 'DATES_TAKEN');
    throw new HttpError(500, 'Could not reserve those dates. Please try again.');
  }
  return ins.data;
}

// ───────── Payment confirmed (called from the payment processor) ─────────
export async function onShortletPaid(payment: any) {
  const id = payment.shortlet_booking_id;
  const { data: b } = await db.from('shortlet_bookings').select('*, properties(title)').eq('id', id).maybeSingle();
  if (!b) return;
  if (b.status === 'confirmed' || b.status === 'completed') return; // already done (webhook + verify both arrive)
  // Normally the hold is still active. A payment that lands after the hold expired is honoured only if the dates are
  // still free (the update is refused by the database otherwise) — then the guest is refunded in full.
  const confirm = await db.from('shortlet_bookings').update({
    status: 'confirmed', payment_status: 'paid', payment_id: payment.id, confirmed_at: new Date().toISOString(),
    deposit_status: Number(b.deposit_kobo) > 0 ? 'held' : 'none', payout_status: 'awaiting_settlement', hold_expires_at: null, updated_at: new Date().toISOString(),
  }).eq('id', b.id).in('status', ['awaiting_payment', 'expired']).select().maybeSingle();
  if (confirm.error || !confirm.data) {
    logger.warn({ err: confirm.error, bookingId: b.id }, 'shortlet paid after the dates were taken: refunding');
    await db.from('shortlet_bookings').update({ status: 'expired', payment_status: 'pending', refund_status: 'pending', payment_id: payment.id, updated_at: new Date().toISOString() }).eq('id', b.id);
    try {
      await paystack.refund(payment.reference, Number(payment.amount_kobo));
      await db.from('shortlet_bookings').update({ payment_status: 'refunded', refund_status: 'processed', refund_kobo: Number(payment.amount_kobo) }).eq('id', b.id);
      await db.from('payments').update({ status: 'refunded' }).eq('id', payment.id);
    } catch (err) {
      await db.from('shortlet_bookings').update({ refund_status: 'failed' }).eq('id', b.id);
      logger.error({ err, bookingId: b.id }, 'SHORTLET REFUND FAILED - needs manual handling');
    }
    if (b.guest_id) void notify(b.guest_id, 'shortlet_cancelled', 'Dates no longer available', `Your payment for ${b.properties?.title ?? 'the stay'} arrived after the dates were taken, so we're refunding ${naira(Number(payment.amount_kobo))} in full.`, { shortletBookingId: b.id });
    return;
  }
  // Host's share (stay + cleaning) is held in escrow until 24h after check-in; the commission is the escrow fee.
  const escrow = unwrap(await db.from('escrows').insert({
    kind: 'shortlet', payment_id: payment.id, shortlet_booking_id: b.id, payer_id: b.guest_id, payee_id: b.host_id,
    amount_kobo: Number(b.accommodation_kobo) + Number(b.extra_guest_kobo) + Number(b.cleaning_kobo), fee_kobo: Number(b.commission_kobo),
  }).select('id').single());
  const conv = await openConversation(b.id, b.guest_id, b.host_id);
  await db.from('shortlet_bookings').update({ escrow_id: escrow.id, conversation_id: conv }).eq('id', b.id);
  const title = b.properties?.title ?? 'your stay';
  const dates = `${fmtDay(b.check_in)} – ${fmtDay(b.check_out)}`;
  if (b.guest_id) void notify(b.guest_id, 'shortlet_confirmed', 'Booking confirmed 🎉', `${title}, ${dates} (${b.code}). Check-in details unlock 24 hours before arrival.`, { shortletBookingId: b.id });
  if (b.host_id) void notify(b.host_id, 'shortlet_confirmed', 'New confirmed booking', `${title}, ${dates}: ${b.guests} guest${b.guests > 1 ? 's' : ''} (${b.code}). You'll receive ${naira(Number(b.host_payout_kobo))} after check-in.`, { shortletBookingId: b.id });
}

const fmtDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' });

/** A chat thread for the booking (guest ↔ host), created once. */
async function openConversation(bookingId: string, guestId: string | null, hostId: string | null) {
  if (!guestId || !hostId) return null;
  const { data: existing } = await db.from('conversations').select('id').eq('context_type', 'shortlet').eq('context_id', bookingId).maybeSingle();
  if (existing) return existing.id;
  const { data } = await db.from('conversations').insert({ participant_a: guestId, participant_b: hostId, context_type: 'shortlet', context_id: bookingId }).select('id').maybeSingle();
  return data?.id ?? null;
}

// ───────── Cancellation ─────────
export type CancelPreview = { refundKobo: number; stayRefundKobo: number; cleaningRefundKobo: number; serviceFeeRefundKobo: number; depositRefundKobo: number; keptByHostKobo: number; note: string };

/** What the guest gets back if this booking is cancelled now (by the guest, or by the host = everything). */
export function cancelPreview(b: any, by: 'guest' | 'host' | 'admin' | 'system'): CancelPreview {
  const paid = b.payment_status === 'paid';
  const stay = Number(b.accommodation_kobo) + Number(b.extra_guest_kobo);
  const zero = { refundKobo: 0, stayRefundKobo: 0, cleaningRefundKobo: 0, serviceFeeRefundKobo: 0, depositRefundKobo: 0, keptByHostKobo: 0 };
  if (!paid) return { ...zero, note: 'Nothing has been charged, so there is nothing to refund.' };
  const beforeCheckIn = b.checkin_status === 'not_checked_in';
  if (by !== 'guest') {
    return { refundKobo: Number(b.total_kobo), stayRefundKobo: stay, cleaningRefundKobo: Number(b.cleaning_kobo), serviceFeeRefundKobo: Number(b.service_fee_kobo), depositRefundKobo: Number(b.deposit_kobo), keptByHostKobo: 0, note: 'Cancelled by the host or RentCreeb: full refund.' };
  }
  const checkInAt = lagosAt(b.check_in, b.policy?.checkInTime ?? '14:00').getTime();
  const hoursLeft = (checkInAt - Date.now()) / 3_600_000;
  const firstNight = Number(b.pricing?.nightly?.[0]?.priceKobo ?? 0);
  let stayRefund = 0;
  switch (b.policy?.key as PolicyKey) {
    case 'flexible': stayRefund = hoursLeft >= 24 ? stay : Math.max(0, stay - firstNight); break;
    case 'moderate': stayRefund = hoursLeft >= 120 ? stay : hoursLeft >= 24 ? pct(stay, 50) : 0; break;
    case 'strict': {
      const hoursSinceBooking = (Date.now() - Date.parse(b.confirmed_at ?? b.created_at)) / 3_600_000;
      stayRefund = hoursSinceBooking <= 48 && hoursLeft >= 14 * 24 ? stay : hoursLeft >= 7 * 24 ? pct(stay, 50) : 0; break;
    }
    default: stayRefund = 0;
  }
  if (!beforeCheckIn) stayRefund = 0; // after check-in, cancellations go through support
  const cleaning = beforeCheckIn ? Number(b.cleaning_kobo) : 0;
  const service = stayRefund === stay && beforeCheckIn ? Number(b.service_fee_kobo) : 0;
  const deposit = b.deposit_status === 'held' ? Number(b.deposit_kobo) : 0;
  return {
    refundKobo: stayRefund + cleaning + service + deposit, stayRefundKobo: stayRefund, cleaningRefundKobo: cleaning, serviceFeeRefundKobo: service,
    depositRefundKobo: deposit, keptByHostKobo: stay - stayRefund,
    note: stayRefund === stay ? 'Full refund.' : stayRefund > 0 ? `Partial refund under the ${b.policy?.name ?? ''} policy.` : `No refund of the stay under the ${b.policy?.name ?? ''} policy.`,
  };
}

/** Cancel a booking: frees the dates, refunds by the policy snapshot, pays the host any kept part (minus commission). */
export async function cancelBooking(b: any, by: 'guest' | 'host' | 'admin' | 'system', reason?: string) {
  if (!['pending_host', 'awaiting_payment', 'confirmed'].includes(b.status)) throw badRequest('This booking can no longer be cancelled', 'BAD_STATE');
  if (b.status === 'confirmed' && b.checkin_status !== 'not_checked_in') throw badRequest('This stay has started. Report a problem and RentCreeb Support will help.', 'STAY_STARTED');
  const pv = cancelPreview(b, by);
  const { data: claimed } = await db.from('shortlet_bookings').update({
    status: 'cancelled', cancelled_by: by, cancel_reason: reason ?? null, cancelled_at: new Date().toISOString(), hold_expires_at: null,
    refund_status: pv.refundKobo > 0 ? 'pending' : 'none', refund_kobo: pv.refundKobo, payout_status: pv.keptByHostKobo > 0 ? 'scheduled' : 'none',
    deposit_status: b.deposit_status === 'held' ? 'refunded' : b.deposit_status, updated_at: new Date().toISOString(),
  }).eq('id', b.id).eq('status', b.status).select().maybeSingle();
  if (!claimed) throw conflict('This booking just changed. Refresh and try again.', 'CONFLICT');

  // Bookings priced before commissions were stored on them use today's default rate.
  const hostFee = (await getFees()).shortletHost;
  const fallbackPct = hostFee.mode === 'pct' ? hostFee.value : env.SHORTLET_COMMISSION_PCT;
  if (b.payment_status === 'paid') {
    // 1. Refund the guest (one Paystack refund for the whole amount due).
    if (pv.refundKobo > 0) {
      const { data: pay } = await db.from('payments').select('reference').eq('id', b.payment_id).maybeSingle();
      try {
        await paystack.refund(pay!.reference, pv.refundKobo);
        await db.from('shortlet_bookings').update({ refund_status: 'processed', payment_status: pv.refundKobo >= Number(b.total_kobo) ? 'refunded' : 'partially_refunded' }).eq('id', b.id);
      } catch (err) {
        await db.from('shortlet_bookings').update({ refund_status: 'failed' }).eq('id', b.id);
        logger.error({ err, bookingId: b.id }, 'SHORTLET REFUND FAILED - needs manual handling');
      }
    }
    // 2. Settle the escrow: the host keeps the non-refunded stay, minus commission; the rest of the escrow is refunded.
    if (b.escrow_id) {
      if (pv.keptByHostKobo > 0) {
        const commission = pct(pv.keptByHostKobo, Number(b.pricing?.commissionPct ?? fallbackPct));
        const { data: e } = await db.from('escrows').update({ status: 'released', released_at: new Date().toISOString(), amount_kobo: pv.keptByHostKobo, fee_kobo: commission })
          .eq('id', b.escrow_id).eq('status', 'held').select().maybeSingle();
        if (e && b.host_id) {
          await db.rpc('wallet_credit', { p_user: b.host_id, p_amount: pv.keptByHostKobo - commission, p_kind: 'shortlet_payout', p_desc: `Cancellation payout ${b.code}`, p_ref: `sl-cancel:${b.id}` });
          await db.from('shortlet_bookings').update({ payout_status: 'paid', payout_released_at: new Date().toISOString(), host_payout_kobo: pv.keptByHostKobo - commission }).eq('id', b.id);
        }
      } else {
        await db.from('escrows').update({ status: 'refunded', released_at: new Date().toISOString() }).eq('id', b.escrow_id).eq('status', 'held');
      }
    }
  }
  const { data: p } = await db.from('properties').select('title').eq('id', b.property_id).maybeSingle();
  const title = p?.title ?? 'the stay';
  const money = pv.refundKobo > 0 ? ` ${naira(pv.refundKobo)} is being refunded to your payment method.` : '';
  if (b.guest_id) void notify(b.guest_id, 'shortlet_cancelled', by === 'guest' ? 'Booking cancelled' : 'Your booking was cancelled', `${title} (${b.code}) is cancelled.${money}`, { shortletBookingId: b.id });
  if (b.host_id && by !== 'host') void notify(b.host_id, 'shortlet_cancelled', 'Booking cancelled', `${title} (${b.code}) was cancelled${by === 'guest' ? ' by the guest' : ''}. The dates are open again.${pv.keptByHostKobo ? ` You keep ${naira(pv.keptByHostKobo - pct(pv.keptByHostKobo, Number(b.pricing?.commissionPct ?? fallbackPct)))} under the cancellation policy.` : ''}`, { shortletBookingId: b.id });
  return { ...pv, status: 'cancelled' };
}

// ───────── Timed jobs ─────────
/** Every 5 minutes: expire holds / requests. */
export const runShortletExpiry = () => expireStale().catch((err) => logger.error({ err }, 'shortlet expiry failed'));

/**
 * Hourly: (1) check-in day passed → stay started; (2) 24h after check-in, release the host payout unless a problem
 * was reported (payout on hold); (3) check-out day passed → completed; (4) 48h after check-out, return the deposit
 * to the guest's wallet unless the host filed a claim.
 */
export async function runShortletSettlement() {
  try {
    const today = lagosToday();
    const now = Date.now();
    const { data: live } = await db.from('shortlet_bookings').select('*').in('status', ['confirmed', 'completed']).lte('check_in', today).limit(500);
    for (const b of (live ?? []) as any[]) {
      const checkInAt = lagosAt(b.check_in, b.policy?.checkInTime ?? '14:00').getTime();
      const checkOutAt = lagosAt(b.check_out, b.policy?.checkOutTime ?? '12:00').getTime();
      if (b.status === 'confirmed' && b.checkin_status === 'not_checked_in' && now >= checkInAt)
        await db.from('shortlet_bookings').update({ checkin_status: 'checked_in', checked_in_at: new Date(checkInAt).toISOString() }).eq('id', b.id).eq('checkin_status', 'not_checked_in');
      if (b.payout_status === 'awaiting_settlement' && b.escrow_id && now >= checkInAt + 24 * 3600_000) await releasePayout(b);
      if (b.status === 'confirmed' && now >= checkOutAt) {
        await db.from('shortlet_bookings').update({ status: 'completed', checkin_status: 'checked_out', checked_out_at: b.checked_out_at ?? new Date(checkOutAt).toISOString(), updated_at: new Date().toISOString() }).eq('id', b.id).eq('status', 'confirmed');
        if (b.guest_id) void notify(b.guest_id, 'shortlet_review', 'How was your stay?', 'Rate your stay to help other guests and the host.', { shortletBookingId: b.id });
      }
      if (b.deposit_status === 'held' && now >= checkOutAt + 48 * 3600_000) await returnDeposit(b);
    }
  } catch (err) { logger.error({ err }, 'shortlet settlement failed'); }
}

async function releasePayout(b: any) {
  const { data: e } = await db.from('escrows').update({ status: 'released', released_at: new Date().toISOString() }).eq('id', b.escrow_id).eq('status', 'held').select().maybeSingle();
  if (!e) return;
  const net = Number(e.amount_kobo) - Number(e.fee_kobo);
  const { error } = await db.rpc('wallet_credit', { p_user: e.payee_id, p_amount: net, p_kind: 'shortlet_payout', p_desc: `Shortlet payout ${b.code}`, p_ref: `sl-payout:${b.id}` });
  if (error) {
    await db.from('escrows').update({ status: 'held', released_at: null }).eq('id', e.id).eq('status', 'released');
    await db.from('shortlet_bookings').update({ payout_status: 'failed' }).eq('id', b.id);
    logger.error({ err: error.message, bookingId: b.id }, 'SHORTLET PAYOUT FAILED - escrow put back on hold');
    return;
  }
  await db.from('shortlet_bookings').update({ payout_status: 'paid', payout_released_at: new Date().toISOString() }).eq('id', b.id);
  void notify(e.payee_id, 'payment_released', 'Payout released', `${naira(net)} for booking ${b.code} is in your RentCreeb wallet.`, { shortletBookingId: b.id });
}

async function returnDeposit(b: any) {
  const { data: claimed } = await db.from('shortlet_bookings').update({ deposit_status: 'refunded' }).eq('id', b.id).eq('deposit_status', 'held').select('id').maybeSingle();
  // Money only goes back for a deposit that was actually paid (never for a booking without a recorded payment).
  if (!claimed || !b.guest_id || !b.payment_id || b.payment_status !== 'paid') return;
  await db.rpc('wallet_credit', { p_user: b.guest_id, p_amount: Number(b.deposit_kobo), p_kind: 'shortlet_deposit_return', p_desc: `Deposit returned ${b.code}`, p_ref: `sl-deposit:${b.id}` });
  void notify(b.guest_id, 'payment_success', 'Deposit returned', `Your ${naira(Number(b.deposit_kobo))} security deposit for ${b.code} is back in your RentCreeb wallet.`, { shortletBookingId: b.id });
}

/** Daily 9am Lagos: arrival and check-out reminders. */
export async function runShortletReminders() {
  try {
    const tomorrow = addDays(lagosToday(), 1);
    const [{ data: arriving }, { data: leaving }] = await Promise.all([
      db.from('shortlet_bookings').select('id, guest_id, host_id, code, properties(title)').eq('status', 'confirmed').eq('check_in', tomorrow),
      db.from('shortlet_bookings').select('id, guest_id, code, policy, properties(title)').eq('status', 'confirmed').eq('check_out', tomorrow),
    ]);
    for (const b of (arriving ?? []) as any[]) {
      if (b.guest_id) void notify(b.guest_id, 'shortlet_reminder', 'Your stay is tomorrow', `Check-in details for ${b.properties?.title ?? 'your stay'} are now in your booking (${b.code}).`, { shortletBookingId: b.id });
      if (b.host_id) void notify(b.host_id, 'shortlet_reminder', 'Guest arriving tomorrow', `${b.properties?.title ?? 'Your listing'}: booking ${b.code} checks in tomorrow.`, { shortletBookingId: b.id });
    }
    for (const b of (leaving ?? []) as any[]) {
      if (b.guest_id) void notify(b.guest_id, 'shortlet_reminder', 'Check-out tomorrow', `Check-out for ${b.properties?.title ?? 'your stay'} is tomorrow by ${b.policy?.checkOutTime ?? '12:00'}.`, { shortletBookingId: b.id });
    }
  } catch (err) { logger.error({ err }, 'shortlet reminders failed'); }
}
