/** WhatsApp webhook security (offline): npx tsx --test tests/whatsapp.test.ts */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { validWhatsappSignature } from '../src/lib/whatsapp';

test('only bodies signed with the app secret are accepted', () => {
  process.env.WHATSAPP_APP_SECRET = 'test-secret';
  const body = Buffer.from('{"entry":[]}');
  const sig = 'sha256=' + createHmac('sha256', 'test-secret').update(body).digest('hex');
  assert.equal(validWhatsappSignature(body, sig), true);
  assert.equal(validWhatsappSignature(Buffer.from('{"entry":[1]}'), sig), false); // body changed
  assert.equal(validWhatsappSignature(body, 'sha256=' + 'a'.repeat(64)), false);
  assert.equal(validWhatsappSignature(body, undefined), false);
  delete process.env.WHATSAPP_APP_SECRET;
  assert.equal(validWhatsappSignature(body, sig), false); // no secret set: nothing is trusted
});
