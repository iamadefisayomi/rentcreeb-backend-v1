import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { db } from '../lib/supabase';
import { env } from '../config/env';

/**
 * Accounting (migration 055). A double-entry journal derived from what actually happened on RentCreeb (rent,
 * other income, expenses, management fees, commissions, artisan job payouts, developer buyer payments and costs,
 * wallet withdrawals) plus manual journals. Every entry balances. Exports use the person's own account codes when
 * mapped. Nothing here moves money.
 */
export type Line = { account: string; debitKobo: number; creditKobo: number; propertyId?: string | null; projectId?: string | null };
export type Entry = { id: string; date: string; memo: string; source: string; lines: Line[] };

export const ACCOUNTS: Record<string, { name: string; type: 'asset' | 'liability' | 'equity' | 'income' | 'expense'; code: string }> = {
  'asset:wallet': { name: 'RentCreeb wallet', type: 'asset', code: '1010' }, 'asset:bank': { name: 'Bank (direct receipts and payments)', type: 'asset', code: '1000' },
  'asset:improvements': { name: 'Property improvements (capital)', type: 'asset', code: '1500' },
  'liability:loans': { name: 'Loans and mortgages', type: 'liability', code: '2300' }, 'liability:customer_advances': { name: 'Customer advances (off-plan sales)', type: 'liability', code: '2400' },
  'equity:owner': { name: 'Owner’s capital', type: 'equity', code: '3000' },
  'income:rent': { name: 'Rental income', type: 'income', code: '4000' }, 'income:service_charge': { name: 'Service charge income', type: 'income', code: '4010' },
  'income:parking': { name: 'Parking income', type: 'income', code: '4020' }, 'income:shortlet': { name: 'Shortlet income', type: 'income', code: '4030' },
  'income:other': { name: 'Other property income', type: 'income', code: '4090' }, 'income:management_fees': { name: 'Management fees', type: 'income', code: '4100' },
  'income:commission': { name: 'Agency commission', type: 'income', code: '4200' }, 'income:jobs': { name: 'Artisan job income', type: 'income', code: '4300' },
  'income:property_sales': { name: 'Property sales', type: 'income', code: '4400' }, 'income:inspection_fees': { name: 'Inspection fees', type: 'income', code: '4500' },
  'expense:maintenance': { name: 'Maintenance', type: 'expense', code: '5000' }, 'expense:repairs': { name: 'Repairs', type: 'expense', code: '5010' }, 'expense:cleaning': { name: 'Cleaning', type: 'expense', code: '5020' },
  'expense:security': { name: 'Security', type: 'expense', code: '5030' }, 'expense:utilities': { name: 'Utilities', type: 'expense', code: '5040' }, 'expense:management_fee': { name: 'Management fees paid', type: 'expense', code: '5050' },
  'expense:agent_commission': { name: 'Agent commission paid', type: 'expense', code: '5060' }, 'expense:insurance': { name: 'Insurance', type: 'expense', code: '5070' }, 'expense:tax': { name: 'Taxes and statutory charges', type: 'expense', code: '5080' },
  'expense:legal': { name: 'Legal and professional', type: 'expense', code: '5090' }, 'expense:marketing': { name: 'Marketing', type: 'expense', code: '5100' }, 'expense:other': { name: 'Other expenses', type: 'expense', code: '5900' },
  'expense:dev_land': { name: 'Land acquisition', type: 'expense', code: '6000' }, 'expense:dev_construction': { name: 'Construction', type: 'expense', code: '6010' },
  'expense:dev_materials': { name: 'Materials', type: 'expense', code: '6020' }, 'expense:dev_labour': { name: 'Labour', type: 'expense', code: '6030' }, 'expense:dev_professional': { name: 'Professional fees', type: 'expense', code: '6040' },
  'expense:dev_approvals': { name: 'Approvals', type: 'expense', code: '6050' }, 'expense:dev_infrastructure': { name: 'Infrastructure', type: 'expense', code: '6060' }, 'expense:dev_marketing': { name: 'Project marketing', type: 'expense', code: '6070' },
  'expense:dev_commission': { name: 'Sales commission', type: 'expense', code: '6080' }, 'expense:dev_legal': { name: 'Project legal', type: 'expense', code: '6090' }, 'expense:dev_admin': { name: 'Project admin', type: 'expense', code: '6100' },
  'expense:dev_financing': { name: 'Project financing costs', type: 'expense', code: '6110' }, 'expense:dev_other': { name: 'Other project costs', type: 'expense', code: '6900' },
  'expense:sms': { name: 'SMS campaigns', type: 'expense', code: '5110' }, 'expense:platform': { name: 'RentCreeb fees and subscriptions', type: 'expense', code: '5120' },
};
const acct = (k: string) => (ACCOUNTS[k] ? k : k.startsWith('income:') ? 'income:other' : k.startsWith('expense:dev_') ? 'expense:dev_other' : 'expense:other');
const pair = (dr: string, cr: string, amount: number, extra: Partial<Line> = {}): Line[] => [{ account: acct(dr), debitKobo: amount, creditKobo: 0, ...extra }, { account: acct(cr), debitKobo: 0, creditKobo: amount, ...extra }];
const soft = async <T>(p: PromiseLike<{ data: T | null; error?: any }>, fb: T): Promise<T> => { try { const x = await p; return (x.error ? fb : x.data ?? fb) as T; } catch { return fb; } };

/** The journal for one person between two dates (inclusive). */
export async function journal(userId: string, from: string, to: string): Promise<Entry[]> {
  const toEnd = `${to}T23:59:59.999Z`;
  const out: Entry[] = [];
  const [props, projects] = await Promise.all([
    soft(db.from('properties').select('id').eq('owner_id', userId), [] as any[]),
    soft(db.from('dev_projects').select('id, name').eq('developer_id', userId), [] as any[]),
  ]);
  const pids = props.map((p: any) => p.id);
  // Rent on the person's own properties.
  if (pids.length) {
    const ts = await soft(db.from('tenancies').select('id, property_id').in('property_id', pids), [] as any[]);
    const tids = ts.map((t: any) => t.id);
    const rps = tids.length ? await soft(db.from('rent_payments').select('id, tenancy_id, amount_kobo, paid_at, method, confirmation, manager_fee_kobo').in('tenancy_id', tids).eq('status', 'paid').gte('paid_at', from).lte('paid_at', toEnd), [] as any[]) : [];
    for (const r of rps) {
      if (r.confirmation === 'disputed') continue;
      const prop = ts.find((t: any) => t.id === r.tenancy_id)?.property_id ?? null;
      const gross = Number(r.amount_kobo); const fee = Number(r.manager_fee_kobo ?? 0);
      const viaRc = ['paystack', 'rentsave'].includes(r.method);
      const lines: Line[] = [{ account: viaRc ? 'asset:wallet' : 'asset:bank', debitKobo: gross - fee, creditKobo: 0, propertyId: prop }];
      if (fee) lines.push({ account: 'expense:management_fee', debitKobo: fee, creditKobo: 0, propertyId: prop });
      lines.push({ account: 'income:rent', debitKobo: 0, creditKobo: gross, propertyId: prop });
      out.push({ id: `rent:${r.id}`, date: String(r.paid_at).slice(0, 10), memo: `Rent${viaRc ? ' (RentCreeb)' : ` (${r.method})`}${r.confirmation === 'unconfirmed' ? ' – not yet confirmed by tenant' : ''}`, source: 'rent', lines });
    }
    const inc = await soft(db.from('property_income').select('id, property_id, kind, amount_kobo, received_on, note').in('property_id', pids).gte('received_on', from).lte('received_on', to), [] as any[]);
    for (const x of inc) { const a = Number(x.amount_kobo); out.push({ id: `income:${x.id}`, date: x.received_on, memo: x.note ?? `${x.kind} income`, source: 'income', lines: a >= 0 ? pair('asset:bank', `income:${x.kind}`, a, { propertyId: x.property_id }) : pair(`income:${x.kind}`, 'asset:bank', -a, { propertyId: x.property_id }) }); }
    const ex = await soft(db.from('property_expenses').select('id, property_id, category, classification, amount_kobo, incurred_on, description, vendor').in('property_id', pids).in('status', ['recorded', 'approved']).gte('incurred_on', from).lte('incurred_on', to), [] as any[]);
    for (const e of ex) {
      const dr = e.classification === 'capital' ? 'asset:improvements' : e.classification === 'financing' ? 'liability:loans' : `expense:${e.category}`;
      out.push({ id: `expense:${e.id}`, date: e.incurred_on, memo: [e.description, e.vendor].filter(Boolean).join(' · ') || e.category, source: 'expense', lines: pair(dr, 'asset:bank', Number(e.amount_kobo), { propertyId: e.property_id }) });
    }
  }
  // Wallet-based earnings (net of RentCreeb's fees): management fees, commissions, job and inspection payouts, shortlet
  // payouts, SMS spend and withdrawals. Developer reservation releases are skipped: buyer payments below already count them.
  const wt = await soft(db.from('wallet_transactions').select('id, direction, amount_kobo, kind, description, reference, created_at').eq('user_id', userId)
    .in('kind', ['management_fee', 'escrow_release', 'shortlet_payout', 'sms_campaign', 'sms_refund', 'withdrawal', 'withdrawal_reversal']).gte('created_at', from).lte('created_at', toEnd), [] as any[]);
  const escIds = wt.filter((w: any) => String(w.reference ?? '').startsWith('escrow:')).map((w: any) => String(w.reference).slice(7));
  const escKinds = new Map<string, string>((escIds.length ? await soft(db.from('escrows').select('id, kind').in('id', escIds), [] as any[]) : []).map((e: any) => [e.id, e.kind]));
  for (const w of wt) {
    const a = Number(w.amount_kobo); const d = String(w.created_at).slice(0, 10); const ref = String(w.reference ?? '');
    let dr = 'asset:wallet', cr = 'income:other';
    if (w.kind === 'management_fee') cr = 'income:management_fees';
    else if (w.kind === 'shortlet_payout') cr = 'income:shortlet';
    else if (w.kind === 'escrow_release') {
      if (ref.startsWith('commission:')) cr = 'income:commission';
      else { const k = escKinds.get(ref.slice(7)); if (k === 'dev_reservation') continue; cr = k === 'job' ? 'income:jobs' : k === 'inspection' ? 'income:inspection_fees' : k === 'shortlet' ? 'income:shortlet' : 'income:other'; }
    } else if (w.kind === 'sms_campaign') { dr = 'expense:sms'; cr = 'asset:wallet'; }
    else if (w.kind === 'sms_refund') { dr = 'asset:wallet'; cr = 'expense:sms'; }
    else if (w.kind === 'withdrawal') { dr = 'asset:bank'; cr = 'asset:wallet'; }
    else if (w.kind === 'withdrawal_reversal') { dr = 'asset:wallet'; cr = 'asset:bank'; }
    out.push({ id: `wallet:${w.id}`, date: d, memo: w.description ?? w.kind.replace('_', ' '), source: 'wallet', lines: pair(dr, cr, a) });
  }
  // Developers: confirmed buyer payments and project costs.
  const prIds = projects.map((p: any) => p.id);
  if (prIds.length) {
    const sales = await soft(db.from('dev_sales').select('id, project_id, status').in('project_id', prIds), [] as any[]);
    const sids = sales.map((s: any) => s.id);
    const pays = sids.length ? await soft(db.from('dev_buyer_payments').select('id, sale_id, amount_kobo, source, confirmed_at, created_at').in('sale_id', sids).eq('status', 'confirmed').gte('created_at', from).lte('created_at', toEnd), [] as any[]) : [];
    for (const p of pays) {
      const s = sales.find((x: any) => x.id === p.sale_id);
      // Until the sale completes, payments are customer advances, not sales income.
      const cr = s?.status === 'completed' ? 'income:property_sales' : 'liability:customer_advances';
      out.push({ id: `devpay:${p.id}`, date: String(p.confirmed_at ?? p.created_at).slice(0, 10), memo: `Buyer payment (${p.source === 'rentcreeb' ? 'RentCreeb' : 'offline'})`, source: 'dev_payment', lines: pair(p.source === 'rentcreeb' ? 'asset:wallet' : 'asset:bank', cr, Number(p.amount_kobo), { projectId: s?.project_id ?? null }) });
    }
    const dex = await soft(db.from('dev_project_expenses').select('id, project_id, category, amount_kobo, incurred_on, vendor, note').in('project_id', prIds).eq('paid', true).gte('incurred_on', from).lte('incurred_on', to), [] as any[]);
    for (const e of dex) out.push({ id: `devexp:${e.id}`, date: e.incurred_on, memo: [e.note, e.vendor].filter(Boolean).join(' · ') || e.category, source: 'dev_expense', lines: pair(`expense:dev_${e.category}`, 'asset:bank', Number(e.amount_kobo), { projectId: e.project_id }) });
  }
  const mj = await soft(db.from('manual_journals').select('*').eq('owner_id', userId).gte('entry_date', from).lte('entry_date', to), [] as any[]);
  for (const m of mj) out.push({ id: `manual:${m.id}`, date: m.entry_date, memo: m.memo, source: 'manual', lines: (m.lines ?? []).map((l: any) => ({ account: acct(l.account), debitKobo: Number(l.debitKobo ?? 0), creditKobo: Number(l.creditKobo ?? 0), propertyId: l.propertyId ?? null, projectId: l.projectId ?? null })) });
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}
export const balanced = (lines: Line[]) => lines.reduce((s, l) => s + l.debitKobo - l.creditKobo, 0) === 0;

export function trialBalance(entries: Entry[]) {
  const m = new Map<string, { debit: number; credit: number }>();
  for (const e of entries) for (const l of e.lines) { const x = m.get(l.account) ?? { debit: 0, credit: 0 }; x.debit += l.debitKobo; x.credit += l.creditKobo; m.set(l.account, x); }
  return [...m.entries()].map(([account, x]) => ({ account, name: ACCOUNTS[account]?.name ?? account, type: ACCOUNTS[account]?.type ?? 'expense', code: ACCOUNTS[account]?.code ?? '', debitKobo: x.debit, creditKobo: x.credit, balanceKobo: x.debit - x.credit }))
    .sort((a, b) => a.code.localeCompare(b.code));
}
export function profitAndLoss(entries: Entry[]) {
  const tb = trialBalance(entries);
  const income = tb.filter((a) => a.type === 'income').map((a) => ({ ...a, amountKobo: a.creditKobo - a.debitKobo }));
  const expenses = tb.filter((a) => a.type === 'expense').map((a) => ({ ...a, amountKobo: a.debitKobo - a.creditKobo }));
  const ti = income.reduce((s, a) => s + a.amountKobo, 0), te = expenses.reduce((s, a) => s + a.amountKobo, 0);
  return { income, expenses, totalIncomeKobo: ti, totalExpensesKobo: te, netKobo: ti - te };
}

// ───────── Exports ─────────
const csvCell = (v: unknown) => { const s = String(v ?? ''); return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"` : s; };
export const toCsv = (rows: unknown[][]) => rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
const naira = (k: number) => (k / 100).toFixed(2);
export function exportRows(format: 'csv' | 'quickbooks' | 'xero' | 'sage', entries: Entry[], mapping: Record<string, { code: string; name?: string | null }>) {
  const code = (a: string) => mapping[a]?.code ?? ACCOUNTS[a]?.code ?? a;
  const name = (a: string) => mapping[a]?.name ?? ACCOUNTS[a]?.name ?? a;
  const ref = (e: Entry, i: number) => `RC-${e.date.replace(/-/g, '')}-${i + 1}`;
  if (format === 'quickbooks') return [['JournalNo', 'JournalDate', 'AccountName', 'Debits', 'Credits', 'Description', 'Name'],
    ...entries.flatMap((e, i) => e.lines.map((l) => [ref(e, i), e.date.split('-').reverse().join('/'), name(l.account), l.debitKobo ? naira(l.debitKobo) : '', l.creditKobo ? naira(l.creditKobo) : '', e.memo, '']))];
  if (format === 'xero') return [['*Narration', '*Date', 'Description', '*AccountCode', '*TaxRate', '*Amount', 'TrackingName1', 'TrackingOption1'],
    ...entries.flatMap((e) => e.lines.map((l) => [e.memo, e.date.split('-').reverse().join('/'), e.memo, code(l.account), 'Tax Exempt', naira(l.debitKobo - l.creditKobo), l.propertyId || l.projectId ? 'Property/Project' : '', l.propertyId ?? l.projectId ?? '']))];
  if (format === 'sage') return [['Type', 'Account Reference', 'Nominal A/C Ref', 'Date', 'Reference', 'Details', 'Net Amount', 'Tax Code', 'Tax Amount'],
    ...entries.flatMap((e, i) => e.lines.map((l) => [l.debitKobo ? 'JD' : 'JC', '', code(l.account), e.date.split('-').reverse().join('/'), ref(e, i), e.memo, naira(l.debitKobo || l.creditKobo), 'T9', '0.00']))];
  return [['Date', 'Entry', 'Account code', 'Account', 'Debit (NGN)', 'Credit (NGN)', 'Memo', 'Property', 'Project', 'Source'],
    ...entries.flatMap((e) => e.lines.map((l) => [e.date, e.id, code(l.account), name(l.account), l.debitKobo ? naira(l.debitKobo) : '', l.creditKobo ? naira(l.creditKobo) : '', e.memo, l.propertyId ?? '', l.projectId ?? '', e.source]))];
}
export async function mappingFor(userId: string) {
  const { data } = await db.from('account_mappings').select('account, external_code, external_name').eq('owner_id', userId).then((x) => x, () => ({ data: [] as any[] }));
  return Object.fromEntries((data ?? []).map((m: any) => [m.account, { code: m.external_code, name: m.external_name }]));
}

// ───────── Live sync (switched off until provider keys exist) ─────────
export const PROVIDERS = {
  xero: { ready: () => !!(process.env.XERO_CLIENT_ID && process.env.XERO_CLIENT_SECRET), authorize: 'https://login.xero.com/identity/connect/authorize', token: 'https://identity.xero.com/connect/token',
    scope: 'openid profile email offline_access accounting.transactions accounting.settings.read' },
  quickbooks: { ready: () => !!(process.env.QUICKBOOKS_CLIENT_ID && process.env.QUICKBOOKS_CLIENT_SECRET), authorize: 'https://appcenter.intuit.com/connect/oauth2', token: 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer',
    scope: 'com.intuit.quickbooks.accounting' },
} as const;
const KEY = () => createHash('sha256').update(`${env.OTP_PEPPER}:accounting-tokens`).digest();
/** Tokens are stored encrypted (AES-256-GCM); never returned to clients. */
export function sealToken(plain: string) { const iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', KEY(), iv); const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]); return [iv, c.getAuthTag(), enc].map((b) => b.toString('base64url')).join('.'); }
export function openToken(sealed: string) { const [iv, tag, enc] = sealed.split('.').map((x) => Buffer.from(x, 'base64url')); const d = createDecipheriv('aes-256-gcm', KEY(), iv); d.setAuthTag(tag); return Buffer.concat([d.update(enc), d.final()]).toString('utf8'); }
/** One summarised journal per period (by account) keeps provider books tidy. */
export function summarise(entries: Entry[]) {
  const tb = trialBalance(entries);
  return tb.map((a) => ({ account: a.account, netKobo: a.debitKobo - a.creditKobo })).filter((x) => x.netKobo !== 0);
}
