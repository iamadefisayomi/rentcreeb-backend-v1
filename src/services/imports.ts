import ExcelJS from 'exceljs';
import { db } from '../lib/supabase';
import { badRequest, forbidden } from '../lib/errors';
import { toIntl } from '../lib/sms';
import { heldRoles } from './teams';
import { assertCapacity } from './plans';
import { mustAccess, audit } from './propertyOS';
import { mustProject } from './devOS';

/**
 * Bulk spreadsheet import (migration 055). CSV or .xlsx → rows → validated row by row (nothing saved) → the person
 * reviews the preview → commit saves only the valid rows, in one job that can be undone for 24 hours. Imports follow
 * the same rules as adding one at a time: plan capacity, workspace permissions, unique unit numbers. Imported tenants
 * are not messaged; invites are sent from the tenants screen.
 */
export const KINDS = ['properties', 'units', 'tenancies', 'dev_units', 'leads', 'contacts', 'expenses'] as const;
export type Kind = typeof KINDS[number];
export const MAX_ROWS = 1000;
export const UNDO_HOURS = 24;

type ColType = 'text' | 'int' | 'num' | 'money' | 'date' | 'email' | 'phone' | 'bool' | 'enum';
type Col = { key: string; label: string; type: ColType; required?: boolean; values?: string[]; example: string; max?: number };
const UNIT_TYPES = ['studio', '1_bed', '2_bed', '3_bed', '4_bed', 'other'];
const EXPENSE_CATS = ['maintenance', 'repairs', 'cleaning', 'security', 'utilities', 'management_fee', 'agent_commission', 'insurance', 'tax', 'renovation', 'mortgage', 'capex', 'legal', 'marketing', 'other'];
export const TEMPLATES: Record<Kind, { title: string; roles: string[]; needs?: 'property' | 'project'; cols: Col[] }> = {
  properties: { title: 'Properties', roles: ['landlord', 'estate_manager', 'agent'], cols: [
    { key: 'title', label: 'Title', type: 'text', required: true, example: '3 bedroom flat, Yaba', max: 140 },
    { key: 'address', label: 'Address', type: 'text', required: true, example: '12 Herbert Macaulay Way', max: 300 },
    { key: 'area', label: 'Area', type: 'text', example: 'Yaba', max: 80 }, { key: 'city', label: 'City', type: 'text', example: 'Lagos', max: 80 }, { key: 'state', label: 'State', type: 'text', example: 'Lagos', max: 80 },
    { key: 'property_type', label: 'Type', type: 'enum', values: ['apartment', 'house', 'duplex', 'bungalow', 'terrace', 'studio', 'self_contain', 'room', 'shop', 'office', 'warehouse', 'land'], example: 'apartment' },
    { key: 'bedrooms', label: 'Bedrooms', type: 'int', example: '3' }, { key: 'bathrooms', label: 'Bathrooms', type: 'int', example: '3' },
    { key: 'rent', label: 'Rent or price (NGN)', type: 'money', required: true, example: '2500000' },
    { key: 'price_period', label: 'Per', type: 'enum', values: ['year', 'month'], example: 'year' },
    { key: 'description', label: 'Description', type: 'text', example: 'Newly renovated, close to the main road', max: 4000 },
  ] },
  units: { title: 'Units', roles: ['landlord', 'estate_manager'], needs: 'property', cols: [
    { key: 'label', label: 'Unit', type: 'text', required: true, example: 'Flat 2B', max: 40 }, { key: 'floor', label: 'Floor', type: 'text', example: '2', max: 20 },
    { key: 'unit_type', label: 'Type', type: 'enum', values: UNIT_TYPES, example: '2_bed' }, { key: 'bedrooms', label: 'Bedrooms', type: 'int', example: '2' },
    { key: 'bathrooms', label: 'Bathrooms', type: 'int', example: '2' }, { key: 'rent', label: 'Rent per year (NGN)', type: 'money', example: '1800000' },
    { key: 'size_sqm', label: 'Size (sqm)', type: 'num', example: '95' },
  ] },
  tenancies: { title: 'Tenants and tenancies', roles: ['landlord', 'estate_manager'], needs: 'property', cols: [
    { key: 'unit', label: 'Unit', type: 'text', example: 'Flat 2B', max: 40 },
    { key: 'tenant_name', label: 'Tenant name', type: 'text', required: true, example: 'Chidi Okafor', max: 120 },
    { key: 'tenant_email', label: 'Email', type: 'email', example: 'chidi@example.com' }, { key: 'tenant_phone', label: 'Phone', type: 'phone', example: '08031234567' },
    { key: 'lease_start', label: 'Lease start', type: 'date', required: true, example: '2026-01-01' }, { key: 'lease_end', label: 'Lease end', type: 'date', example: '2026-12-31' },
    { key: 'rent', label: 'Rent (NGN)', type: 'money', required: true, example: '1800000' }, { key: 'frequency', label: 'Paid', type: 'enum', values: ['yearly', 'quarterly', 'monthly'], example: 'yearly' },
    { key: 'next_due', label: 'Next rent due', type: 'date', example: '2027-01-01' },
  ] },
  dev_units: { title: 'Development units and plots', roles: ['developer'], needs: 'project', cols: [
    { key: 'unit_no', label: 'Unit or plot no.', type: 'text', required: true, example: 'B2-04', max: 40 }, { key: 'kind', label: 'Unit or plot', type: 'enum', values: ['unit', 'plot'], example: 'unit' },
    { key: 'block', label: 'Block', type: 'text', example: 'B2', max: 40 }, { key: 'floor', label: 'Floor', type: 'text', example: '4', max: 20 }, { key: 'sector', label: 'Sector', type: 'text', example: '', max: 40 },
    { key: 'bedrooms', label: 'Bedrooms', type: 'int', example: '3' }, { key: 'bathrooms', label: 'Bathrooms', type: 'int', example: '3' }, { key: 'size_sqm', label: 'Size (sqm)', type: 'num', example: '140' },
    { key: 'plot_width_m', label: 'Plot width (m)', type: 'num', example: '' }, { key: 'plot_length_m', label: 'Plot length (m)', type: 'num', example: '' },
    { key: 'land_use', label: 'Land use', type: 'text', example: 'Residential', max: 60 }, { key: 'price', label: 'Price (NGN)', type: 'money', required: true, example: '85000000' },
  ] },
  leads: { title: 'Leads', roles: ['agent'], cols: [
    { key: 'name', label: 'Name', type: 'text', required: true, example: 'Amaka Eze', max: 120 }, { key: 'phone', label: 'Phone', type: 'phone', example: '08051234567' }, { key: 'email', label: 'Email', type: 'email', example: 'amaka@example.com' },
    { key: 'transaction_type', label: 'Looking to', type: 'enum', values: ['rent', 'buy', 'lease', 'shortlet', 'invest'], example: 'rent' },
    { key: 'location', label: 'Location', type: 'text', example: 'Lekki Phase 1', max: 120 }, { key: 'budget_min', label: 'Budget from (NGN)', type: 'money', example: '3000000' }, { key: 'budget_max', label: 'Budget to (NGN)', type: 'money', example: '5000000' },
    { key: 'bedrooms', label: 'Bedrooms', type: 'int', example: '3' }, { key: 'stage', label: 'Stage', type: 'enum', values: ['new', 'contacted', 'qualified', 'negotiation', 'won', 'lost'], example: 'new' },
    { key: 'consent_marketing', label: 'Agreed to marketing messages', type: 'bool', example: 'yes' }, { key: 'notes', label: 'Notes', type: 'text', example: 'Wants to move in March', max: 1000 },
  ] },
  contacts: { title: 'Contacts', roles: ['agent'], cols: [
    { key: 'category', label: 'Category', type: 'enum', required: true, values: ['landlord', 'developer', 'manager', 'agent', 'buyer', 'tenant', 'investor', 'corporate'], example: 'landlord' },
    { key: 'name', label: 'Name', type: 'text', required: true, example: 'Mr Bello', max: 120 }, { key: 'phone', label: 'Phone', type: 'phone', example: '08021234567' }, { key: 'email', label: 'Email', type: 'email', example: '' },
    { key: 'company', label: 'Company', type: 'text', example: '', max: 120 }, { key: 'notes', label: 'Notes', type: 'text', example: 'Owns 4 flats in Surulere', max: 1000 },
  ] },
  expenses: { title: 'Expenses', roles: ['landlord', 'estate_manager'], needs: 'property', cols: [
    { key: 'date', label: 'Date', type: 'date', required: true, example: '2026-11-15' }, { key: 'category', label: 'Category', type: 'enum', required: true, values: EXPENSE_CATS, example: 'repairs' },
    { key: 'amount', label: 'Amount (NGN)', type: 'money', required: true, example: '45000' }, { key: 'description', label: 'Description', type: 'text', example: 'Fixed kitchen sink', max: 500 },
    { key: 'vendor', label: 'Vendor', type: 'text', example: 'Ade Plumbing', max: 120 }, { key: 'unit', label: 'Unit', type: 'text', example: 'Flat 2B', max: 40 },
  ] },
};
export const kindsFor = (user: any) => { const r = heldRoles(user); return KINDS.filter((k) => TEMPLATES[k].roles.some((x) => r.includes(x))); };
export function assertKind(user: any, kind: Kind) { if (!kindsFor(user).includes(kind)) throw forbidden('This import isn’t available for your account', 'NOT_ALLOWED'); }

// ───────── Parsing ─────────
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cell = ''; let q = false;
  const s = text.replace(/^﻿/, '');
  const delim = (() => { const first = s.split(/\r?\n/, 1)[0] ?? ''; return (first.match(/;/g)?.length ?? 0) > (first.match(/,/g)?.length ?? 0) ? ';' : ','; })();
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
    if (ch === '"') q = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && s[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim()));
}
const cellText = (v: any): string => {
  if (v == null) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') { if ('result' in v) return cellText(v.result); if ('text' in v) return String(v.text); if (Array.isArray(v.richText)) return v.richText.map((t: any) => t.text).join(''); if ('hyperlink' in v) return String(v.text ?? v.hyperlink); return ''; }
  return String(v);
};
/** Rejects zip bombs: reads the .xlsx central directory and caps the total unpacked size and file count. */
export function assertSafeZip(buf: Buffer, maxBytes = 40 * 1024 * 1024) {
  const bad = () => badRequest('That Excel file is too large or damaged. Save it as CSV and try again.', 'BAD_FILE');
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw bad();
  const entries = buf.readUInt16LE(eocd + 10); let p = buf.readUInt32LE(eocd + 16);
  if (entries > 2000 || p >= buf.length) throw bad();
  let total = 0;
  for (let n = 0; n < entries; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw bad();
    const size = buf.readUInt32LE(p + 24);
    if (size === 0xffffffff) throw bad(); // zip64 is never needed for a 5 MB spreadsheet
    total += size; if (total > maxBytes) throw bad();
    p += 46 + buf.readUInt16LE(p + 28) + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
}
export async function parseFile(buf: Buffer, name: string): Promise<string[][]> {
  const lower = name.toLowerCase();
  if (lower.endsWith('.xlsx') || (buf[0] === 0x50 && buf[1] === 0x4b)) {
    assertSafeZip(buf);
    const wb = new ExcelJS.Workbook();
    try { await wb.xlsx.load(buf as any); } catch { throw badRequest('Could not read that Excel file. Save it as .xlsx or CSV and try again.', 'BAD_FILE'); }
    const ws = wb.worksheets.find((w) => w.rowCount > 0 && !/^(instructions|help)$/i.test(w.name)) ?? wb.worksheets[0];
    if (!ws) return [];
    const rows: string[][] = [];
    ws.eachRow({ includeEmpty: false }, (r) => { const vals = (r.values as any[]).slice(1).map(cellText); if (vals.some((c) => c.trim())) rows.push(vals); });
    return rows;
  }
  if (lower.endsWith('.xls')) throw badRequest('Old .xls files aren’t supported. Save as .xlsx or CSV.', 'BAD_FILE');
  return parseCsv(buf.toString('utf8'));
}
const norm = (h: string) => h.toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
/** Matches headers by key or label, ignoring case, spacing and units in brackets. */
export function mapHeaders(kind: Kind, header: string[]) {
  const cols = TEMPLATES[kind].cols;
  const idx: Record<string, number> = {};
  header.forEach((h, i) => { const n = norm(h); const c = cols.find((x) => norm(x.key) === n || norm(x.label) === n); if (c && idx[c.key] == null) idx[c.key] = i; });
  const missing = cols.filter((c) => c.required && idx[c.key] == null).map((c) => c.label);
  const ignored = header.filter((h, i) => h.trim() && !Object.values(idx).includes(i));
  return { idx, missing, ignored };
}

// ───────── Validation ─────────
// Strict on purpose: emails end up in database filters, so no commas, brackets, quotes or spaces.
const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}$/;
function parseDate(v: string): string | null {
  const s = v.trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return iso(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s); // day/month/year, as used in Nigeria
  if (m) return iso(+m[3], +m[2], +m[1]);
  if (/^\d{5}$/.test(s)) { const d = new Date(Date.UTC(1899, 11, 30) + Number(s) * 864e5); return d.toISOString().slice(0, 10); } // Excel serial
  return null;
}
const iso = (y: number, mo: number, d: number) => { const dt = new Date(Date.UTC(y, mo - 1, d)); return dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d && y > 1900 && y < 2200 ? dt.toISOString().slice(0, 10) : null; };
function cast(c: Col, raw: string): { value?: unknown; error?: string } {
  const v = raw.trim();
  if (!v) return c.required ? { error: `${c.label} is required` } : { value: null };
  switch (c.type) {
    case 'text': return v.length > (c.max ?? 500) ? { error: `${c.label} is too long` } : { value: v };
    case 'int': { const n = Number(v.replace(/,/g, '')); return Number.isInteger(n) && n >= 0 && n < 1000 ? { value: n } : { error: `${c.label} must be a whole number` }; }
    case 'num': { const n = Number(v.replace(/,/g, '')); return Number.isFinite(n) && n > 0 ? { value: n } : { error: `${c.label} must be a number` }; }
    case 'money': { const n = Number(v.replace(/[₦,\s]|NGN|ngn/g, '')); return Number.isFinite(n) && n >= 0 && n < 1e12 ? { value: Math.round(n * 100) } : { error: `${c.label} must be an amount in naira` }; }
    case 'date': { const d = parseDate(v); return d ? { value: d } : { error: `${c.label} must be a date (YYYY-MM-DD or DD/MM/YYYY)` }; }
    case 'email': return EMAIL.test(v) && v.length <= 200 ? { value: v.toLowerCase() } : { error: `${c.label} isn’t a valid email` };
    case 'phone': { const d = v.replace(/[^\d+]/g, ''); return /^(\+?234|0)?[789][01]\d{8}$/.test(d) || /^\+\d{8,15}$/.test(d) ? { value: toIntl(d) } : { error: `${c.label} isn’t a valid phone number` }; }
    case 'bool': return /^(y|yes|true|1)$/i.test(v) ? { value: true } : /^(n|no|false|0)$/i.test(v) ? { value: false } : { error: `${c.label} must be yes or no` };
    case 'enum': { const k = v.toLowerCase().replace(/[\s-]+/g, '_'); const hit = c.values!.find((x) => x === k || x.replace(/_/g, '') === k.replace(/_/g, '')); return hit ? { value: hit } : { error: `${c.label} must be one of: ${c.values!.join(', ')}` }; }
  }
}
export type Ctx = { propertyId?: string; projectId?: string };
export type RowResult = { row: number; data: Record<string, any>; errors: string[]; warnings: string[] };

/** Row-by-row check against the template and what already exists. Saves nothing. */
export async function validate(user: any, kind: Kind, rows: string[][], ctx: Ctx) {
  assertKind(user, kind);
  const t = TEMPLATES[kind];
  if (t.needs === 'property' && !ctx.propertyId) throw badRequest('Choose the property to import into');
  if (t.needs === 'project' && !ctx.projectId) throw badRequest('Choose the project to import into');
  if (ctx.propertyId) await mustAccess(user.id, ctx.propertyId, kind === 'expenses' ? 'finance' : kind === 'tenancies' ? 'tenants' : 'property');
  if (ctx.projectId) await mustProject(user.id, ctx.projectId, 'inventory');
  if (rows.length < 2) throw badRequest('The file has no rows under the header', 'EMPTY');
  if (rows.length - 1 > MAX_ROWS) throw badRequest(`Up to ${MAX_ROWS} rows per import. Split the file.`, 'TOO_MANY');
  const { idx, missing, ignored } = mapHeaders(kind, rows[0]);
  if (missing.length) throw badRequest(`Missing column${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}. Download the template to see the headers.`, 'MISSING_COLUMNS');
  const out: RowResult[] = rows.slice(1).map((r, i) => {
    const data: Record<string, any> = {}; const errors: string[] = [];
    for (const c of t.cols) { if (idx[c.key] == null) { data[c.key] = null; continue; } const x = cast(c, r[idx[c.key]] ?? ''); if (x.error) errors.push(x.error); else data[c.key] = x.value; }
    return { row: i + 2, data, errors, warnings: [] };
  });
  // Cross-row and existing-data checks.
  const dupes = (key: string, label: string, existing: Set<string>) => {
    const seen = new Map<string, number>();
    for (const r of out) { const v = r.data[key]; if (!v) continue; const k = String(v).toLowerCase(); if (existing.has(k)) r.errors.push(`${label} “${v}” already exists`); else if (seen.has(k)) r.errors.push(`${label} “${v}” repeats row ${seen.get(k)}`); else seen.set(k, r.row); }
  };
  if (kind === 'units' || kind === 'tenancies' || kind === 'expenses') {
    const { data: units } = await db.from('units').select('id, label, status').eq('property_id', ctx.propertyId!);
    const byLabel = new Map((units ?? []).map((u: any) => [String(u.label).toLowerCase(), u]));
    if (kind === 'units') dupes('label', 'Unit', new Set(byLabel.keys()));
    else {
      const { data: act } = kind === 'tenancies' ? await db.from('tenancies').select('unit_id').eq('property_id', ctx.propertyId!).eq('status', 'active') : { data: [] as any[] };
      const occupied = new Set((act ?? []).map((x: any) => x.unit_id));
      const taken = new Map<string, number>();
      for (const r of out) {
        if (!r.data.unit) { if (kind === 'tenancies' && (units ?? []).length > 1) r.errors.push('Unit is required for a property with several units'); continue; }
        const u = byLabel.get(String(r.data.unit).toLowerCase());
        if (!u) { r.errors.push(`No unit called “${r.data.unit}” in this property`); continue; }
        r.data.unit_id = u.id;
        if (kind === 'tenancies') {
          if (occupied.has(u.id)) r.errors.push(`${r.data.unit} already has an active tenant`);
          else if (taken.has(u.id)) r.errors.push(`${r.data.unit} is also in row ${taken.get(u.id)}`); else taken.set(u.id, r.row);
        }
      }
    }
    if (kind === 'tenancies') for (const r of out) {
      if (!r.data.tenant_email && !r.data.tenant_phone) r.errors.push('Add an email or phone so the tenant can be linked');
      if (r.data.lease_end && r.data.lease_start && r.data.lease_end <= r.data.lease_start) r.errors.push('Lease end must be after lease start');
      if (r.data.rent === 0) r.errors.push('Rent must be more than zero');
    }
    if (kind === 'expenses') for (const r of out) if (r.data.amount === 0) r.errors.push('Amount must be more than zero');
  }
  if (kind === 'dev_units') {
    const { data: ex } = await db.from('dev_units').select('unit_no').eq('project_id', ctx.projectId!);
    dupes('unit_no', 'Unit', new Set((ex ?? []).map((x: any) => String(x.unit_no).toLowerCase())));
    for (const r of out) if (r.data.price === 0) r.errors.push('Price must be more than zero');
  }
  if (kind === 'properties') {
    const { data: ex } = await db.from('properties').select('title, address').eq('owner_id', user.id).neq('status', 'archived');
    const have = new Set((ex ?? []).map((p: any) => `${p.title}|${p.address}`.toLowerCase()));
    for (const r of out) if (have.has(`${r.data.title}|${r.data.address}`.toLowerCase())) r.warnings.push('You already have a property with this title and address');
  }
  if (kind === 'leads' || kind === 'contacts') {
    const table = kind === 'leads' ? 'agent_leads' : 'agent_contacts';
    const { data: ex } = await db.from(table).select('phone, email').eq('owner_id', user.id).limit(10000);
    const phones = new Set((ex ?? []).map((x: any) => x.phone && toIntl(x.phone)).filter(Boolean)); const emails = new Set((ex ?? []).map((x: any) => x.email?.toLowerCase()).filter(Boolean));
    for (const r of out) {
      if (!r.data.phone && !r.data.email) r.errors.push('Add a phone or email');
      if ((r.data.phone && phones.has(r.data.phone)) || (r.data.email && emails.has(r.data.email))) r.warnings.push('Looks like someone you already have; it will be added again');
      if (kind === 'leads' && r.data.budget_min != null && r.data.budget_max != null && r.data.budget_max < r.data.budget_min) r.errors.push('Budget to is less than budget from');
    }
  }
  const valid = out.filter((r) => !r.errors.length).length;
  return { kind, columns: t.cols.map((c) => ({ key: c.key, label: c.label, found: idx[c.key] != null })), ignored, rows: out, total: out.length, valid, invalid: out.length - valid };
}

// ───────── Commit / undo ─────────
const today = () => new Date().toISOString().slice(0, 10);
export async function commit(user: any, kind: Kind, rows: string[][], ctx: Ctx, fileName: string | null) {
  const v = await validate(user, kind, rows, ctx);
  const ok = v.rows.filter((r) => !r.errors.length);
  if (!ok.length) throw badRequest('No valid rows to import. Fix the errors and upload again.', 'NOTHING_VALID');
  const created: { table: string; id: string }[] = [];
  const track = (table: string, data: any[] | null) => { for (const x of data ?? []) created.push({ table, id: x.id }); };
  const d = (r: RowResult) => r.data;
  if (kind === 'properties') {
    if (!heldRoles(user).includes('agent')) { await assertCapacity(user, 'properties', ok.length); await assertCapacity(user, 'units', ok.length); }
    for (const r of ok) {
      const { data: p, error } = await db.from('properties').insert({ owner_id: user.id, title: d(r).title, address: d(r).address, area: d(r).area, city: d(r).city ?? 'Lagos', state: d(r).state ?? 'Lagos',
        property_type: d(r).property_type ?? 'apartment', bedrooms: d(r).bedrooms ?? 0, bathrooms: d(r).bathrooms ?? 0, price_kobo: d(r).rent, price_period: d(r).price_period ?? 'year', description: d(r).description, status: 'unlisted' }).select('id').single();
      if (error) { r.errors.push('Could not save'); continue; }
      track('properties', [p]);
      const { data: u } = await db.from('units').insert({ property_id: p.id, label: 'Main', rent_kobo: d(r).rent, bedrooms: d(r).bedrooms, bathrooms: d(r).bathrooms ?? 1, status: 'vacant', vacant_since: today() }).select('id');
      track('units', u);
    }
  } else if (kind === 'units') {
    await assertCapacity(user, 'units', ok.length);
    const { data, error } = await db.from('units').insert(ok.map((r) => ({ property_id: ctx.propertyId, label: d(r).label, floor: d(r).floor, unit_type: d(r).unit_type ?? 'other', bedrooms: d(r).bedrooms, bathrooms: d(r).bathrooms ?? 1,
      rent_kobo: d(r).rent ?? 0, size_sqm: d(r).size_sqm, status: 'vacant', vacant_since: today() }))).select('id');
    if (error) throw error.code === '23505' ? badRequest('A unit with one of those labels was added meanwhile. Check again.') : error;
    track('units', data);
    await db.from('properties').update({ unit_mode: 'mixed' }).eq('id', ctx.propertyId!).eq('unit_mode', 'single');
  } else if (kind === 'tenancies') {
    const { data: prop } = await db.from('properties').select('owner_id').eq('id', ctx.propertyId!).single();
    const { data: units } = await db.from('units').select('id, label').eq('property_id', ctx.propertyId!);
    for (const r of ok) {
      const unitId = d(r).unit_id ?? ((units ?? []).length === 1 ? units![0].id : null);
      const ors = [d(r).tenant_email && `email.eq.${d(r).tenant_email}`, d(r).tenant_phone && `phone.eq.${d(r).tenant_phone}`].filter(Boolean).join(',');
      const { data: acc } = await db.from('profiles').select('id, role').or(ors).limit(1).maybeSingle();
      const due = d(r).next_due ?? d(r).lease_start;
      const { data: t, error } = await db.from('tenancies').insert({ property_id: ctx.propertyId, unit_id: unitId, unit_label: (units ?? []).find((u: any) => u.id === unitId)?.label ?? null, landlord_id: prop!.owner_id,
        tenant_id: acc?.role === 'tenant' ? acc.id : null, invite_name: d(r).tenant_name, invite_email: d(r).tenant_email, invite_phone: d(r).tenant_phone,
        lease_start: d(r).lease_start, lease_end: d(r).lease_end, rent_kobo: d(r).rent, frequency: d(r).frequency ?? 'yearly', next_due_date: due }).select('id').single();
      if (error) { r.errors.push('Could not save'); continue; }
      track('tenancies', [t]);
      const { data: rp } = await db.from('rent_payments').insert({ tenancy_id: t.id, amount_kobo: d(r).rent, due_date: due }).select('id'); track('rent_payments', rp);
      if (unitId) await db.from('units').update({ status: 'occupied', vacant_since: null }).eq('id', unitId);
    }
    await audit(ctx.propertyId!, user.id, 'tenancies.imported', { count: created.filter((c) => c.table === 'tenancies').length });
  } else if (kind === 'dev_units') {
    const p = await mustProject(user.id, ctx.projectId!, 'inventory');
    if (p.project.developer_id === user.id) await assertCapacity(user, 'units', ok.length);
    const { data, error } = await db.from('dev_units').insert(ok.map((r, i) => ({ project_id: ctx.projectId, unit_no: d(r).unit_no, kind: d(r).kind ?? 'unit', block: d(r).block, floor: d(r).floor, sector: d(r).sector,
      bedrooms: d(r).bedrooms, bathrooms: d(r).bathrooms, size_sqm: d(r).size_sqm ?? (d(r).plot_width_m && d(r).plot_length_m ? d(r).plot_width_m * d(r).plot_length_m : null), plot_width_m: d(r).plot_width_m, plot_length_m: d(r).plot_length_m,
      land_use: d(r).land_use, price_kobo: d(r).price, status: 'available', position: i }))).select('id');
    if (error) throw error.code === '23505' ? badRequest('One of those unit numbers was added meanwhile. Check again.') : error;
    track('dev_units', data);
    await audit(null, user.id, 'units.imported', { count: data?.length ?? 0 }, ctx.projectId);
  } else if (kind === 'leads') {
    const { data, error } = await db.from('agent_leads').insert(ok.map((r) => ({ owner_id: user.id, assigned_to: user.id, name: d(r).name, phone: d(r).phone, email: d(r).email, transaction_type: d(r).transaction_type, location: d(r).location,
      budget_min_kobo: d(r).budget_min, budget_max_kobo: d(r).budget_max, bedrooms: d(r).bedrooms, stage: d(r).stage ?? 'new', consent_marketing: d(r).consent_marketing ?? false, source: 'import', timeline: d(r).notes ?? null }))).select('id');
    if (error) throw error; track('agent_leads', data);
  } else if (kind === 'contacts') {
    const { data, error } = await db.from('agent_contacts').insert(ok.map((r) => ({ owner_id: user.id, category: d(r).category, name: d(r).name, phone: d(r).phone, email: d(r).email, company: d(r).company, notes: d(r).notes }))).select('id');
    if (error) throw error; track('agent_contacts', data);
  } else if (kind === 'expenses') {
    const { data, error } = await db.from('property_expenses').insert(ok.map((r) => ({ property_id: ctx.propertyId, unit_id: d(r).unit_id ?? null, recorded_by: user.id, category: d(r).category,
      classification: ['capex', 'renovation'].includes(d(r).category) ? 'capital' : d(r).category === 'mortgage' ? 'financing' : d(r).category === 'tax' ? 'tax' : 'operating',
      amount_kobo: d(r).amount, incurred_on: d(r).date, vendor: d(r).vendor, description: d(r).description, status: 'recorded' }))).select('id');
    if (error) throw error; track('property_expenses', data);
    await audit(ctx.propertyId!, user.id, 'expenses.imported', { count: data?.length ?? 0 });
  }
  const failed = ok.filter((r) => r.errors.length).length;
  const createdRows = ok.length - failed;
  const { data: job } = await db.from('import_jobs').insert({ user_id: user.id, kind, file_name: fileName, total_rows: v.total, created_rows: createdRows, skipped_rows: v.total - createdRows,
    created_ids: created, status: failed || v.invalid ? 'partial' : 'committed', errors: v.rows.filter((r) => r.errors.length).slice(0, 200).map((r) => ({ row: r.row, errors: r.errors })) }).select('id').maybeSingle();
  return { jobId: job?.id ?? null, created: createdRows, skipped: v.total - createdRows };
}

/** Removes what one import created, if within 24 hours and nothing has happened to it since (no paid rent, sales or deals). */
export async function undo(user: any, jobId: string) {
  const { data: j } = await db.from('import_jobs').select('*').eq('id', jobId).eq('user_id', user.id).maybeSingle();
  if (!j) throw badRequest('Import not found');
  if (j.status === 'undone') throw badRequest('Already undone');
  if (Date.now() - Date.parse(j.created_at) > UNDO_HOURS * 3600e3) throw badRequest(`Imports can be undone for ${UNDO_HOURS} hours`, 'TOO_LATE');
  const ids = (t: string) => (j.created_ids as any[]).filter((x) => x.table === t).map((x) => x.id);
  const ten = ids('tenancies');
  if (ten.length) { const { count } = await db.from('rent_payments').select('id', { count: 'exact', head: true }).in('tenancy_id', ten).eq('status', 'paid'); if (count) throw badRequest('Rent has been recorded on some imported tenancies. End them one by one instead.', 'IN_USE'); }
  const du = ids('dev_units');
  if (du.length) { const { count } = await db.from('dev_units').select('id', { count: 'exact', head: true }).in('id', du).neq('status', 'available'); if (count) throw badRequest('Some imported units are reserved or sold. Withdraw them one by one instead.', 'IN_USE'); }
  const pr = ids('properties');
  if (pr.length) { const { count } = await db.from('properties').select('id', { count: 'exact', head: true }).in('id', pr).neq('status', 'unlisted'); if (count) throw badRequest('Some imported properties have been published. Archive them one by one instead.', 'IN_USE'); }
  // Children first.
  for (const t of ['rent_payments', 'tenancies', 'property_expenses', 'agent_leads', 'agent_contacts', 'dev_units', 'units', 'properties']) {
    const list = ids(t); if (!list.length) continue;
    if (t === 'tenancies') { const { data: us } = await db.from('tenancies').select('unit_id').in('id', list); const uids = (us ?? []).map((x: any) => x.unit_id).filter(Boolean); await db.from('rent_payments').delete().in('tenancy_id', list); await db.from('tenancies').delete().in('id', list); if (uids.length) await db.from('units').update({ status: 'vacant', vacant_since: today() }).in('id', uids); continue; }
    await db.from(t).delete().in('id', list);
  }
  await db.from('import_jobs').update({ status: 'undone', undone_at: new Date().toISOString() }).eq('id', j.id);
  return { removed: (j.created_ids as any[]).length };
}

export async function templateXlsx(kind: Kind) {
  const t = TEMPLATES[kind]; const wb = new ExcelJS.Workbook(); wb.creator = 'RentCreeb';
  const ws = wb.addWorksheet(t.title.slice(0, 31));
  ws.addRow(t.cols.map((c) => c.label)); ws.addRow(t.cols.map((c) => c.example));
  ws.getRow(1).font = { bold: true }; ws.columns.forEach((c) => { c.width = 20; });
  const help = wb.addWorksheet('Instructions');
  help.addRow(['Column', 'Required', 'What to enter']); help.getRow(1).font = { bold: true };
  for (const c of t.cols) help.addRow([c.label, c.required ? 'Yes' : '', c.type === 'enum' ? `One of: ${c.values!.join(', ')}` : c.type === 'money' ? 'Amount in naira, numbers only' : c.type === 'date' ? 'YYYY-MM-DD or DD/MM/YYYY' : c.type === 'bool' ? 'yes or no' : c.type === 'phone' ? 'Nigerian or international number' : '']);
  help.addRow([]); help.addRow(['Delete the example row before uploading. Up to 1,000 rows. Nothing is saved until you review the preview and confirm.']);
  help.columns.forEach((c) => { c.width = 34; });
  return Buffer.from(await wb.xlsx.writeBuffer());
}
export const templateCsv = (kind: Kind) => `﻿${TEMPLATES[kind].cols.map((c) => c.label).join(',')}\r\n${TEMPLATES[kind].cols.map((c) => (/[,"]/.test(c.example) ? `"${c.example}"` : c.example)).join(',')}\r\n`;
