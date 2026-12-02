import { db } from '../lib/supabase';
import { logger } from '../lib/logger';

/**
 * Artisan documents (migration 051): invoices with unique numbers (paid through the protected payment), credit notes
 * for refunds, and printable HTML quotations / invoices that browsers save as PDF. Commission is shown on the
 * artisan's copy only. All writers are best effort: a failed invoice never blocks a payment.
 */
export type Line = { item: string; amountKobo: number; kind?: string; qty?: number };
const KIND_LABEL: Record<string, string> = { labour: 'Labour', materials: 'Materials', equipment: 'Equipment rental', transport: 'Transportation', inspection: 'Inspection', other: 'Other', discount: 'Discount', tax: 'Tax' };
export const lineTotal = (lines: Line[]) => lines.reduce((s, l) => s + (l.kind === 'discount' ? -1 : 1) * Number(l.amountKobo || 0), 0);

/** Invoice for money that went into the protected payment (quote acceptance or an approved variation). */
export async function issueInvoice(o: { jobId: string; artisanId: string; customerId: string; lines: Line[]; totalKobo: number; commissionKobo: number; paidKobo: number; note?: string }) {
  try {
    const { data } = await db.from('job_invoices').insert({
      job_id: o.jobId, artisan_id: o.artisanId, customer_id: o.customerId, lines: o.lines, subtotal_kobo: o.totalKobo, commission_kobo: o.commissionKobo,
      total_kobo: o.totalKobo, paid_kobo: o.paidKobo, status: o.paidKobo >= o.totalKobo ? 'paid' : o.paidKobo > 0 ? 'partially_paid' : 'issued', note: o.note ?? null,
    }).select('id, invoice_no').single();
    return data;
  } catch (err) { logger.warn({ err, jobId: o.jobId }, 'invoice not issued'); return null; }
}
/** Credit note for a refund (cancellation or dispute outcome). */
export async function issueCreditNote(o: { jobId: string; artisanId: string; customerId: string; amountKobo: number; reason: string }) {
  if (o.amountKobo <= 0) return null;
  try {
    const { data } = await db.from('job_invoices').insert({
      job_id: o.jobId, artisan_id: o.artisanId, customer_id: o.customerId, kind: 'credit_note', lines: [{ item: o.reason, amountKobo: o.amountKobo, kind: 'other' }],
      subtotal_kobo: o.amountKobo, total_kobo: o.amountKobo, paid_kobo: o.amountKobo, status: 'paid', note: o.reason,
    }).select('id, invoice_no').single();
    return data;
  } catch (err) { logger.warn({ err, jobId: o.jobId }, 'credit note not issued'); return null; }
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const naira = (k: number) => `₦${(Number(k || 0) / 100).toLocaleString('en-NG', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
const day = (iso?: string | null) => (iso ? new Date(iso).toLocaleDateString('en-NG', { day: 'numeric', month: 'long', year: 'numeric' }) : '—');
const fullName = (p: any) => [p?.first_name, p?.last_name].filter(Boolean).join(' ') || p?.email || '—';

function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>
  :root{--ink:#242549;--soft:#585B8B;--line:#E3E6F5;--brand:#2E62FF}
  *{box-sizing:border-box}body{font:14px/1.5 -apple-system,Segoe UI,Roboto,Arial,sans-serif;color:var(--ink);margin:0;background:#F5F7FF}
  .doc{max-width:760px;margin:24px auto;background:#fff;border:1px solid var(--line);border-radius:14px;padding:32px}
  header{display:flex;justify-content:space-between;gap:16px;border-bottom:2px solid var(--brand);padding-bottom:16px;margin-bottom:20px}
  h1{font-size:20px;margin:0}h2{font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:var(--soft);margin:22px 0 8px}
  .brand{color:var(--brand);font-weight:700;font-size:18px}.muted{color:var(--soft);font-size:12px}
  .grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}table{width:100%;border-collapse:collapse}
  td,th{padding:8px 0;border-bottom:1px solid var(--line);text-align:left}td.r,th.r{text-align:right}
  .total td{font-weight:700;font-size:16px;border-bottom:0}.badge{display:inline-block;padding:2px 10px;border-radius:99px;background:#EAF0FF;color:var(--brand);font-size:12px;font-weight:600}
  .print{display:block;margin:0 auto 24px;padding:10px 18px;border:0;border-radius:10px;background:var(--brand);color:#fff;font-weight:600;cursor:pointer}
  @media print{body{background:#fff}.doc{border:0;margin:0}.print{display:none}}
</style></head><body><div class="doc">${body}</div><button class="print" onclick="window.print()">Save as PDF / Print</button></body></html>`;
}

function linesTable(lines: Line[], totalKobo: number) {
  const rows = lines.map((l) => `<tr><td>${esc(l.item)}<div class="muted">${esc(KIND_LABEL[l.kind ?? 'labour'] ?? '')}</div></td><td class="r">${l.kind === 'discount' ? '−' : ''}${naira(l.amountKobo)}</td></tr>`).join('');
  return `<table><thead><tr><th>Description</th><th class="r">Amount</th></tr></thead><tbody>${rows || '<tr><td>Work as quoted</td><td class="r">' + naira(totalKobo) + '</td></tr>'}</tbody>
  <tfoot><tr class="total"><td>Total</td><td class="r">${naira(totalKobo)}</td></tr></tfoot></table>`;
}

/** Printable quotation (artisan or customer). */
export function quoteHtml(q: any, job: any, artisan: any, ap: any) {
  const lines: Line[] = q.breakdown ?? [];
  const ms = (q.milestones ?? []).map((m: any) => `<li>${esc(m.label)}: ${esc(m.pct)}%</li>`).join('');
  return page(`Quotation – ${job.title}`, `
  <header><div><div class="brand">RentCreeb</div><div class="muted">Service quotation</div></div><div style="text-align:right"><h1>${esc(ap?.business_name || fullName(artisan))}</h1>
  <div class="muted">Quote ref ${esc(String(q.id).slice(0, 8).toUpperCase())} · ${day(q.created_at)}</div><span class="badge">${esc(q.status === 'accepted' ? 'Accepted' : q.status === 'draft' ? 'Draft' : 'Awaiting approval')}</span></div></header>
  <div class="grid"><div><h2>Job</h2><b>${esc(job.title)}</b><div class="muted">${esc(job.area ?? job.properties?.area ?? '')}</div></div>
  <div><h2>Terms</h2><div>Estimated: ${esc(q.eta ? String(q.eta).replace(/_/g, ' ') : '—')}</div><div>Valid until: ${day(q.valid_until)}</div>
  ${q.deposit_pct ? `<div>Deposit: ${esc(q.deposit_pct)}%</div>` : ''}<div>Workmanship warranty: ${q.warranty_days ? `${esc(q.warranty_days)} days` : 'none'}</div></div></div>
  <h2>Breakdown</h2>${linesTable(lines, Number(q.amount_kobo))}
  ${q.scope ? `<h2>Scope of work</h2><p>${esc(q.scope)}</p>` : ''}${q.exclusions ? `<h2>Not included</h2><p>${esc(q.exclusions)}</p>` : ''}
  ${ms ? `<h2>Payment milestones</h2><ul>${ms}</ul>` : ''}${q.warranty_terms ? `<h2>Warranty terms</h2><p>${esc(q.warranty_terms)}</p>` : ''}
  ${q.terms ? `<h2>Terms and conditions</h2><p>${esc(q.terms)}</p>` : ''}
  <p class="muted" style="margin-top:24px">Payment goes through RentCreeb's protected payment and is released to the artisan when the customer confirms the work. Any extra work needs the customer's approval in the app before it is charged. The warranty is provided by ${esc(ap?.account_type === 'business' ? 'the artisan business' : 'the artisan')}, not by RentCreeb.</p>`);
}

/** Printable invoice / receipt / credit note. `forArtisan` adds the commission and net lines. */
export function invoiceHtml(inv: any, job: any, artisan: any, customer: any, ap: any, forArtisan: boolean) {
  const credit = inv.kind === 'credit_note';
  const net = Number(inv.total_kobo) - Number(inv.commission_kobo ?? 0);
  return page(`${credit ? 'Credit note' : 'Invoice'} ${inv.invoice_no}`, `
  <header><div><div class="brand">RentCreeb</div><div class="muted">${credit ? 'Credit note' : inv.status === 'paid' ? 'Invoice and receipt' : 'Invoice'}</div></div>
  <div style="text-align:right"><h1>${esc(inv.invoice_no)}</h1><div class="muted">Issued ${day(inv.issued_at)}</div><span class="badge">${esc(credit ? 'Refunded' : inv.status === 'paid' ? 'Paid' : inv.status === 'partially_paid' ? 'Part paid' : 'Due')}</span></div></header>
  <div class="grid"><div><h2>From</h2><b>${esc(ap?.business_name || fullName(artisan))}</b>${ap?.business_reg_no ? `<div class="muted">Reg. ${esc(ap.business_reg_no)}</div>` : ''}</div>
  <div><h2>To</h2><b>${esc(fullName(customer))}</b><div class="muted">${esc(job.title)}</div></div></div>
  <h2>Items</h2>${linesTable(inv.lines ?? [], Number(inv.total_kobo))}
  <table style="margin-top:8px"><tr><td>Paid</td><td class="r">${naira(inv.paid_kobo)}</td></tr><tr><td>Balance</td><td class="r">${naira(Math.max(0, Number(inv.total_kobo) - Number(inv.paid_kobo)))}</td></tr>
  ${forArtisan && !credit ? `<tr><td>RentCreeb commission (labour only)</td><td class="r">−${naira(inv.commission_kobo)}</td></tr><tr class="total"><td>Your earnings</td><td class="r">${naira(net)}</td></tr>` : ''}</table>
  ${inv.note ? `<p class="muted">${esc(inv.note)}</p>` : ''}
  <p class="muted" style="margin-top:24px">Paid through RentCreeb's protected payment. Keep this for your records.</p>`);
}
