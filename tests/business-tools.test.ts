// Business tools (migration 055): campaigns pricing/opt-out links, accounting exports, spreadsheet parsing. Pure functions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { segments, smsCost, optoutToken, readOptout } from '../src/services/campaigns.ts';
import { balanced, exportRows, profitAndLoss, trialBalance, toCsv, sealToken, openToken, type Entry } from '../src/services/accounting.ts';
import { parseCsv, parseFile, mapHeaders, templateXlsx, templateCsv } from '../src/services/imports.ts';

test('SMS is priced per 160-character segment per person', () => {
  process.env.SMS_PRICE_KOBO = '500';
  assert.equal(segments('a'.repeat(160)), 1);
  assert.equal(segments('a'.repeat(161)), 2, 'long messages split into 153-character parts');
  assert.equal(segments('a'.repeat(307)), 3);
  assert.equal(smsCost('hello', 120), 60_000, '₦5 × 120 people = ₦600');
  assert.equal(smsCost('a'.repeat(200), 10), 10_000, 'two parts each');
});
test('opt-out links are signed and cannot be forged', () => {
  const t = optoutToken('11111111-1111-1111-1111-111111111111', 'sms', '+2348031234567');
  assert.deepEqual(readOptout(t), { senderId: '11111111-1111-1111-1111-111111111111', channel: 'sms', contact: '+2348031234567' });
  const [v] = t.split('.');
  const forged = Buffer.from('22222222-2222-2222-2222-222222222222|sms|+2348031234567').toString('base64url');
  assert.equal(readOptout(`${forged}.${t.split('.')[1]}`), null, 'changing the sender breaks the signature');
  assert.equal(readOptout(`${v}.bad`), null);
  assert.equal(readOptout('garbage'), null);
});

const entries: Entry[] = [
  { id: 'rent:1', date: '2026-03-01', memo: 'Rent', source: 'rent', lines: [{ account: 'asset:wallet', debitKobo: 190_000_000, creditKobo: 0, propertyId: 'p1' }, { account: 'expense:management_fee', debitKobo: 10_000_000, creditKobo: 0, propertyId: 'p1' }, { account: 'income:rent', debitKobo: 0, creditKobo: 200_000_000, propertyId: 'p1' }] },
  { id: 'expense:1', date: '2026-03-05', memo: 'Fix sink, "urgent"', source: 'expense', lines: [{ account: 'expense:repairs', debitKobo: 4_500_000, creditKobo: 0, propertyId: 'p1' }, { account: 'asset:bank', debitKobo: 0, creditKobo: 4_500_000, propertyId: 'p1' }] },
];
test('journal entries balance and P&L nets income against expenses', () => {
  assert.ok(entries.every((e) => balanced(e.lines)));
  const pl = profitAndLoss(entries);
  assert.equal(pl.totalIncomeKobo, 200_000_000);
  assert.equal(pl.totalExpensesKobo, 14_500_000, 'management fee + repairs');
  assert.equal(pl.netKobo, 185_500_000);
  const tb = trialBalance(entries);
  assert.equal(tb.reduce((s, a) => s + a.debitKobo - a.creditKobo, 0), 0, 'trial balance sums to zero');
});
test('exports: each format balances and uses the person’s own account codes', () => {
  const map = { 'income:rent': { code: '200', name: 'Rent Income' } };
  const qb = exportRows('quickbooks', entries, map);
  assert.deepEqual(qb[0].slice(0, 5), ['JournalNo', 'JournalDate', 'AccountName', 'Debits', 'Credits']);
  assert.ok(qb.some((r) => r[2] === 'Rent Income' && r[4] === '2000000.00'));
  assert.equal(qb[1][1], '01/03/2026', 'day/month/year');
  const xero = exportRows('xero', entries, map);
  assert.ok(xero.some((r) => r[3] === '200' && r[5] === '-2000000.00'), 'credits are negative in Xero');
  assert.equal(xero.slice(1).reduce((s, r) => s + Number(r[5]), 0), 0, 'Xero lines sum to zero');
  const sage = exportRows('sage', entries, map);
  assert.ok(sage.slice(1).every((r) => r[0] === 'JD' || r[0] === 'JC'));
  const csv = toCsv(exportRows('csv', entries, map));
  assert.match(csv, /"Fix sink, ""urgent"""/, 'quotes and commas escaped');
  assert.equal(toCsv([['=HYPERLINK("x")']]), `"'=HYPERLINK(""x"")"`, 'spreadsheet formulas neutralised');
});
test('provider tokens are encrypted at rest', () => {
  const s = sealToken('refresh-123');
  assert.ok(!s.includes('refresh-123'));
  assert.equal(openToken(s), 'refresh-123');
  assert.throws(() => openToken(s.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'))), 'tampering is detected');
});

test('CSV parsing: quotes, commas, newlines, semicolons, BOM', () => {
  assert.deepEqual(parseCsv('﻿Name,Notes\r\n"Okafor, Chidi","said ""hi""\nthen left"\r\n\r\nAda,\n'), [['Name', 'Notes'], ['Okafor, Chidi', 'said "hi"\nthen left'], ['Ada', '']]);
  assert.deepEqual(parseCsv('a;b\n1;2'), [['a', 'b'], ['1', '2']], 'semicolon files from European Excel');
});
test('headers match by key or label, ignoring case and units', () => {
  const m = mapHeaders('tenancies', ['Tenant Name', 'EMAIL', 'Lease start', 'Rent (NGN)', 'Favourite colour']);
  assert.deepEqual(m.missing, []);
  assert.equal(m.idx.rent, 3);
  assert.deepEqual(m.ignored, ['Favourite colour']);
  assert.deepEqual(mapHeaders('tenancies', ['Name']).missing, ['Tenant name', 'Lease start', 'Rent (NGN)']);
});
test('templates round-trip through the parser', async () => {
  const x = await templateXlsx('dev_units');
  const rows = await parseFile(x, 'template.xlsx');
  assert.equal(rows[0][0], 'Unit or plot no.');
  assert.equal(rows[1][0], 'B2-04', 'reads the first sheet, not the instructions');
  assert.deepEqual(mapHeaders('dev_units', rows[0]).missing, []);
  const c = parseCsv(templateCsv('leads'));
  assert.deepEqual(mapHeaders('leads', c[0]).missing, []);
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('S'); ws.addRow(['Date', 'Amount']); ws.addRow([new Date(Date.UTC(2026, 10, 15)), 45000]);
  const rows2 = await parseFile(Buffer.from(await wb.xlsx.writeBuffer()), 'x.xlsx');
  assert.deepEqual(rows2[1], ['2026-11-15', '45000'], 'Excel dates become ISO dates');
});
