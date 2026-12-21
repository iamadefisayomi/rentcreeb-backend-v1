import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonical, identityHash, isRealNinHash, BLOCK_DAYS } from '../src/services/closedIdentities';
import { privateFilesOf } from '../src/services/deletedRecords';
import { managerMay } from '../src/routes/admin/access';

test('rejoin block lasts 3 months', () => {
  assert.equal(BLOCK_DAYS, 90);
});

test('the same email or phone in any spelling gives the same fingerprint', () => {
  assert.equal(identityHash('email', ' Someone@Gmail.com '), identityHash('email', 'someone@gmail.com'));
  assert.equal(canonical('phone', '0803 123 4567'), '+2348031234567');
  assert.equal(identityHash('phone', '08031234567'), identityHash('phone', '+234 803 123 4567'));
  assert.notEqual(identityHash('email', 'a@b.co'), identityHash('phone', 'a@b.co'));
  assert.match(identityHash('email', 'a@b.co'), /^[0-9a-f]{64}$/);
});

test('gmail dots, +tags and googlemail.com cannot dodge the block', () => {
  assert.equal(canonical('email', 'Some.One+test@Gmail.com'), 'someone@gmail.com');
  assert.equal(canonical('email', 'someone@googlemail.com'), 'someone@gmail.com');
  assert.equal(identityHash('email', 's.o.m.e.one@gmail.com'), identityHash('email', 'someone@gmail.com'));
  // Other providers keep dots and tags (they can be different inboxes there).
  assert.equal(canonical('email', 'a.b+x@yahoo.com'), 'a.b+x@yahoo.com');
});

test('only real NIN fingerprints are blocked (not admin/manual/erased placeholders)', () => {
  assert.equal(isRealNinHash('a'.repeat(64)), true);
  assert.equal(isRealNinHash('manual:123'), false);
  assert.equal(isRealNinHash('admin:1:2'), false);
  assert.equal(isRealNinHash('erased:abc'), false);
  assert.equal(isRealNinHash('ninja:abc'), false);
  assert.equal(isRealNinHash(null), false);
});

test('the forensic record lists every kept private file once', () => {
  const files = privateFilesOf({
    verifications: [
      { selfie_path: 'v/1.jpg', document_path: null, nimc_files: [{ field: 'photo', path: 'n/1.jpg' }] },
      { selfie_path: 'v/1.jpg', document_path: 'd/2.pdf', nimc_files: null },
    ],
    documents: [{ storage_path: 'u/3.pdf' }],
    artisanDocuments: [{ storage_path: 'a/4.pdf' }],
  });
  assert.deepEqual(files.sort(), ['a/4.pdf', 'd/2.pdf', 'n/1.jpg', 'u/3.pdf', 'v/1.jpg']);
  assert.deepEqual(privateFilesOf(null), []);
});

test('managers cannot open deleted-account records or lift a rejoin block', () => {
  assert.equal(managerMay('GET', '/deleted-accounts'), false);
  assert.equal(managerMay('GET', '/deleted-accounts/7d1f2c9e-1111-4a2b-9c3d-123456789abc'), false);
  assert.equal(managerMay('POST', '/users/7d1f2c9e-1111-4a2b-9c3d-123456789abc/lift-rejoin-block'), false);
  assert.equal(managerMay('GET', '/users/7d1f2c9e-1111-4a2b-9c3d-123456789abc'), true);
});
