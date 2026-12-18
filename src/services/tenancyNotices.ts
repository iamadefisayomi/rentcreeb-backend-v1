import { createHash } from 'crypto';
import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import { clausesFor, fillClauses, tenancyValues } from './agreementTemplates';

/**
 * Formal notices on a tenancy (migration 065): notice to quit, 7 days' notice of the owner's intention to recover
 * possession, and the tenant's notice of intention to leave. Each one is written from the issuer's own template (or
 * the standard), filled in with the tenancy's details, fingerprinted and stored, so both sides can download the exact
 * notice that was served.
 */
export type NoticeKind = 'notice_to_quit' | 'notice_recover_possession' | 'tenant_notice';
export const TENANCY_JOIN = '*, properties(id, title, address, area, state, caution_fee_kobo), units(label), landlord:profiles!tenancies_landlord_id_fkey(id, first_name, last_name), tenant:profiles!tenancies_tenant_id_fkey(id, first_name, last_name)';
export const noticeHash = (fields: unknown, clauses: unknown) => createHash('sha256').update(JSON.stringify({ fields, clauses })).digest('hex');

export const REASON_TEXT: Record<string, string> = {
  non_payment: 'You have not paid the rent due under your tenancy.', lease_violation: 'You have breached the terms of your tenancy agreement.',
  property_sold: 'The property has been sold and vacant possession is required.', end_of_term: 'Your tenancy has reached the end of its agreed term and will not be renewed.',
  mutual_agreement: 'We have agreed together that the tenancy will end.',
};

/** Writes and stores a notice. Returns it, or null if it could not be stored (before migration 065 the flow still works). */
export async function serveNotice(p: { tenancyId: string; kind: NoticeKind; issuerId: string; reason?: string | null; noticeDays?: number | null; effectiveOn?: string | null; values?: Record<string, string> }) {
  try {
    const { data: t } = await db.from('tenancies').select(TENANCY_JOIN).eq('id', p.tenancyId).maybeSingle();
    if (!t) return null;
    const tpl = await clausesFor(p.issuerId, p.kind);
    const fields = { ...tenancyValues(t), ...(p.noticeDays ? { notice_days: String(p.noticeDays) } : {}), ...(p.values ?? {}) };
    const clauses = fillClauses(tpl.clauses, fields);
    const recipient = p.kind === 'tenant_notice' ? (t as any).landlord_id : (t as any).tenant_id;
    const { data, error } = await db.from('tenancy_notices').insert({
      tenancy_id: p.tenancyId, issuer_id: p.issuerId, recipient_id: recipient ?? null, kind: p.kind, title: tpl.title, reason: p.reason ?? null,
      notice_days: p.noticeDays ?? null, effective_on: p.effectiveOn ?? null, fields, clauses, content_hash: noticeHash(fields, clauses),
    }).select().single();
    if (error) { logger.warn({ err: error, kind: p.kind }, 'Could not store tenancy notice'); return null; }
    return data;
  } catch (err) { logger.warn({ err, kind: p.kind }, 'Could not write tenancy notice'); return null; }
}
