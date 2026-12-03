import { randomBytes } from 'node:crypto';
import { db } from '../lib/supabase';
import { env } from '../config/env';
import { heldRoles } from './teams';

/**
 * Quotes and invoices for business roles (migration 057). Documents only: nothing here moves money. Totals are always
 * computed on the server from the lines, so a client can never be shown numbers that don't add up.
 */
export const DOC_ROLES = ['landlord', 'estate_manager', 'agent', 'developer', 'artisan'];
export const canIssue = (user: any) => heldRoles(user).some((r) => DOC_ROLES.includes(r));
export type DocLine = { description: string; qty: number; unitKobo: number };

/** Subtotal, VAT and total in kobo (discount comes off before VAT). */
export function totals(lines: DocLine[], discountKobo: number, vatPct: number) {
  const subtotal = lines.reduce((s, l) => s + Math.round(Number(l.qty) * Number(l.unitKobo)), 0);
  const discount = Math.min(Math.max(0, Math.round(discountKobo || 0)), subtotal);
  const vat = Math.round(((subtotal - discount) * Math.max(0, Math.min(100, Number(vatPct) || 0))) / 100);
  return { subtotal_kobo: subtotal, discount_kobo: discount, vat_kobo: vat, total_kobo: subtotal - discount + vat };
}

/** Next number for this issuer and kind: QT-0001, INV-0001 … (the unique index catches races; callers retry). */
export async function nextNumber(issuerId: string, kind: 'quote' | 'invoice') {
  const prefix = kind === 'quote' ? 'QT' : 'INV';
  const { data } = await db.from('biz_documents').select('number').eq('issuer_id', issuerId).eq('kind', kind).order('created_at', { ascending: false }).limit(50);
  const max = (data ?? []).reduce((m: number, r: any) => Math.max(m, Number(String(r.number).split('-').pop()) || 0), 0);
  return `${prefix}-${String(max + 1).padStart(4, '0')}`;
}
export const newToken = () => randomBytes(18).toString('base64url');
export const shareLink = (token: string) => `${env.WEB_BASE_URL}/d/${token}`;

/** What the client may see (no internal ids or the issuer's private notes beyond what's printed). */
export function publicView(d: any, issuer: any) {
  return {
    kind: d.kind, number: d.number, status: d.status, issueDate: d.issue_date, dueDate: d.due_date, validUntil: d.valid_until,
    from: { name: d.business_name || [issuer?.first_name, issuer?.last_name].filter(Boolean).join(' ') || 'RentCreeb user', email: issuer?.email ?? null, phone: issuer?.phone ?? null, verified: !!issuer?.nin_verified },
    to: { name: d.client_name, email: d.client_email, phone: d.client_phone, address: d.client_address },
    lines: d.lines ?? [], subtotalKobo: Number(d.subtotal_kobo), discountKobo: Number(d.discount_kobo), vatPct: Number(d.vat_pct), vatKobo: Number(d.vat_kobo),
    totalKobo: Number(d.total_kobo), paidKobo: Number(d.paid_kobo), balanceKobo: Math.max(0, Number(d.total_kobo) - Number(d.paid_kobo)),
    notes: d.notes, terms: d.terms, decidedAt: d.decided_at, decidedBy: d.decided_by_name, paidAt: d.paid_at,
    canRespond: d.kind === 'quote' && d.status === 'sent' && !(d.valid_until && d.valid_until < new Date().toISOString().slice(0, 10)),
    expired: d.kind === 'quote' && !!d.valid_until && d.valid_until < new Date().toISOString().slice(0, 10) && d.status === 'sent',
  };
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const naira = (k: number) => `₦${(Number(k || 0) / 100).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (d?: string | null) => (d ? new Date(`${String(d).slice(0, 10)}T12:00:00`).toLocaleDateString('en-NG', { day: 'numeric', month: 'long', year: 'numeric' }) : '—');
const STATUS: Record<string, string> = { draft: 'Draft', sent: 'Sent', accepted: 'Accepted', declined: 'Declined', partially_paid: 'Part paid', paid: 'Paid', void: 'Void' };

/** Printable page (browsers save it as PDF). */
export function docHtml(v: ReturnType<typeof publicView>) {
  const title = `${v.kind === 'quote' ? 'Quotation' : 'Invoice'} ${v.number}`;
  const rows = v.lines.map((l: any) => `<tr><td>${esc(l.description)}</td><td class="r">${esc(l.qty)}</td><td class="r">${naira(l.unitKobo)}</td><td class="r">${naira(Math.round(l.qty * l.unitKobo))}</td></tr>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>:root{--ink:#242549;--soft:#585B8B;--line:#E3E6F5;--brand:#2E62FF}*{box-sizing:border-box}body{font:14px/1.5 -apple-system,Segoe UI,Roboto,Arial,sans-serif;color:var(--ink);margin:0;background:#F5F7FF}
.doc{max-width:780px;margin:24px auto;background:#fff;border:1px solid var(--line);border-radius:14px;padding:32px}header{display:flex;justify-content:space-between;gap:16px;border-bottom:2px solid var(--brand);padding-bottom:16px;margin-bottom:20px}
h1{font-size:22px;margin:0}h2{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--soft);margin:20px 0 6px}.muted{color:var(--soft);font-size:12px}.grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}
table{width:100%;border-collapse:collapse}td,th{padding:8px 4px;border-bottom:1px solid var(--line);text-align:left}td.r,th.r{text-align:right}.sum td{border-bottom:0;padding:4px}.total td{font-weight:700;font-size:16px;border-top:2px solid var(--ink)}
.badge{display:inline-block;padding:2px 10px;border-radius:99px;background:#EAF0FF;color:var(--brand);font-size:12px;font-weight:600}.print{display:block;margin:0 auto 24px;padding:10px 18px;border:0;border-radius:10px;background:var(--brand);color:#fff;font-weight:600;cursor:pointer}
@media print{body{background:#fff}.doc{border:0;margin:0}.print{display:none}}</style></head><body><div class="doc">
<header><div><h1>${esc(v.from.name)}</h1><div class="muted">${[v.from.email, v.from.phone].filter(Boolean).map(esc).join(' · ')}${v.from.verified ? ' · Identity verified on RentCreeb' : ''}</div></div>
<div style="text-align:right"><div style="font-size:18px;font-weight:700">${v.kind === 'quote' ? 'QUOTATION' : 'INVOICE'}</div><div>${esc(v.number)}</div><span class="badge">${esc(STATUS[v.status] ?? v.status)}</span></div></header>
<div class="grid"><div><h2>${v.kind === 'quote' ? 'Prepared for' : 'Bill to'}</h2><div><b>${esc(v.to.name)}</b></div><div class="muted">${[v.to.email, v.to.phone, v.to.address].filter(Boolean).map(esc).join('<br/>')}</div></div>
<div><h2>Details</h2><div>Date: ${day(v.issueDate)}</div>${v.kind === 'invoice' && v.dueDate ? `<div>Due: ${day(v.dueDate)}</div>` : ''}${v.kind === 'quote' && v.validUntil ? `<div>Valid until: ${day(v.validUntil)}</div>` : ''}</div></div>
<h2>Items</h2><table><thead><tr><th>Description</th><th class="r">Qty</th><th class="r">Unit price</th><th class="r">Amount</th></tr></thead><tbody>${rows}</tbody></table>
<table style="max-width:320px;margin-left:auto;margin-top:8px"><tbody>
<tr class="sum"><td>Subtotal</td><td class="r">${naira(v.subtotalKobo)}</td></tr>${v.discountKobo ? `<tr class="sum"><td>Discount</td><td class="r">−${naira(v.discountKobo)}</td></tr>` : ''}
${v.vatPct ? `<tr class="sum"><td>VAT (${esc(v.vatPct)}%)</td><td class="r">${naira(v.vatKobo)}</td></tr>` : ''}<tr class="sum total"><td>Total</td><td class="r">${naira(v.totalKobo)}</td></tr>
${v.paidKobo ? `<tr class="sum"><td>Paid</td><td class="r">${naira(v.paidKobo)}</td></tr><tr class="sum"><td><b>Balance</b></td><td class="r"><b>${naira(v.balanceKobo)}</b></td></tr>` : ''}</tbody></table>
${v.notes ? `<h2>Notes</h2><div style="white-space:pre-wrap">${esc(v.notes)}</div>` : ''}${v.terms ? `<h2>Terms</h2><div style="white-space:pre-wrap" class="muted">${esc(v.terms)}</div>` : ''}
${v.decidedAt ? `<h2>Client response</h2><div>${esc(STATUS[v.status])} by ${esc(v.decidedBy ?? 'the client')} on ${day(v.decidedAt)}</div>` : ''}
<p class="muted" style="margin-top:28px">Issued through RentCreeb. Payment is arranged directly with ${esc(v.from.name)}; RentCreeb does not collect payment for this document.</p>
</div><button class="print" onclick="window.print()">Save as PDF / Print</button></body></html>`;
}
