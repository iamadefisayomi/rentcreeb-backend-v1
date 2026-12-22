/** Payout account name check (offline): npx tsx --test tests/payout-name.test.ts */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sameName } from '../src/services/payoutName';

test('bank names that are the same person match, in any order, with middle names and initials', () => {
  assert.equal(sameName('OLUWOLE ADEFISAYOMI J', 'Adefisayomi Oluwole'), true);
  assert.equal(sameName('ADEBAYO, CHIDINMA GRACE', 'Chidinma Adebayo'), true);
  assert.equal(sameName('Ìbùkún Àdìsá', 'Ibukun Adisa'), true); // accents
  assert.equal(sameName('OKAFOR-EZE NNAMDI', 'Nnamdi Okafor Eze'), true);
});

test("someone else's account does not match", () => {
  assert.equal(sameName('MUSA IBRAHIM', 'Adefisayomi Oluwole'), false);
  assert.equal(sameName('OLUWOLE TUNDE', 'Adefisayomi Oluwole'), false); // shares only a surname
  assert.equal(sameName('QUICKCASH VENTURES LTD', 'Adefisayomi Oluwole'), false);
  assert.equal(sameName('', 'Adefisayomi Oluwole'), false);
});
