// Agreement templates (migration 065): the catalogue, role filtering, placeholders and filling. Pure functions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TEMPLATES, fill, fillClauses, placeholders, statutoryNoticeDays, templateByKey, templatesForRole, tenancyValues } from '../src/services/agreementTemplates.ts';

test('every template is well formed and keys are unique', () => {
  const keys = TEMPLATES.map((t) => t.key);
  assert.equal(new Set(keys).size, keys.length, 'duplicate template key');
  for (const t of TEMPLATES) {
    assert.ok(t.title && t.summary && t.category, t.key);
    assert.ok(t.roles.length > 0 && t.signatories.length > 0 && t.clauses.length > 0, t.key);
    for (const c of t.clauses) assert.ok(c.heading.trim() && c.body.trim(), `${t.key}: empty clause`);
    // A typo like {{name} or {name}} would print as-is: every brace must be a full placeholder.
    for (const c of t.clauses) assert.equal(`${c.heading} ${c.body}`.replace(/\{\{\w+\}\}/g, '').match(/[{}]/), null, `${t.key}: stray brace in "${c.heading}"`);
  }
});

test('each role sees the templates it needs, and only those', () => {
  const keysFor = (r: string) => templatesForRole(r).map((t) => t.key);
  for (const r of ['landlord', 'estate_manager', 'agent']) {
    for (const k of ['tenancy_agreement', 'guarantor_undertaking', 'notice_to_quit', 'notice_recover_possession']) assert.ok(keysFor(r).includes(k), `${r} should see ${k}`);
  }
  assert.ok(keysFor('tenant').includes('tenant_notice'));
  assert.ok(!keysFor('tenant').includes('notice_to_quit'), 'tenants do not serve notices to quit');
  assert.ok(!keysFor('tenant').includes('guarantor_undertaking'));
  assert.ok(keysFor('developer').includes('jv_agreement') && keysFor('developer').includes('reservation_agreement'));
  assert.ok(keysFor('artisan').includes('maintenance_contract') && keysFor('artisan').includes('service_agreement'));
  assert.ok(!keysFor('artisan').includes('tenancy_agreement'));
  assert.deepEqual(keysFor('admin'), []);
  for (const r of ['tenant', 'landlord', 'estate_manager', 'agent', 'developer', 'artisan', 'investor']) assert.ok(keysFor(r).length > 0, `${r} has templates`);
});

test('placeholders are listed once, in order, with labels', () => {
  const f = placeholders(templateByKey('guarantor_undertaking')!.clauses);
  const keys = f.map((x) => x.key);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(keys[0], 'date');
  assert.ok(keys.includes('liability_cap') && keys.includes('guarantor_name'));
  assert.equal(f.find((x) => x.key === 'liability_cap')!.label, 'Maximum liability (₦)');
  assert.equal(placeholders([{ heading: 'X', body: '{{some_new_field}}' }])[0].label, 'Some new field', 'a user-added placeholder gets a readable label');
});

test('filling leaves a blank line for anything missing and never prints braces', () => {
  assert.equal(fill('Rent ₦{{rent_amount}} to {{landlord_name}}', { rent_amount: '500,000' }), 'Rent ₦500,000 to ______________');
  assert.equal(fill('{{a}}', { a: '   ' }), '______________');
  const out = fillClauses(templateByKey('notice_to_quit')!.clauses, {});
  for (const c of out) assert.ok(!/\{\{|\}\}/.test(c.body + c.heading));
});

test('notice periods follow the Lagos Tenancy Law, and tenancy values fill the tenancy templates', () => {
  assert.equal(statutoryNoticeDays('monthly'), 30);
  assert.equal(statutoryNoticeDays('quarterly'), 90);
  assert.equal(statutoryNoticeDays('yearly'), 180);
  const v = tenancyValues({
    rent_kobo: 150_000_000, frequency: 'yearly', lease_start: '2026-01-01', lease_end: null, unit_label: 'Flat 2', invite_name: null,
    properties: { title: 'Palm Court', address: '4 Admiralty Way, Lekki', state: 'Lagos', caution_fee_kobo: 20_000_000 },
    landlord: { first_name: 'Ada', last_name: 'Obi' }, tenant: { first_name: 'Tunde', last_name: 'Bello' },
  });
  assert.equal(v.rent_amount, '1,500,000');
  assert.equal(v.caution_amount, '200,000');
  assert.equal(v.property_address, 'Flat 2, Palm Court, 4 Admiralty Way, Lekki');
  assert.equal(v.notice_days, '180');
  assert.equal(v.end_date, 'the end of the agreed term');
  const lease = fillClauses(templateByKey('tenancy_agreement')!.clauses, v).map((c) => c.body).join(' ');
  assert.ok(lease.includes('Ada Obi') && lease.includes('Tunde Bello') && lease.includes('1 January 2026'), lease.slice(0, 300));
});
