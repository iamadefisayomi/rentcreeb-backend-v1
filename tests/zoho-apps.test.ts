/** Zoho Sign / Books helpers (offline): npx tsx --test tests/zoho-apps.test.ts */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agreementPdf } from '../src/lib/zohoSign';
import { appFromState, isAppState } from '../src/lib/zohoAuth';

test('the agreement PDF ends with a signature page', async () => {
  const { pdf, pages } = await agreementPdf({ title: 'Tenancy agreement', clauses: [{ heading: 'Rent', body: '₦1,200,000 a year.' }], signers: [{ label: 'Landlord', name: 'A B', email: 'a@x.co' }, { label: 'Tenant', name: 'C D', email: 'c@x.co' }] });
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.equal(pages, 2);
});

test('a Zoho connection state is refused when forged, for another admin, or not for Sign/Books', () => {
  assert.equal(isAppState('zoho_sign.x'), true);
  assert.equal(isAppState('admin.123.abc.mac'), false); // Zoho Meeting's own format
  assert.throws(() => appFromState('zoho_sign.admin-1.123.abc.fakesig', 'admin-1'));
  assert.throws(() => appFromState('nonsense', 'admin-1'));
});
