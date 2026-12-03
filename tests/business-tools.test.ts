// Business tools (migration 055): campaigns pricing/opt-out links, accounting exports, spreadsheet parsing. Pure functions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { segments, smsCost, smsParts, campaignHtml, senderLabel, optoutToken, readOptout, resolveOptout, shortOptoutToken } from '../src/services/campaigns.ts';
import { balanced, exportRows, profitAndLoss, trialBalance, toCsv, sealToken, openToken, type Entry } from '../src/services/accounting.ts';
import { parseCsv, parseFile, mapHeaders, templateXlsx, templateCsv, assertSafeZip } from '../src/services/imports.ts';

test('SMS is priced on what is actually sent: suffix, names and character set', () => {
  process.env.SMS_PRICE_KOBO = '500';
  assert.equal(segments('a'.repeat(160)), 1);
  assert.equal(segments('a'.repeat(161)), 2, 'long messages split into 153-character parts');
  assert.equal(segments('₦'.repeat(70)), 1, '₦ forces unicode: 70 per part');
  assert.equal(segments('₦'.repeat(71)), 2);
  assert.equal(segments('It’s due'), 1);
  const short = 'Water off Saturday 9am to 1pm.';
  assert.equal(smsParts(short, 'Lawal PM'), 1, 'a short notice plus the stop link fits one part');
  assert.equal(smsCost(short, 120, 'Lawal PM'), 60_000, '₦5 × 120 people');
  assert.ok(smsParts('a'.repeat(150), 'Lawal PM') >= 2, 'the stop link is priced in');
  assert.ok(smsParts('Hi {name}, '.padEnd(120, 'x'), 'Lawal PM') >= smsParts('Hi , '.padEnd(120, 'x'), 'Lawal PM'), '{name} is priced at the longest name');
  assert.ok(smsParts('Rent ₦500,000 due', 'Lawal PM') >= 2, 'naira sign makes the whole message unicode');
});
test('campaign emails never pass sender HTML through', () => {
  const h = campaignHtml('<script>alert(1)</script>\n<a href="https://evil">Log in</a>\n\nSee https://rentcreeb.com/p/1');
  assert.ok(!h.includes('<script>') && !h.includes('<a href="https://evil"'), h);
  assert.match(h, /&lt;script&gt;/);
  assert.match(h, /<a href="https:\/\/rentcreeb.com\/p\/1">/, 'plain https links still work');
  assert.ok(!campaignHtml('javascript:alert(1) http://x.com').includes('<a '), 'only https links are linked');
  assert.equal(senderLabel({ agency_name: '<b>Acme</b>"\nHomes and Properties International Ltd' }).includes('<'), false);
  assert.ok(senderLabel({ agency_name: 'x'.repeat(80) }).length <= 30);
});
test('short SMS stop links are signed', async () => {
  const t = shortOptoutToken('11111111-2222-4333-8444-555555555555');
  assert.equal(t.length, 32);
  const forged = t.slice(0, 22) + (t[22] === 'A' ? 'B' : 'A') + t.slice(23);
  assert.equal(await resolveOptout(forged), null, 'a changed signature is refused before any lookup');
  const other = shortOptoutToken('99999999-2222-4333-8444-555555555555');
  assert.equal(await resolveOptout(other.slice(0, 22) + t.slice(22)), null, 'a signature from another recipient is refused');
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
  const [iv, tag, enc] = s.split('.'); const flip = (x: string) => (x[0] === 'A' ? 'B' : 'A') + x.slice(1);
  assert.throws(() => openToken([iv, tag, flip(enc)].join('.')), 'tampered ciphertext is detected');
  assert.throws(() => openToken([iv, flip(tag), enc].join('.')), 'tampered tag is detected');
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
test('zip bombs are refused before unpacking', async () => {
  // A tiny "xlsx" claiming 2 GB unpacked.
  const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt32LE(2_000_000_000, 24);
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(0, 16);
  assert.throws(() => assertSafeZip(Buffer.concat([cd, eocd])), /too large or damaged/);
  const real = Buffer.from(await templateXlsx('units'));
  assert.doesNotThrow(() => assertSafeZip(real), 'real templates pass');
  await assert.rejects(parseFile(Buffer.from('PK\x03\x04garbage'), 'x.xlsx'), /too large or damaged|Could not read/);
});
test('quote/invoice totals: discount before VAT, rounding, caps', async () => {
  const { totals, publicView } = await import('../src/services/bizDocs.ts');
  const t = totals([{ description: 'Service charge', qty: 12, unitKobo: 2_500_000 }, { description: 'Diesel', qty: 1.5, unitKobo: 333 }], 1_000_000, 7.5);
  assert.equal(t.subtotal_kobo, 30_000_000 + 500);
  assert.equal(t.discount_kobo, 1_000_000);
  assert.equal(t.vat_kobo, Math.round((30_000_500 - 1_000_000) * 0.075));
  assert.equal(t.total_kobo, 30_000_500 - 1_000_000 + t.vat_kobo);
  assert.equal(totals([{ description: 'x', qty: 1, unitKobo: 100 }], 500, 0).discount_kobo, 100, 'discount never exceeds the subtotal');
  const v = publicView({ kind: 'quote', status: 'sent', valid_until: '2000-01-01', lines: [], total_kobo: 0, paid_kobo: 0, subtotal_kobo: 0, discount_kobo: 0, vat_pct: 0, vat_kobo: 0, client_name: 'A' }, null);
  assert.equal(v.canRespond, false, 'expired quotes cannot be accepted'); assert.equal(v.expired, true);
});
