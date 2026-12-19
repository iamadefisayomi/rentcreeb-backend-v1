import { db } from '../lib/supabase';
import { badRequest, notFound } from '../lib/errors';
import { logger } from '../lib/logger';
import { clausesFor, fillClauses, longDate } from './agreementTemplates';
import { noticeHash } from './tenancyNotices';

/**
 * Agreement documents attached to records of other flows (migration 065). Each subject type says which template it
 * starts from, who may prepare it (issuers), who may read it (members), who signs it, and what fills the blanks. The
 * routes (routes/agreementDocs.routes.ts) do the rest the same way for every type: draft → edit → sign & send → each
 * party signs (in the app, or through a private link for people without an account) → signed PDF.
 */
export type SubjectType = 'management_agreement' | 'rental_application' | 'dev_reservation' | 'dev_sale' | 'commission_agreement'
  | 'agent_collaboration' | 'maintenance_contract' | 'listing_authority' | 'shortlet_booking';
export const SUBJECT_TYPES: SubjectType[] = ['management_agreement', 'rental_application', 'dev_reservation', 'dev_sale', 'commission_agreement',
  'agent_collaboration', 'maintenance_contract', 'listing_authority', 'shortlet_booking'];
export type Party = { label: string; userId?: string | null; name: string; phone?: string | null; email?: string | null };
export type ExternalParty = { name: string; phone?: string; email?: string };
export type Subject = {
  type: SubjectType; id: string; templateKey: string; label: string;
  members: string[]; issuers: string[];
  values: (issuerId: string, party?: ExternalParty) => Promise<Record<string, string>> | Record<string, string>;
  parties: (issuerId: string, party?: ExternalParty) => Promise<Party[]> | Party[];
  /** Needs the other party's details typed in (they may not be on RentCreeb). */
  needsParty?: boolean;
  onSigned?: (docId: string) => Promise<void>;
};

const naira = (k: unknown) => (k == null || k === '' ? '' : (Number(k) / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 }));
const name = (p: any) => [p?.first_name, p?.last_name].filter(Boolean).join(' ') || p?.agency_name || '';
const company = (p: any) => p?.agency_name || name(p);
const ids = (...x: (string | null | undefined)[]) => [...new Set(x.filter(Boolean) as string[])];
const PROFILE = 'id, first_name, last_name, agency_name, phone, email';
async function profiles(list: (string | null | undefined)[]) {
  const want = ids(...list);
  if (!want.length) return new Map<string, any>();
  const { data } = await db.from('profiles').select(PROFILE).in('id', want);
  return new Map((data ?? []).map((p: any) => [p.id, p]));
}
const addMonths = (d: string, m: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCMonth(x.getUTCMonth() + m); return x.toISOString().slice(0, 10); };
const today = () => new Date().toISOString().slice(0, 10);
const PER: Record<string, string> = { monthly: 'per month', quarterly: 'per quarter', biannual: 'every six months', yearly: 'per year', year: 'per year', month: 'per month' };

export async function loadSubject(type: SubjectType, id: string): Promise<Subject> {
  switch (type) {
    // ───────── Owner ↔ property manager ─────────
    case 'management_agreement': {
      const { data: m } = await db.from('management_agreements').select('*').eq('id', id).maybeSingle();
      if (!m) throw notFound('Management agreement not found');
      const { data: auth } = await db.from('property_authorizations').select('properties(title, address, state)').eq('agreement_id', id).limit(1).maybeSingle();
      const prop: any = (auth as any)?.properties;
      const P = await profiles([m.owner_id, m.manager_id]);
      const ownerName = name(P.get(m.owner_id)) || m.owner_name || 'The Owner';
      const fee = ({ pct_collected: `${m.fee_value}% of rent collected`, pct_due: `${m.fee_value}% of rent due`, fixed_monthly: `₦${naira(m.fee_value)} per month`, fixed_annual: `₦${naira(m.fee_value)} per year`,
        per_unit: `₦${naira(m.fee_value)} per unit`, none: 'nil', custom: m.terms || 'as agreed in writing' } as Record<string, string>)[m.fee_type] ?? '';
      return {
        type, id, templateKey: 'management_agreement', label: m.title, members: ids(m.owner_id, m.manager_id), issuers: ids(m.manager_id, m.owner_id),
        values: () => ({
          date: longDate(today()), owner_name: ownerName, manager_name: company(P.get(m.manager_id)), property_address: prop ? [prop.title, prop.address].filter(Boolean).join(', ') : '',
          services: (m.services ?? []).join(', ').replace(/_/g, ' '), fee, remit_days: '7', spending_limit: naira(m.spending_limit_kobo), report_frequency: m.reporting === 'quarterly' ? 'every quarter' : 'every month',
          start_date: longDate(m.starts_on), notice_days: '90', state: prop?.state || 'Lagos',
        }),
        parties: () => [
          m.owner_id ? { label: 'Owner', userId: m.owner_id, name: ownerName } : { label: 'Owner', name: ownerName, phone: m.owner_phone, email: m.owner_email },
          { label: 'Property manager', userId: m.manager_id, name: company(P.get(m.manager_id)) || 'The Manager' },
        ],
      };
    }
    // ───────── Letter of offer to an approved applicant ─────────
    case 'rental_application': {
      const { data: a } = await db.from('rental_applications').select('*, properties(title, address, state, price_kobo, price_period, caution_fee_kobo, service_charge_kobo)').eq('id', id).maybeSingle();
      if (!a) throw notFound('Application not found');
      const p: any = (a as any).properties ?? {};
      const P = await profiles([a.owner_id, a.tenant_id]);
      const o: any = a.offer_terms ?? {};
      const start = o.startDate ?? a.move_in_date ?? null;
      const months = Number(o.durationMonths ?? a.duration_months ?? 12);
      const fees = (Number(o.agencyFeeKobo) || 0) + (Number(o.legalFeeKobo) || 0);
      return {
        type, id, templateKey: 'offer_letter', label: `Offer for ${p.title ?? 'the property'}`, members: ids(a.owner_id, a.tenant_id), issuers: ids(a.owner_id),
        values: () => ({
          date: longDate(today()), application_date: longDate(a.submitted_at ?? a.created_at), landlord_name: company(P.get(a.owner_id)), tenant_name: name(P.get(a.tenant_id)) || 'The Applicant',
          property_address: [p.title, p.address].filter(Boolean).join(', '), rent_amount: naira(o.rentKobo ?? p.price_kobo), rent_frequency: PER[o.frequency ?? p.price_period] ?? 'per year',
          caution_amount: naira(o.depositKobo ?? p.caution_fee_kobo), service_charge: naira(o.serviceChargeKobo ?? p.service_charge_kobo), fees_amount: fees ? naira(fees) : '',
          start_date: longDate(start), end_date: start ? longDate(addMonths(start, months)) : '', offer_expiry: longDate((a.expires_at ?? new Date(Date.now() + 7 * 864e5).toISOString()).slice(0, 10)),
        }),
        parties: () => [{ label: 'Landlord / Agent', userId: a.owner_id, name: company(P.get(a.owner_id)) }, { label: 'Prospective tenant', userId: a.tenant_id, name: name(P.get(a.tenant_id)) || 'The Applicant' }],
      };
    }
    // ───────── Developer: reservation, contract of sale ─────────
    case 'dev_reservation':
    case 'dev_sale': {
      const table = type === 'dev_reservation' ? 'dev_reservations' : 'dev_sales';
      const { data: x } = await db.from(table).select('*, dev_projects(developer_id, name, address, area, city), dev_units(unit_no, block, kind, bedrooms, size_sqm, land_use, price_kobo)').eq('id', id).maybeSingle();
      if (!x) throw notFound(type === 'dev_reservation' ? 'Reservation not found' : 'Sale not found');
      const pr: any = (x as any).dev_projects ?? {}; const u: any = (x as any).dev_units ?? {};
      const P = await profiles([pr.developer_id, x.buyer_id]);
      const unit = [u.block ? `Block ${u.block}` : null, `${u.kind === 'plot' ? 'Plot' : 'Unit'} ${u.unit_no}`].filter(Boolean).join(', ');
      const address = [pr.name, pr.address, pr.area, pr.city].filter(Boolean).join(', ');
      const seller = company(P.get(pr.developer_id)) || 'The Developer';
      const buyer = name(P.get(x.buyer_id)) || x.buyer_name;
      const buyerParty: Party = x.buyer_id ? { label: 'Buyer', userId: x.buyer_id, name: buyer } : { label: 'Buyer', name: x.buyer_name, phone: x.buyer_phone, email: x.buyer_email };
      const base = { date: longDate(today()), seller_name: seller, buyer_name: buyer, unit, property_address: address, state: 'Lagos' };
      if (type === 'dev_reservation') {
        return {
          type, id, templateKey: 'reservation_agreement', label: `Reservation of ${unit}`, members: ids(pr.developer_id, x.buyer_id, x.agent_id, x.created_by), issuers: ids(pr.developer_id, x.created_by),
          values: () => ({ ...base, price: naira(u.price_kobo), reservation_fee: naira(x.fee_kobo), reservation_expiry: longDate(String(x.expires_at).slice(0, 10)),
            refund_terms: x.refund_terms || 'The reservation fee is refunded in full if the Seller cannot go ahead with the sale. If the Buyer withdraws, it is refunded less any amount agreed in writing.' }),
          parties: () => [{ label: 'Seller / Developer', userId: pr.developer_id, name: seller }, buyerParty],
        };
      }
      const { data: plan } = await db.from('dev_installments').select('label, due_on, amount_kobo').eq('sale_id', id).order('position');
      return {
        type, id, templateKey: 'sale_agreement', label: `Contract of sale: ${unit}`, members: ids(pr.developer_id, x.buyer_id, x.agent_id, x.created_by), issuers: ids(pr.developer_id, x.created_by),
        values: () => ({ ...base, property_description: [unit, u.bedrooms ? `${u.bedrooms}-bedroom` : null, u.size_sqm ? `${u.size_sqm} sqm` : null, u.land_use].filter(Boolean).join(', '),
          price: naira(x.contract_value_kobo), payment_plan: (plan ?? []).length ? (plan ?? []).map((i: any) => `${i.label}: ₦${naira(i.amount_kobo)} by ${longDate(i.due_on)}`).join('; ') : 'in full on signing',
          grace_days: '30' }),
        parties: () => [{ label: 'Seller', userId: pr.developer_id, name: seller }, buyerParty],
        // Same effect as the buyer signing an uploaded contract: the sale becomes active.
        onSigned: async () => {
          const now = new Date().toISOString();
          await db.from('dev_sales').update({ buyer_signed_at: now, developer_signed_at: x.developer_signed_at ?? now, ...(['approved', 'contract_pending'].includes(x.status) ? { status: 'active' } : {}), updated_at: now }).eq('id', id);
        },
      };
    }
    // ───────── Agents: commission split, collaborations ─────────
    case 'commission_agreement': {
      const { data: c } = await db.from('commission_agreements').select('*, property_transactions(agent_id, kind, customer_name, owner_name, properties(title, address)), commission_splits(beneficiary_id, role, pct, amount_kobo)').eq('id', id).maybeSingle();
      if (!c) throw notFound('Commission agreement not found');
      const t: any = (c as any).property_transactions ?? {}; const splits: any[] = (c as any).commission_splits ?? [];
      const P = await profiles([c.created_by, t.agent_id, ...splits.map((s) => s.beneficiary_id)]);
      const role = (r: string) => r.replace(/_/g, ' ').replace(/^./, (x) => x.toUpperCase());
      return {
        type, id, templateKey: 'commission_agreement', label: 'Commission sharing agreement', members: ids(c.created_by, t.agent_id, ...splits.map((s) => s.beneficiary_id)), issuers: ids(c.created_by, t.agent_id),
        values: () => ({
          date: longDate(today()), party_names: splits.map((s) => company(P.get(s.beneficiary_id))).join(', '), deal_type: String(t.kind ?? 'deal').replace(/_/g, ' '),
          property_address: [t.properties?.title, t.properties?.address].filter(Boolean).join(', '), client_name: t.customer_name ?? '', commission_amount: naira(c.total_kobo),
          commission_payer: ({ customer: 'the client', owner: 'the property owner', developer: 'the developer' } as Record<string, string>)[c.payer] ?? c.payer,
          split: splits.map((s) => `${company(P.get(s.beneficiary_id))} (${role(s.role)}): ${s.pct}%, ₦${naira(s.amount_kobo)}`).join('; '),
        }),
        parties: () => splits.length ? splits.filter((s, i) => splits.findIndex((y) => y.beneficiary_id === s.beneficiary_id) === i).map((s) => ({ label: role(s.role), userId: s.beneficiary_id, name: company(P.get(s.beneficiary_id)) }))
          : [{ label: 'Agent', userId: c.created_by, name: company(P.get(c.created_by)) }],
      };
    }
    case 'agent_collaboration': {
      const { data: c } = await db.from('agent_collaborations').select('*, properties(title, address)').eq('id', id).maybeSingle();
      if (!c) throw notFound('Collaboration not found');
      const P = await profiles([c.initiator_id, c.partner_id]);
      const KIND: Record<string, string> = { property_share: 'property sharing', customer_referral: 'customer referral', co_broke: 'co-brokerage', inspection_help: 'inspection help',
        developer_partnership: 'developer partnership', agency_partnership: 'agency partnership', shortlet_referral: 'short-let referral' };
      const split = c.referral_fee_kobo ? `a referral fee of ₦${naira(c.referral_fee_kobo)} to ${company(P.get(c.partner_id))}` : c.initiator_pct != null ? `${company(P.get(c.initiator_id))} ${c.initiator_pct}%, ${company(P.get(c.partner_id))} ${c.partner_pct ?? 100 - Number(c.initiator_pct)}%` : '';
      return {
        type, id, templateKey: 'collaboration_agreement', label: `${KIND[c.kind] ?? 'Collaboration'} agreement`, members: ids(c.initiator_id, c.partner_id), issuers: ids(c.initiator_id),
        values: () => ({
          date: longDate(today()), party_one: company(P.get(c.initiator_id)), party_two: company(P.get(c.partner_id)), collaboration_type: KIND[c.kind] ?? c.kind,
          scope: [(c as any).properties ? [(c as any).properties.title, (c as any).properties.address].filter(Boolean).join(', ') : null, c.terms].filter(Boolean).join('. ') || 'the clients and properties shared under this collaboration',
          split, start_date: longDate(String(c.created_at).slice(0, 10)), end_date: c.expires_at ? longDate(c.expires_at) : 'the deal completes',
        }),
        parties: () => [{ label: 'Party one', userId: c.initiator_id, name: company(P.get(c.initiator_id)) }, { label: 'Party two', userId: c.partner_id, name: company(P.get(c.partner_id)) }],
      };
    }
    // ───────── Artisans: maintenance contract ─────────
    case 'maintenance_contract': {
      const { data: m } = await db.from('maintenance_contracts').select('*, properties(title, address)').eq('id', id).maybeSingle();
      if (!m) throw notFound('Contract not found');
      const P = await profiles([m.artisan_id, m.customer_id]);
      const freq = ({ monthly: 'every month', quarterly: 'every quarter', biannual: 'every six months', yearly: 'once a year' } as Record<string, string>)[m.frequency] ?? m.frequency;
      return {
        type, id, templateKey: 'maintenance_contract', label: m.title, members: ids(m.artisan_id, m.customer_id), issuers: ids(m.artisan_id),
        values: () => ({
          date: longDate(today()), customer_name: name(P.get(m.customer_id)), provider_name: company(P.get(m.artisan_id)), equipment: m.title,
          property_address: (m as any).properties ? [(m as any).properties.title, (m as any).properties.address].filter(Boolean).join(', ') : [m.address, m.area].filter(Boolean).join(', '),
          visit_frequency: freq, scope: m.scope, fee: naira(m.price_kobo), fee_frequency: PER[m.frequency] ?? '', response_hours: '48', warranty_days: '30',
          start_date: longDate(m.starts_on), end_date: m.ends_on ? longDate(m.ends_on) : 'either party ends it',
        }),
        parties: () => [{ label: 'Customer', userId: m.customer_id, name: name(P.get(m.customer_id)) }, { label: 'Service provider', userId: m.artisan_id, name: company(P.get(m.artisan_id)) }],
      };
    }
    // ───────── A listing's owner mandate (for the authority review) ─────────
    case 'listing_authority': {
      const { data: p } = await db.from('properties').select('id, owner_id, title, address, state, price_kobo, price_period').eq('id', id).maybeSingle();
      if (!p) throw notFound('Listing not found');
      const P = await profiles([p.owner_id]);
      const rent = ['year', 'month', 'night'].includes(p.price_period);
      return {
        type, id, templateKey: 'agent_mandate', label: `Owner's authority: ${p.title}`, members: ids(p.owner_id), issuers: ids(p.owner_id), needsParty: true,
        values: (_issuer, party) => ({
          date: longDate(today()), owner_name: party?.name ?? '', agent_name: company(P.get(p.owner_id)), property_address: [p.title, p.address].filter(Boolean).join(', '),
          deal_type: rent ? 'tenants' : 'buyers', price: `${naira(p.price_kobo)}${PER[p.price_period] ? ` ${PER[p.price_period]}` : ''}`, exclusivity: 'non-exclusive',
          start_date: longDate(today()), end_date: longDate(addMonths(today(), 6)),
        }),
        parties: (_issuer, party) => {
          if (!party?.name) throw badRequest('Add the owner’s name and phone or email first', 'NEED_PARTY');
          return [{ label: 'Owner', name: party.name, phone: party.phone ?? null, email: party.email ?? null }, { label: 'Agent', userId: p.owner_id, name: company(P.get(p.owner_id)) }];
        },
      };
    }
    // ───────── Short-let: house rules and booking terms accepted at booking ─────────
    case 'shortlet_booking': {
      const { data: b } = await db.from('shortlet_bookings').select('*, properties(title, area, city)').eq('id', id).maybeSingle();
      if (!b) throw notFound('Booking not found');
      const P = await profiles([b.host_id, b.guest_id]);
      return {
        type, id, templateKey: 'shortlet_house_rules', label: `House rules & booking terms (${b.code})`, members: ids(b.host_id, b.guest_id), issuers: ids(b.host_id),
        values: async () => ({ ...(await shortletValues(b.property_id)), guest_name: name(P.get(b.guest_id)) || 'The Guest', check_in: longDate(b.check_in), check_out: longDate(b.check_out), guests: String(b.guests) }),
        parties: () => [{ label: 'Host', userId: b.host_id, name: company(P.get(b.host_id)) }, { label: 'Guest', userId: b.guest_id, name: name(P.get(b.guest_id)) || 'The Guest' }],
      };
    }
  }
  throw badRequest('Unknown agreement type');
}

const POLICY: Record<string, string> = {
  flexible: 'Flexible: full refund of the stay if cancelled at least 24 hours before check-in.',
  moderate: 'Moderate: full refund of the stay if cancelled at least 5 days before check-in; 50% after that.',
  strict: 'Strict: 50% refund of the stay if cancelled at least 7 days before check-in; no refund after that.',
  non_refundable: 'Non-refundable: the stay is not refunded after booking, except where the host cancels.',
};
/** The listing's details that fill the short-let template (shown to guests before they book). */
export async function shortletValues(propertyId: string): Promise<Record<string, string>> {
  const { data: p } = await db.from('properties').select('title, area, city').eq('id', propertyId).maybeSingle();
  const { data: s } = await db.from('shortlet_settings').select('check_in_time, check_out_time, house_rules, cancellation_policy, deposit_kobo').eq('property_id', propertyId).maybeSingle();
  return {
    date: longDate(today()), property_address: [p?.title, p?.area, p?.city].filter(Boolean).join(', '), check_in_time: s?.check_in_time ?? '14:00', check_out_time: s?.check_out_time ?? '12:00',
    house_rules: s?.house_rules || 'No smoking indoors. No parties or events. Quiet hours from 10pm to 7am. Only booked guests may stay overnight.',
    caution_amount: naira(s?.deposit_kobo ?? 0), cancellation_policy: POLICY[s?.cancellation_policy ?? 'moderate'] ?? '',
    utilities: 'Power and water are provided as available at the property. Please switch off appliances when you go out.',
  };
}

/** Called when a guest books: records the host's house rules and booking terms, accepted by the guest at booking. */
export async function recordShortletTerms(bookingId: string, guestId: string, meta: Record<string, unknown>) {
  try {
    const s = await loadSubject('shortlet_booking', bookingId);
    const issuer = s.issuers[0];
    if (!issuer) return;
    const tpl = await clausesFor(issuer, s.templateKey);
    const fields = await s.values(issuer);
    const clauses = fillClauses(tpl.clauses, fields);
    const now = new Date().toISOString();
    const { data: doc, error } = await db.from('agreement_documents').insert({
      subject_type: 'shortlet_booking', subject_id: bookingId, template_key: s.templateKey, issuer_id: issuer, title: tpl.title, fields, clauses,
      status: 'signed', content_hash: noticeHash(fields, clauses), sent_at: now, signed_at: now,
    }).select('id').single();
    if (error || !doc) return;
    const parties = await s.parties(issuer);
    await db.from('agreement_signers').insert(parties.map((p, i) => ({
      document_id: doc.id, position: i, label: p.label, user_id: p.userId ?? null, name: p.name, signature: p.name, signed_at: now,
      sign_meta: p.userId === guestId ? { ...meta, method: 'accepted_at_booking' } : { method: 'published_by_host' },
    })));
  } catch (err) { logger.warn({ err, bookingId }, 'Could not record short-let terms'); }
}
