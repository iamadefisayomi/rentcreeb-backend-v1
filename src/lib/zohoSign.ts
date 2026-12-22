import PDFDocument from 'pdfkit';
import { HttpError } from './errors';
import { logger } from './logger';
import { appToken } from './zohoAuth';

/**
 * Zoho Sign (https://www.zoho.com/sign/api/): create a request from a PDF, place one signature field per signer on
 * the signature page we add, submit; then read its status, download the signed PDF (with Zoho's completion
 * certificate) or recall it. US data centre: sign.zoho.com (ZOHO_SIGN_API_URL overrides).
 */
const API = () => (process.env.ZOHO_SIGN_API_URL?.trim() || 'https://sign.zoho.com/api/v1').replace(/\/+$/, '');

export type SignClause = { heading: string; body: string };
export type Signer = { label: string; name: string; email: string };

/** Where each signer's box sits on the signature page (A4 points, origin top left: Zoho uses the same). */
const BOX = (i: number) => ({ x: 60, y: 150 + i * 120, w: 220, h: 50 });

/** The agreement as a PDF, with a final page holding a signature box per signer. */
export function agreementPdf(o: { title: string; clauses: SignClause[]; signers: Signer[]; note?: string }): Promise<{ pdf: Buffer; pages: number }> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50, size: 'A4', bufferPages: true });
    const chunks: Buffer[] = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('error', reject);
    const t = (s: string) => s.replace(/₦\s?/g, 'NGN ');
    doc.fontSize(20).fillColor('#2E62FF').text('RentCreeb').fillColor('#000');
    doc.moveDown(0.5).fontSize(16).text(t(o.title), { align: 'center' }).moveDown(1);
    o.clauses.forEach((c, i) => {
      doc.fontSize(11.5).text(t(`${i + 1}. ${c.heading}`)).moveDown(0.2);
      doc.fontSize(10.5).text(t(c.body), { align: 'justify' }).moveDown(0.7);
    });
    doc.addPage();
    doc.fontSize(14).text('Signatures', 60, 70);
    doc.fontSize(9).fillColor('#666').text(o.note ?? 'Signed electronically through Zoho Sign. The completion certificate is attached to the signed copy.', 60, 95, { width: 470 }).fillColor('#000');
    o.signers.forEach((s, i) => {
      const b = BOX(i);
      doc.fontSize(10).text(`${s.label}: ${t(s.name)}`, b.x, b.y - 16);
      doc.rect(b.x, b.y, b.w, b.h).strokeColor('#999').stroke();
    });
    const pages = doc.bufferedPageRange().count;
    doc.end();
    doc.on('end', () => resolve({ pdf: Buffer.concat(chunks), pages }));
  });
}

async function call(path: string, init: RequestInit = {}) {
  const res = await fetch(`${API()}${path}`, { ...init, headers: { Authorization: `Zoho-oauthtoken ${await appToken('zoho_sign')}`, ...(init.headers ?? {}) }, signal: AbortSignal.timeout(30_000) });
  if ((res.headers.get('content-type') ?? '').includes('application/pdf') || (res.headers.get('content-type') ?? '').includes('zip')) return res;
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok || (j.status && j.status !== 'success')) {
    logger.error({ status: res.status, code: j.code, msg: j.message }, 'zoho sign call failed');
    throw new HttpError(502, `Zoho Sign: ${j.message ?? `error ${res.status}`}`, 'ZOHO_SIGN_ERROR');
  }
  return j;
}

/** Sends the PDF for signature, signers in order. Returns Zoho's request id. */
export async function sendForSignature(o: { title: string; pdf: Buffer; pages: number; signers: Signer[]; notes?: string }) {
  const fd = new FormData();
  fd.append('file', new Blob([new Uint8Array(o.pdf)], { type: 'application/pdf' }), `${o.title.replace(/[^\w -]/g, '').slice(0, 60) || 'agreement'}.pdf`);
  fd.append('data', JSON.stringify({
    requests: {
      request_name: o.title.slice(0, 100), is_sequential: true, expiration_days: 14, email_reminders: true, reminder_period: 3,
      notes: (o.notes ?? 'Please read and sign this agreement from RentCreeb.').slice(0, 500),
      actions: o.signers.map((s, i) => ({ action_type: 'SIGN', recipient_name: s.name.slice(0, 100), recipient_email: s.email, signing_order: i, verify_recipient: false, private_notes: `${s.label} on RentCreeb` })),
    },
  }));
  const created = await call('/requests', { method: 'POST', body: fd });
  const req = created.requests ?? {};
  const docId = req.document_ids?.[0]?.document_id;
  if (!req.request_id || !docId) throw new HttpError(502, 'Zoho Sign created no document.', 'ZOHO_SIGN_ERROR');
  const lastPage = o.pages - 1; // pages count from 0
  const actions = (req.actions ?? []).map((a: any, i: number) => {
    const b = BOX(i);
    return {
      action_id: a.action_id, action_type: 'SIGN',
      fields: [{ field_type_name: 'Signature', field_name: 'Signature', field_label: 'Signature', document_id: docId, action_id: a.action_id, page_no: lastPage, is_mandatory: true, x_coord: b.x, y_coord: b.y, abs_width: b.w, abs_height: b.h }],
    };
  });
  try {
    await call(`/requests/${req.request_id}/submit`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ data: JSON.stringify({ requests: { actions } }) }) });
  } catch (err) {
    await call(`/requests/${req.request_id}/recall`, { method: 'POST' }).catch(() => undefined); // don't leave it half sent
    throw err;
  }
  return String(req.request_id);
}

/** Zoho's request status, mapped to ours. */
export async function signStatus(requestId: string): Promise<'sent' | 'completed' | 'declined' | 'expired' | 'recalled'> {
  const j = await call(`/requests/${encodeURIComponent(requestId)}`);
  const s = String(j.requests?.request_status ?? '').toLowerCase();
  if (s === 'completed') return 'completed';
  if (s === 'declined' || s === 'rejected') return 'declined';
  if (s === 'expired') return 'expired';
  if (s === 'recalled') return 'recalled';
  return 'sent';
}

/** The signed PDF with the completion certificate merged in. */
export async function signedPdf(requestId: string) {
  const res = (await call(`/requests/${encodeURIComponent(requestId)}/pdf?with_coc=true&merge=true`)) as Response;
  return Buffer.from(await res.arrayBuffer());
}

export const recallSignature = (requestId: string) => call(`/requests/${encodeURIComponent(requestId)}/recall`, { method: 'POST' });
