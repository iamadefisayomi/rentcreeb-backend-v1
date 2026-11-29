/**
 * Temporary accounts for an end-to-end website test (created with the admin API: no emails or texts are sent).
 *   npx tsx scripts/test-accounts.ts create   → prints {agent, tenant} with ids/emails/password, saved to .test-accounts.json
 *   npx tsx scripts/test-accounts.ts delete   → deletes both accounts and everything they created (cascade), then the file
 */
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { db } from '../src/lib/supabase';

const FILE = '.test-accounts.json';
const mode = process.argv[2];

async function create() {
  const tag = randomBytes(3).toString('hex');
  const password = `Rc-Test-${randomBytes(6).toString('hex')}9A`;
  const out: Record<string, { id: string; email: string }> = {};
  for (const [key, role, last] of [['agent', 'agent', 'Agent'], ['tenant', 'tenant', 'Tenant']] as const) {
    const email = `rc-test-${key}-${tag}@example.com`;
    const { data, error } = await db.auth.admin.createUser({
      email, password, email_confirm: true,
      user_metadata: { first_name: 'RC Test', last_name: last, role, signup_source: 'website' },
    });
    if (error || !data.user) throw new Error(`${key}: ${error?.message}`);
    await db.from('profiles').update({ onboarding_completed: true, phone_verified: true, bio: 'Temporary account for an automated website test. Safe to delete.' }).eq('id', data.user.id);
    out[key] = { id: data.user.id, email };
  }
  fs.writeFileSync(FILE, JSON.stringify({ ...out, password, createdAt: new Date().toISOString() }, null, 2));
  console.log(JSON.stringify({ ...out, password }));
}

async function remove() {
  if (!fs.existsSync(FILE)) { console.log('no test accounts recorded'); return; }
  const acc = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  for (const key of ['agent', 'tenant']) {
    const id = acc[key]?.id;
    if (!id) continue;
    // Listings, messages, documents… hang off the profile; remove the ones that don't cascade first.
    const { data: props } = await db.from('properties').select('id').eq('owner_id', id);
    for (const p of props ?? []) await db.from('properties').delete().eq('id', p.id);
    await db.from('conversations').delete().or(`participant_a.eq.${id},participant_b.eq.${id}`).then(() => undefined, () => undefined);
    const { error } = await db.auth.admin.deleteUser(id);
    console.log(key, id, error ? `NOT deleted: ${error.message}` : 'deleted');
  }
  fs.unlinkSync(FILE);
}

(mode === 'create' ? create() : mode === 'delete' ? remove() : Promise.reject(new Error('use create | delete'))).catch((e) => { console.error(e.message); process.exit(1); });
