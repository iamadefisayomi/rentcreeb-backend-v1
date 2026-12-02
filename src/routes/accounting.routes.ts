import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import { db, unwrap } from '../lib/supabase';
import { badRequest, HttpError, notFound } from '../lib/errors';
import { uuid } from '../lib/common';
import { authenticate } from '../middleware/auth';
import { env } from '../config/env';
import { logger } from '../lib/logger';
import { sign, verifySig } from '../services/mailing';
import { ACCOUNTS, balanced, exportRows, journal, mappingFor, openToken, profitAndLoss, PROVIDERS, sealToken, summarise, toCsv, trialBalance } from '../services/accounting';

/**
 * Accounting (migration 055): journal, trial balance, profit and loss (by property / project), manual journals,
 * account mapping, exports in generic CSV / Excel / QuickBooks / Xero / Sage formats, and live QuickBooks/Xero sync that
 * stays off until provider keys are set. Read-only over money: nothing here moves funds.
 */
const r = Router();
const U: RequestHandler[] = [authenticate];
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const range = (q: any) => {
  const p = z.object({ from: day.optional(), to: day.optional() }).parse(q);
  const now = new Date(); const from = p.from ?? `${now.getUTCFullYear()}-01-01`; const to = p.to ?? now.toISOString().slice(0, 10);
  if (from > to) throw badRequest('“From” must be before “to”');
  if (Date.parse(to) - Date.parse(from) > 3 * 366 * 864e5) throw badRequest('Choose up to three years at a time');
  return { from, to };
};

r.get('/accounts', ...U, async (req, res) => {
  const m = await mappingFor(req.user.id);
  res.json({ accounts: Object.entries(ACCOUNTS).map(([key, a]) => ({ key, ...a, mappedCode: m[key]?.code ?? null, mappedName: m[key]?.name ?? null })) });
});
r.put('/mappings', ...U, async (req, res) => {
  const b = z.object({ account: z.string().refine((k) => k in ACCOUNTS, 'Unknown account'), code: z.string().trim().min(1).max(40).nullable(), name: z.string().trim().max(120).optional() }).parse(req.body);
  if (b.code) await db.from('account_mappings').upsert({ owner_id: req.user.id, account: b.account, external_code: b.code, external_name: b.name ?? null }, { onConflict: 'owner_id,account' });
  else await db.from('account_mappings').delete().eq('owner_id', req.user.id).eq('account', b.account);
  res.json({ ok: true });
});
r.get('/journal', ...U, async (req, res) => {
  const { from, to } = range(req.query);
  const entries = await journal(req.user.id, from, to);
  res.json({ from, to, entries: entries.slice(-2000), total: entries.length, balanced: entries.every((e) => balanced(e.lines)) });
});
r.get('/reports', ...U, async (req, res) => {
  const { from, to } = range(req.query);
  const entries = await journal(req.user.id, from, to);
  const by = (key: 'propertyId' | 'projectId') => {
    const ids = [...new Set(entries.flatMap((e) => e.lines.map((l) => l[key]).filter(Boolean)))] as string[];
    return ids.map((id) => ({ id, ...profitAndLoss(entries.map((e) => ({ ...e, lines: e.lines.filter((l) => l[key] === id) })).filter((e) => e.lines.length)) }));
  };
  const props = by('propertyId'); const projs = by('projectId');
  const [{ data: pn }, { data: jn }] = await Promise.all([
    props.length ? db.from('properties').select('id, title').in('id', props.map((x) => x.id)) : Promise.resolve({ data: [] as any[] }),
    projs.length ? db.from('dev_projects').select('id, name').in('id', projs.map((x) => x.id)) : Promise.resolve({ data: [] as any[] }),
  ]);
  res.json({ from, to, profitAndLoss: profitAndLoss(entries), trialBalance: trialBalance(entries), balanced: entries.every((e) => balanced(e.lines)), entries: entries.length,
    byProperty: props.map((x) => ({ ...x, title: (pn ?? []).find((p: any) => p.id === x.id)?.title ?? 'Property', income: undefined, expenses: undefined })),
    byProject: projs.map((x) => ({ ...x, title: (jn ?? []).find((p: any) => p.id === x.id)?.name ?? 'Project', income: undefined, expenses: undefined })),
    note: 'Built from what was recorded on RentCreeb plus your manual journals. Rent recorded offline but not yet confirmed by the tenant is included and marked; disputed records are left out. Off-plan buyer payments sit in customer advances until the sale completes. This is bookkeeping support, not tax or audit advice.' });
});
r.post('/manual', ...U, async (req, res) => {
  const b = z.object({ date: day, memo: z.string().trim().min(2).max(300), lines: z.array(z.object({ account: z.string().refine((k) => k in ACCOUNTS, 'Unknown account'), debitKobo: z.number().int().min(0).default(0), creditKobo: z.number().int().min(0).default(0),
    propertyId: uuid.optional(), projectId: uuid.optional() })).min(2).max(50) }).parse(req.body);
  if (b.lines.some((l) => (l.debitKobo > 0) === (l.creditKobo > 0))) throw badRequest('Each line is either a debit or a credit');
  if (!balanced(b.lines)) throw badRequest('Debits must equal credits', 'UNBALANCED');
  const j = unwrap(await db.from('manual_journals').insert({ owner_id: req.user.id, entry_date: b.date, memo: b.memo, lines: b.lines, created_by: req.user.id }).select().single());
  res.status(201).json({ journal: j });
});
/** Journals are never edited: a reversal posts the opposite entry. */
r.post('/manual/:id/reverse', ...U, async (req, res) => {
  const { data: j } = await db.from('manual_journals').select('*').eq('id', uuid.parse(req.params.id)).eq('owner_id', req.user.id).maybeSingle();
  if (!j) throw notFound('Journal not found');
  const { data: dup } = await db.from('manual_journals').select('id').eq('reverses_id', j.id).maybeSingle();
  if (dup) throw badRequest('Already reversed');
  const rev = unwrap(await db.from('manual_journals').insert({ owner_id: req.user.id, entry_date: new Date().toISOString().slice(0, 10), memo: `Reversal: ${j.memo}`.slice(0, 300), reverses_id: j.id, created_by: req.user.id,
    lines: (j.lines ?? []).map((l: any) => ({ ...l, debitKobo: l.creditKobo, creditKobo: l.debitKobo })) }).select().single());
  res.status(201).json({ journal: rev });
});
r.get('/manual', ...U, async (req, res) => {
  const { data } = await db.from('manual_journals').select('*').eq('owner_id', req.user.id).order('entry_date', { ascending: false }).limit(300).then((x) => x, () => ({ data: [] as any[] }));
  res.json({ journals: data ?? [] });
});
r.get('/export', ...U, async (req, res) => {
  const { from, to } = range(req.query);
  const format = z.enum(['csv', 'xlsx', 'quickbooks', 'xero', 'sage']).default('csv').parse(req.query.format ?? 'csv');
  const entries = await journal(req.user.id, from, to);
  const mapping = await mappingFor(req.user.id);
  await db.from('accounting_exports').insert({ owner_id: req.user.id, format, period_from: from, period_to: to, lines: entries.reduce((s, e) => s + e.lines.length, 0) }).then(() => null, () => null);
  const base = `rentcreeb-${format}-${from}-to-${to}`;
  if (format === 'xlsx') {
    const wb = new ExcelJS.Workbook(); wb.creator = 'RentCreeb';
    const add = (title: string, rows: unknown[][]) => { const ws = wb.addWorksheet(title); rows.forEach((row) => ws.addRow(row)); ws.getRow(1).font = { bold: true }; ws.columns.forEach((c) => { c.width = 18; }); };
    add('Journal', exportRows('csv', entries, mapping));
    const pl = profitAndLoss(entries);
    add('Profit and loss', [['Section', 'Code', 'Account', 'Amount (NGN)'], ...pl.income.map((a) => ['Income', mapping[a.account]?.code ?? a.code, a.name, (a.amountKobo / 100).toFixed(2)]),
      ['', '', 'Total income', (pl.totalIncomeKobo / 100).toFixed(2)], ...pl.expenses.map((a) => ['Expense', mapping[a.account]?.code ?? a.code, a.name, (a.amountKobo / 100).toFixed(2)]),
      ['', '', 'Total expenses', (pl.totalExpensesKobo / 100).toFixed(2)], ['', '', 'Net', (pl.netKobo / 100).toFixed(2)]]);
    add('Trial balance', [['Code', 'Account', 'Debit (NGN)', 'Credit (NGN)'], ...trialBalance(entries).map((a) => [mapping[a.account]?.code ?? a.code, a.name, (a.debitKobo / 100).toFixed(2), (a.creditKobo / 100).toFixed(2)])]);
    res.setHeader('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'); res.setHeader('content-disposition', `attachment; filename="${base}.xlsx"`);
    return res.send(Buffer.from(await wb.xlsx.writeBuffer()));
  }
  res.setHeader('content-type', 'text/csv; charset=utf-8'); res.setHeader('content-disposition', `attachment; filename="${base}.csv"`);
  res.send('﻿' + toCsv(exportRows(format, entries, mapping)));
});

// ───────── Live sync with QuickBooks / Xero (off until keys are configured) ─────────
const redirectUri = (p: string) => `${env.API_PUBLIC_URL ?? ''}/api/v1/accounting/callback/${p}`;
r.get('/connections', ...U, async (req, res) => {
  const { data } = await db.from('accounting_connections').select('provider, status, last_synced_at, last_error').eq('owner_id', req.user.id).then((x) => x, () => ({ data: [] as any[] }));
  res.json({ providers: (Object.keys(PROVIDERS) as (keyof typeof PROVIDERS)[]).map((p) => ({ provider: p, available: PROVIDERS[p].ready(), ...((data ?? []).find((c: any) => c.provider === p) ?? { status: 'disconnected' }) })) });
});
r.get('/connect/:provider', ...U, async (req, res) => {
  const p = z.enum(['xero', 'quickbooks']).parse(req.params.provider);
  if (!PROVIDERS[p].ready() || !env.API_PUBLIC_URL) throw new HttpError(503, `${p === 'xero' ? 'Xero' : 'QuickBooks'} sync isn’t switched on yet. Use the export instead.`, 'NOT_CONFIGURED');
  const v = Buffer.from(`${req.user.id}|${p}|${Date.now()}`).toString('base64url'); const state = `${v}.${sign(v)}`;
  const id = p === 'xero' ? process.env.XERO_CLIENT_ID! : process.env.QUICKBOOKS_CLIENT_ID!;
  const url = `${PROVIDERS[p].authorize}?response_type=code&client_id=${encodeURIComponent(id)}&redirect_uri=${encodeURIComponent(redirectUri(p))}&scope=${encodeURIComponent(PROVIDERS[p].scope)}&state=${state}`;
  res.json({ url });
});
r.get('/callback/:provider', async (req, res) => {
  const p = z.enum(['xero', 'quickbooks']).parse(req.params.provider);
  const q = z.object({ code: z.string().max(2000), state: z.string().max(500), realmId: z.string().max(60).optional() }).parse(req.query);
  const [v, sig] = q.state.split('.');
  if (!v || !sig || !verifySig(v, sig)) throw badRequest('Invalid state');
  const [userId, prov, ts] = Buffer.from(v, 'base64url').toString().split('|');
  if (prov !== p || Date.now() - Number(ts) > 15 * 60e3) throw badRequest('This link has expired. Start again.');
  const id = p === 'xero' ? process.env.XERO_CLIENT_ID! : process.env.QUICKBOOKS_CLIENT_ID!; const secret = p === 'xero' ? process.env.XERO_CLIENT_SECRET! : process.env.QUICKBOOKS_CLIENT_SECRET!;
  const tok = await fetch(PROVIDERS[p].token, { method: 'POST', headers: { authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: q.code, redirect_uri: redirectUri(p) }) }).then((x) => x.json()).catch(() => null) as any;
  if (!tok?.refresh_token) { logger.warn({ provider: p }, 'accounting token exchange failed'); return res.redirect(`${env.WEB_BASE_URL}/dashboard/tools/accounting?connected=0`); }
  let tenantRef = q.realmId ?? null;
  if (p === 'xero') { const cs = await fetch('https://api.xero.com/connections', { headers: { authorization: `Bearer ${tok.access_token}` } }).then((x) => x.json()).catch(() => []) as any[]; tenantRef = cs?.[0]?.tenantId ?? null; }
  await db.from('accounting_connections').upsert({ owner_id: userId, provider: p, status: 'connected', tenant_ref: tenantRef, token_ciphertext: sealToken(JSON.stringify({ refresh: tok.refresh_token })), last_error: null }, { onConflict: 'owner_id,provider' });
  res.redirect(`${env.WEB_BASE_URL}/dashboard/tools/accounting?connected=1`);
});
r.post('/sync/:provider', ...U, async (req, res) => {
  const p = z.enum(['xero', 'quickbooks']).parse(req.params.provider);
  const b = z.object({ period: z.string().regex(/^\d{4}-\d{2}$/) }).parse(req.body);
  const { data: c } = await db.from('accounting_connections').select('*').eq('owner_id', req.user.id).eq('provider', p).maybeSingle();
  if (!c || c.status !== 'connected' || !PROVIDERS[p].ready()) throw new HttpError(503, 'Connect first (sync is off until it is configured)', 'NOT_CONNECTED');
  const from = `${b.period}-01`; const end = new Date(Date.UTC(Number(b.period.slice(0, 4)), Number(b.period.slice(5)), 0)).toISOString().slice(0, 10);
  const rows = summarise(await journal(req.user.id, from, end));
  if (!rows.length) return res.json({ ok: true, pushed: 0 });
  const mapping = await mappingFor(req.user.id);
  const missing = rows.filter((x) => !mapping[x.account]); if (missing.length) throw badRequest(`Map these accounts to your ${p === 'xero' ? 'Xero' : 'QuickBooks'} codes first: ${missing.map((x) => ACCOUNTS[x.account]?.name ?? x.account).join(', ')}`, 'UNMAPPED');
  const id = p === 'xero' ? process.env.XERO_CLIENT_ID! : process.env.QUICKBOOKS_CLIENT_ID!; const secret = p === 'xero' ? process.env.XERO_CLIENT_SECRET! : process.env.QUICKBOOKS_CLIENT_SECRET!;
  const refresh = JSON.parse(openToken(c.token_ciphertext)).refresh;
  const tok = await fetch(PROVIDERS[p].token, { method: 'POST', headers: { authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh }) }).then((x) => x.json()).catch(() => null) as any;
  if (!tok?.access_token) { await db.from('accounting_connections').update({ status: 'error', last_error: 'Could not refresh access. Reconnect.' }).eq('owner_id', req.user.id).eq('provider', p); throw new HttpError(502, 'Could not reach the accounting provider. Reconnect and try again.', 'PROVIDER'); }
  const memo = `RentCreeb summary ${b.period}`;
  const amt = (k: number) => Math.round(Math.abs(k)) / 100;
  const resp = p === 'xero'
    ? await fetch('https://api.xero.com/api.xro/2.0/ManualJournals', { method: 'POST', headers: { authorization: `Bearer ${tok.access_token}`, 'xero-tenant-id': c.tenant_ref, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ ManualJournals: [{ Narration: memo, Date: end, Status: 'DRAFT', JournalLines: rows.map((x) => ({ LineAmount: x.netKobo / 100, AccountCode: mapping[x.account].code, Description: ACCOUNTS[x.account]?.name })) }] }) })
    : await fetch(`https://quickbooks.api.intuit.com/v3/company/${c.tenant_ref}/journalentry?minorversion=70`, { method: 'POST', headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ TxnDate: end, PrivateNote: memo, Line: rows.map((x) => ({ DetailType: 'JournalEntryLineDetail', Amount: amt(x.netKobo), Description: ACCOUNTS[x.account]?.name, JournalEntryLineDetail: { PostingType: x.netKobo > 0 ? 'Debit' : 'Credit', AccountRef: { value: mapping[x.account].code } } })) }) });
  const ok = resp.ok;
  await db.from('accounting_connections').update({ last_synced_at: ok ? new Date().toISOString() : c.last_synced_at, last_error: ok ? null : `HTTP ${resp.status}`, token_ciphertext: tok.refresh_token ? sealToken(JSON.stringify({ refresh: tok.refresh_token })) : c.token_ciphertext }).eq('owner_id', req.user.id).eq('provider', p);
  if (!ok) throw new HttpError(502, `The provider refused the journal (HTTP ${resp.status}). Check your account mapping.`, 'PROVIDER');
  res.json({ ok: true, pushed: rows.length, note: p === 'xero' ? 'Sent to Xero as a draft manual journal for you to review.' : 'Sent to QuickBooks as a journal entry.' });
});
r.delete('/connections/:provider', ...U, async (req, res) => {
  await db.from('accounting_connections').delete().eq('owner_id', req.user.id).eq('provider', z.enum(['xero', 'quickbooks']).parse(req.params.provider));
  res.status(204).end();
});

export default r;
