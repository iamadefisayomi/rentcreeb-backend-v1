/** Array-filter values (offline): npx tsx --test tests/array-values.test.ts */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { arrayValues } from '../src/lib/supabase';

test('array filter values cannot break or extend the Postgres array literal', () => {
  // Found by the DAST scan: these turned GET /roommates?area=… into a 500.
  assert.deepEqual(arrayValues(['"><script>', '{"$ne":null}', '${7*7}{{7*7}}']), ['><script>', '$ne:null', '$7*77*7']);
  assert.deepEqual(arrayValues(['wifi,pool']), ['wifipool']); // a comma can't smuggle in a second element
  assert.deepEqual(arrayValues(['a\\"b']), ['ab']);
});

test('normal values pass through; empties are dropped', () => {
  assert.deepEqual(arrayValues(['Lekki Phase 1', ' Yaba ', '', '{}', 'O\'Neil St']), ['Lekki Phase 1', 'Yaba', 'O\'Neil St']);
});
