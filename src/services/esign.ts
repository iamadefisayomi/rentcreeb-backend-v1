import { db } from '../lib/supabase';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { fullName } from '../lib/common';
import { logger } from '../lib/logger';
import { notify } from './notify';
import { appConnection } from '../lib/zohoAuth';
import { agreementPdf, recallSignature, sendForSignature, signStatus, signedPdf, type Signer } from '../lib/zohoSign';

/**
 * Optional legally binding e-signature through Zoho Sign (migration 072), next to the in-app signing which stays.
 * Subjects: tenancy agreements (lease_agreements) and agreement documents (065: management agreements, offer
 * letters, reservations…). Only the issuer sends; every party can see the status and download the signed copy.
 */
export type SubjectType = 'lease' | 'agreement_doc';
type Subject = { title: string; clauses: { heading: string; body: string }[]; issuerId: string; partyIds: string[]; signers: Signer[] };

const emails = async (ids: string[]) => {
  const { data } = ids.length ? await db.from('profiles').select('id, email, first_name, last_name').in('id', ids) : { data: [] as any[] };
  return new Map((data ?? []).map((p: any) => [p.id, p]));
};

async function load(type: SubjectType, id: string): Promise<Subject> {
  if (type === 'lease') {
    const { data: l } = await db.from('lease_agreements').select('*').eq('id', id).maybeSingle();
    if (!l) throw notFound('Agreement not found');
    const p = await emails([l.landlord_id, l.tenant_id].filter(Boolean));
    const who = (uid: string, label: string, fallback: string) => ({ label, name: fullName(p.get(uid) ?? {}) || fallback, email: p.get(uid)?.email ?? '' });
    return {
      title: l.title ?? 'Tenancy agreement', clauses: l.clauses ?? [], issuerId: l.landlord_id, partyIds: [l.landlord_id, l.tenant_id].filter(Boolean),
      signers: [who(l.landlord_id, 'Landlord', l.fields?.landlordName ?? 'Landlord'), ...(l.tenant_id ? [who(l.tenant_id, 'Tenant', l.fields?.tenantName ?? 'Tenant')] : [])],
    };
  }
  const { data: d, error } = await db.from('agreement_documents').select('*, agreement_signers(*)').eq('id', id).maybeSingle();
  if (error || !d) throw notFound('Agreement not found');
  const rows = ((d as any).agreement_signers ?? []).sort((a: any, b: any) => a.position - b.position);
  const p = await emails(rows.map((s: any) => s.user_id).filter(Boolean));
  return {
    title: d.title, clauses: d.clauses ?? [], issuerId: d.issuer_id, partyIds: [d.issuer_id, ...rows.map((s: any) => s.user_id).filter(Boolean)],
    signers: rows.map((s: any) => ({ label: s.label, name: s.name, email: s.email || p.get(s.user_id)?.email || '' })),
  };
}

async function latest(type: SubjectType, id: string) {
  const { data } = await db.from('esign_requests').select('*').eq('subject_type', type).eq('subject_id', id).order('created_at', { ascending: false }).limit(1).maybeSingle();
  return data as any;
}

const view = (r: any) => r && ({ id: r.id, status: r.status, signers: (r.signers ?? []).map((s: any) => ({ label: s.label, name: s.name })), sentAt: r.created_at, completedAt: r.completed_at });

export async function esignStatus(type: SubjectType, id: string, uid: string) {
  const s = await load(type, id);
  if (!s.partyIds.includes(uid)) throw notFound('Agreement not found');
  const available = (await appConnection('zoho_sign').catch(() => null))?.connected ?? false;
  return { request: view(await latest(type, id)), canSend: available && s.issuerId === uid, available };
}

export async function esignSend(type: SubjectType, id: string, uid: string) {
  const s = await load(type, id);
  if (s.issuerId !== uid) throw forbidden('Only the person who prepared the agreement can send it for e-signature');
  if (!s.clauses.length) throw badRequest('This agreement has no wording yet');
  const missing = s.signers.filter((x) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x.email));
  if (missing.length) throw badRequest(`Zoho Sign needs an email address for every signer. Missing: ${missing.map((x) => x.label).join(', ')}.`, 'SIGNER_EMAIL_MISSING');
  const open = await latest(type, id);
  if (open?.status === 'sent') throw conflict('This agreement is already out for e-signature. Recall it first to send again.');
  if (open?.status === 'completed') throw conflict('This agreement is already signed through Zoho Sign.');
  const { pdf, pages } = await agreementPdf({ title: s.title, clauses: s.clauses, signers: s.signers });
  const requestId = await sendForSignature({ title: s.title, pdf, pages, signers: s.signers });
  const { data, error } = await db.from('esign_requests').insert({ subject_type: type, subject_id: id, provider_request_id: requestId, title: s.title, signers: s.signers, created_by: uid }).select('*').single();
  if (error) {
    await recallSignature(requestId).catch(() => undefined);
    throw new Error(/esign_requests/.test(error.message) ? 'Run migration 072_zoho_sign_books.sql first' : error.message);
  }
  for (const p of s.partyIds) if (p !== uid) void notify(p, 'lease_agreement', 'Agreement sent for e-signature', `${s.title}: Zoho Sign has emailed you a link to sign it.`, { esign: true });
  return view(data);
}

export async function esignRecall(type: SubjectType, id: string, uid: string) {
  const s = await load(type, id);
  if (s.issuerId !== uid) throw forbidden();
  const r = await latest(type, id);
  if (r?.status !== 'sent') throw badRequest('Nothing is out for e-signature');
  await recallSignature(r.provider_request_id);
  await db.from('esign_requests').update({ status: 'recalled', updated_at: new Date().toISOString() }).eq('id', r.id);
}

export async function esignSignedPdf(type: SubjectType, id: string, uid: string) {
  const s = await load(type, id);
  if (!s.partyIds.includes(uid)) throw notFound('Agreement not found');
  const r = await latest(type, id);
  if (r?.status !== 'completed') throw badRequest('The e-signed copy is ready once everyone has signed');
  return { pdf: await signedPdf(r.provider_request_id), title: s.title };
}

/** Scheduler: checks open requests with Zoho (every 15 minutes) and tells the parties when one is signed. */
export async function pollEsign() {
  const { data, error } = await db.from('esign_requests').select('*').eq('status', 'sent').order('last_checked_at', { ascending: true, nullsFirst: true }).limit(40);
  if (error) return; // before migration 072
  for (const r of data ?? []) {
    try {
      const st = await signStatus(r.provider_request_id);
      const now = new Date().toISOString();
      await db.from('esign_requests').update({ status: st, last_checked_at: now, updated_at: now, ...(st === 'completed' ? { completed_at: now } : {}) }).eq('id', r.id).eq('status', 'sent');
      if (st !== 'sent') {
        const s = await load(r.subject_type, r.subject_id).catch(() => null);
        const msg = st === 'completed' ? `${r.title} is signed by everyone. Download the signed copy from the agreement.` : `${r.title} was ${st} in Zoho Sign.`;
        for (const p of s?.partyIds ?? []) void notify(p, 'lease_agreement', st === 'completed' ? 'Agreement e-signed ✅' : 'E-signature stopped', msg, { esign: true });
      }
    } catch (err) {
      logger.warn({ err, id: r.id }, 'esign status check failed');
      await db.from('esign_requests').update({ last_checked_at: new Date().toISOString() }).eq('id', r.id);
    }
  }
}
