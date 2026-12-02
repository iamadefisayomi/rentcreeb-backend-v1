// Sample data for the master-plan features (migrations 046–050) on the demo accounts:
// role plans & host plans, promotions & boost credits, trust badges (needs 048), multiple roles, teams (landlord@),
// referrals & credits, partner services & enquiries, and notifications so the app shows them.
//
//   node scripts/seed-master-plan.mjs           insert / refresh (safe to re-run; dates move with "now")
//   node scripts/seed-master-plan.mjs --clean   remove everything this script added
//
// Partners are clearly marked SAMPLE (example.com sites): replace them with real, vetted partners before launch.
// No payments, wallet money or Paystack activity are created.
import 'dotenv/config';
import { createHash } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const CLEAN = process.argv.includes('--clean');
const sid = (key) => { const h = createHash('sha1').update('rentcreeb-masterplan-seed:' + key).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`; };
const now = Date.now(), DAY = 864e5;
const at = (d) => new Date(now + d * DAY).toISOString();
const must = async (p, what) => { const { error } = await p; if (error) throw new Error(`${what}: ${error.message}`); };
const has = async (table, cols = 'id') => !(await db.from(table).select(cols).limit(1)).error;

const U = {
  landlord: '11111111-1111-4111-8111-111111111111', landlord2: '22222222-2222-4222-8222-222222222222',
  agent: '55555555-5555-4555-8555-555555555555', manager: '88888888-8888-4888-8888-888888888888',
  tenant: '33333333-3333-4333-8333-333333333333', tenant2: '44444444-4444-4444-8444-444444444444',
  artisan: '66666666-6666-4666-8666-666666666666', artisan2: '77777777-7777-4777-8777-777777777777',
};
const byEmail = async (email) => (await db.from('profiles').select('id').eq('email', email).maybeSingle()).data?.id ?? null;
U.developer = await byEmail('developer@rentcreeb.test'); U.developer2 = await byEmail('developer2@rentcreeb.test');
U.investor = await byEmail('investor@rentcreeb.test'); U.investor3 = await byEmail('investor3@rentcreeb.test');

const TEAM_LANDLORD = sid('team:landlord'), TEAM_AGENT = sid('team:agent');
const SUB_KEYS = ['landlord_professional', 'landlord_host', 'agent_host', 'manager_starter', 'developer_growth', 'investor_pro'];
const PARTNER_KEYS = ['movers', 'cleaners', 'fibre', 'insure', 'legal', 'valuer', 'furnish', 'cctv'];
const REFS = [['landlord', 'tenant2', 'rewarded'], ['landlord', 'investor3', 'pending'], ['agent', 'artisan2', 'rewarded'], ['tenant', 'developer2', 'pending']];

if (CLEAN) {
  await db.from('notifications').delete().like('data->>seed', 'masterplan');
  await db.from('partner_leads').delete().in('id', PARTNER_KEYS.flatMap((k) => [sid(`lead:${k}:1`), sid(`lead:${k}:2`)]));
  await db.from('partners').delete().in('id', PARTNER_KEYS.map((k) => sid(`partner:${k}`)));
  await db.from('promo_credit_ledger').delete().like('ref', 'seed-mp:%');
  await db.from('referrals').delete().in('id', REFS.map((r) => sid(`ref:${r[1]}`)));
  await db.from('promotions').delete().in('id', ['feat', 'boost', 'premium', 'spot', 'area', 'dev', 'art'].map((k) => sid(`promo:${k}`)));
  await db.from('team_members').delete().in('team_id', [TEAM_LANDLORD, TEAM_AGENT]);
  await db.from('teams').delete().in('id', [TEAM_LANDLORD, TEAM_AGENT]);
  await db.from('subscriptions').delete().in('id', SUB_KEYS.map((k) => sid(`sub:${k}`)));
  for (const id of Object.values(U).filter(Boolean)) { const { data: p } = await db.from('profiles').select('role').eq('id', id).maybeSingle(); if (p) await db.from('profiles').update({ roles: [p.role] }).eq('id', id); }
  if (await has('profiles', 'business_status')) await db.from('profiles').update({ business_status: 'none', business_note: null, business_verified_at: null }).in('id', [U.agent, U.landlord, U.manager]);
  if (await has('properties', 'authority_status')) await db.from('properties').update({ authority_status: 'none', authority_basis: null, authority_note: null, authority_reviewed_at: null, inspected_at: null, inspection_scope: null, inspection_findings: null }).in('owner_id', [U.agent, U.landlord]);
  console.log('Master-plan sample data removed.');
  process.exit(0);
}

const out = [];
// ───────── 1. Plans (046): landlord Professional (5 seats), host plans, manager, developer, investor ─────────
const { data: plans } = await db.from('subscription_plans').select('id, code');
const plan = (code) => plans.find((p) => p.code === code)?.id;
const subs = [
  ['landlord_professional', U.landlord, 'landlord_professional', 'monthly', 0],
  ['landlord_host', U.landlord, 'host_plus', 'monthly', 0],
  ['agent_host', U.agent, 'host_pro', 'yearly', 0],
  ['manager_starter', U.manager, 'manager_starter', 'monthly', 10],
  ['developer_growth', U.developer, 'developer_growth', 'monthly', 0],
  ['investor_pro', U.investor, 'investor_pro', 'monthly', 0],
].filter((s) => s[1] && plan(s[2]));
for (const [k, user, code, billing, extra] of subs) {
  // Never stack on a real subscription of the same kind: end any other active one first.
  const { data: others } = await db.from('subscriptions').select('id, subscription_plans!inner(audience)').eq('agent_id', user).eq('status', 'active').neq('id', sid(`sub:${k}`))
    .eq('subscription_plans.audience', (plans.find((p) => p.code === code) && code.split('_')[0]) || '');
  if (others?.length) await db.from('subscriptions').update({ status: 'expired' }).in('id', others.map((o) => o.id));
  await must(db.from('subscriptions').upsert({ id: sid(`sub:${k}`), agent_id: user, plan_id: plan(code), status: 'active', billing_cycle: billing, extra_units: extra,
    starts_at: at(-10), expires_at: at(billing === 'yearly' ? 355 : 20), carried_days: 0, created_at: at(-10) }), `subscription ${k}`);
}
out.push(`plans: ${subs.length} active (landlord Professional + Host Plus, agent Host Pro, manager Starter +10 units, developer Growth, investor Pro)`);

// ───────── 2. Multiple roles (049) ─────────
for (const [id, roles] of [[U.landlord, ['landlord', 'tenant']], [U.agent, ['agent', 'landlord']], [U.tenant, ['tenant', 'investor']], [U.manager, ['estate_manager', 'landlord']]])
  await must(db.from('profiles').update({ roles }).eq('id', id), 'roles');
out.push('roles: landlord@ (+tenant), agent@ (+landlord), tenant@ (+investor), manager@ (+landlord)');

// ───────── 3. Teams (049): landlord@ team with 2 active members + 1 invite; agent@ team inviting manager@ ─────────
await must(db.from('teams').upsert([{ id: TEAM_LANDLORD, owner_id: U.landlord, name: 'Okafor Properties', created_at: at(-30) }, { id: TEAM_AGENT, owner_id: U.agent, name: 'Okoro Realty', created_at: at(-20) }]), 'teams');
await db.from('team_members').delete().in('team_id', [TEAM_LANDLORD, TEAM_AGENT]);
await must(db.from('team_members').insert([
  { id: sid('tm:agent'), team_id: TEAM_LANDLORD, user_id: U.agent, permissions: ['listings', 'bookings'], status: 'active', invited_by: U.landlord, created_at: at(-25), joined_at: at(-24) },
  { id: sid('tm:landlord2'), team_id: TEAM_LANDLORD, user_id: U.landlord2, permissions: ['tenancies', 'finance'], status: 'active', invited_by: U.landlord, created_at: at(-15), joined_at: at(-14) },
  { id: sid('tm:invite'), team_id: TEAM_LANDLORD, invite_email: 'assistant@rentcreeb.test', permissions: ['listings'], status: 'invited', invited_by: U.landlord, created_at: at(-2) },
  { id: sid('tm:manager'), team_id: TEAM_AGENT, user_id: U.manager, permissions: ['listings', 'bookings'], status: 'invited', invited_by: U.agent, created_at: at(-1) },
]), 'team members');
out.push('teams: landlord@ "Okafor Properties" (agent@ active: listings+bookings, landlord2@ active: tenants+revenue, assistant@ invited) — 4 of 5 seats; agent@ "Okoro Realty" invited manager@');

// ───────── 4. Referrals & boost credits (050 + 047) ─────────
const codes = { landlord: 'ADEBAYO2A1F', agent: 'CHINEDU7C3E', tenant: 'TUNDE4F2A', manager: 'KEMI9B1D', tenant2: 'AMARA5E8C' };
for (const [k, code] of Object.entries(codes)) await db.from('profiles').update({ referral_code: code }).eq('id', U[k]).is('referral_code', null);
const refRows = REFS.filter(([a, b]) => U[a] && U[b]).map(([a, b, st], i) => ({ id: sid(`ref:${b}`), referrer_id: U[a], referee_id: U[b], status: st, reward_credits: st === 'rewarded' ? 2 : 0,
  qualified_at: st === 'rewarded' ? at(-5 - i) : null, created_at: at(-20 + i) }));
for (const r of refRows) { await db.from('referrals').delete().eq('referee_id', r.referee_id).neq('id', r.id); await must(db.from('referrals').upsert(r), 'referral'); }
const ledger = [
  ...refRows.filter((r) => r.status === 'rewarded').map((r) => ({ user_id: r.referrer_id, delta: 2, reason: 'Referral reward', ref: `seed-mp:referral:${r.id}`, created_at: r.qualified_at })),
  { user_id: U.agent, delta: 3, reason: 'Bought 3 Boosts', ref: 'seed-mp:pack:agent', created_at: at(-6) },
  { user_id: U.agent, delta: -1, reason: 'Used a boost', ref: 'seed-mp:use:agent', created_at: at(-2) },
  { user_id: U.landlord, delta: 3, reason: 'Bought 3 Boosts', ref: 'seed-mp:pack:landlord', created_at: at(-4) },
];
for (const l of ledger) await must(db.from('promo_credit_ledger').upsert(l, { onConflict: 'ref' }), 'credit ledger');
const { data: real } = await db.from('profiles').select('email, referral_code').in('id', Object.keys(codes).map((k) => U[k]));
out.push(`referrals: ${refRows.length} (codes ${(real ?? []).map((p) => `${p.email.split('@')[0]} ${p.referral_code}`).join(', ')}); boost credits: agent@ 2 bought + 2 referral, landlord@ 3 bought + 2 referral`);

// ───────── 5. Promotions (047) ─────────
const { data: prods } = await db.from('promotion_products').select('id, code, duration_days');
const prod = (c) => prods.find((p) => p.code === c);
const live = async (owner, listedIn) => { let q = db.from('properties').select('id, area').eq('owner_id', owner).eq('status', 'approved'); if (listedIn) q = q.eq('listed_in', listedIn); return (await q.limit(5)).data ?? []; };
const [agentRent, agentStay, landlordRent, landlordStay] = await Promise.all([live(U.agent, 'for-rent'), live(U.agent, 'short-let'), live(U.landlord, 'for-rent'), live(U.landlord, 'short-let')]);
const { data: proj } = await db.from('dev_projects').select('id').eq('developer_id', U.developer ?? '').eq('published', true).limit(1);
const promos = [
  ['feat', U.agent, 'featured_7', 'listing', agentRent[0], 'card', -2],
  ['boost', U.agent, 'boost_1', 'listing', agentRent[1], 'credit', -1],
  ['premium', U.agent, 'premium_7', 'listing', agentStay[0], 'card', -3],
  ['area', U.landlord, 'area_top_7', 'listing', landlordRent[0], 'card', -1],
  ['spot', U.landlord, 'spotlight_7', 'listing', landlordStay[0] ?? landlordRent[1], 'card', -2],
  ['dev', U.developer, 'dev_growth', 'project', proj?.[0], 'card', -5],
  ['art', U.artisan, 'artisan_featured_7', 'artisan', { id: U.artisan }, 'card', -1],
].filter(([, u, c, , t]) => u && prod(c) && t?.id);
await must(db.from('promotions').upsert(promos.map(([k, u, c, target, t, paid, start]) => ({
  id: sid(`promo:${k}`), user_id: u, product_id: prod(c).id, target, target_id: t.id, area: c === 'area_top_7' ? (t.area ?? 'Lekki Phase 1') : null,
  status: 'active', paid_with: paid === 'card' ? 'admin' : paid, starts_at: at(start), ends_at: at(start + prod(c).duration_days), price_kobo: 0, created_at: at(start),
}))), 'promotions');
out.push(`promotions: ${promos.length} live (featured, boost, premium stay, area top, homepage spotlight, developer campaign, featured artisan)`);

// ───────── 6. Partner services (050): SAMPLE partners + enquiries ─────────
const P = [
  ['movers', 'moving', 'Sample Movers Lagos', 'Packing, moving and same-day delivery within Lagos.', '10% off moves booked through RentCreeb', ['Lagos']],
  ['cleaners', 'cleaning', 'Sample Sparkle Cleaning', 'Move-in / move-out deep cleaning and shortlet turnovers.', 'Free fridge clean with any deep clean', ['Lagos', 'Abuja']],
  ['fibre', 'internet', 'Sample FibreNet', 'Home fibre installation in 72 hours.', 'Installation fee waived', ['Lagos', 'Abuja', 'Port Harcourt']],
  ['insure', 'insurance', 'Sample Home Cover', 'Contents and tenant insurance from ₦2,500 a month.', 'First month free', []],
  ['legal', 'legal', 'Sample Property Law Chambers', 'Lease review, title checks and tenancy disputes.', '₦15,000 lease review for RentCreeb users', ['Lagos']],
  ['valuer', 'valuation', 'Sample Estate Valuers', 'Valuation reports by registered estate surveyors.', null, ['Lagos', 'Abuja']],
  ['furnish', 'furniture', 'Sample Home Furnish', 'Furniture packages for new homes and shortlets.', '5% off full-home packages', ['Lagos']],
  ['cctv', 'security', 'Sample SafeHome CCTV', 'CCTV, alarms and smart locks, installed and monitored.', null, ['Lagos', 'Abuja']],
];
await must(db.from('partners').upsert(P.map(([k, category, name, description, offer, cities], i) => ({ id: sid(`partner:${k}`), category, name, description: `${description} (Sample partner for testing; replace with a real, vetted partner.)`,
  offer, website: 'https://example.com', email: null, phone: null, cities, active: true, sort_order: i, created_at: at(-40) }))), 'partners');
await must(db.from('partner_leads').upsert([
  { id: sid('lead:movers:1'), partner_id: sid('partner:movers'), user_id: U.tenant, note: '2-bedroom move from Yaba to Lekki this Saturday', status: 'new', created_at: at(-3) },
  { id: sid('lead:cleaners:1'), partner_id: sid('partner:cleaners'), user_id: U.landlord, note: 'Move-out clean for Flat 2 before the new tenant arrives', status: 'sent', created_at: at(-6) },
  { id: sid('lead:fibre:1'), partner_id: sid('partner:fibre'), user_id: U.tenant2, note: 'Fibre for a new flat in Lekki Phase 1', status: 'converted', created_at: at(-12) },
  { id: sid('lead:legal:1'), partner_id: sid('partner:legal'), user_id: U.landlord2, note: 'Review a 2-year lease before signing', status: 'sent', created_at: at(-8) },
]), 'partner leads');
out.push(`partners: ${P.length} SAMPLE partners + 4 enquiries`);

// ───────── 7. Trust (048, only when the migration is live) ─────────
if (await has('profiles', 'business_status')) {
  await must(db.from('profiles').update({ business_status: 'verified', business_note: 'CAC BN 3456789, business name matches ID', business_verified_at: at(-20) }).eq('id', U.agent), 'business agent');
  await must(db.from('profiles').update({ business_status: 'submitted', business_note: 'CAC RC 1234567 uploaded' }).eq('id', U.landlord), 'business landlord');
  const reviewed = [...agentRent.slice(0, 2), ...landlordRent.slice(0, 2), ...(landlordStay.slice(0, 1))];
  for (const [i, p] of reviewed.entries())
    await must(db.from('properties').update({ authority_status: 'reviewed', authority_basis: i < 2 ? 'agent_mandate' : 'owner', authority_note: i < 2 ? 'Signed mandate from the owner' : 'C of O in the owner’s name', authority_reviewed_at: at(-15 + i) }).eq('id', p.id), 'authority');
  if (landlordRent[2]) await must(db.from('properties').update({ authority_status: 'submitted', authority_basis: 'owner' }).eq('id', landlordRent[2].id), 'authority submitted');
  for (const [i, p] of [agentRent[0], landlordRent[0], landlordStay[0]].filter(Boolean).entries())
    await must(db.from('properties').update({ inspected_at: at(-10 - i * 7), inspection_scope: 'Walk-through of all rooms, plumbing, electrics, water supply and security; photos taken', inspection_findings: i === 1 ? 'Minor damp in the guest toilet; everything else as listed.' : 'As listed. No issues found.' }).eq('id', p.id), 'inspection');
  out.push('trust: agent@ business verified, landlord@ business under review, 5 listings authority-reviewed, 1 waiting, 3 inspected');
} else out.push('trust: SKIPPED (run migration 048, then run this script again)');

// ───────── 8. Notifications so the app shows the new things ─────────
const N = (user, type, title, body, d) => ({ id: sid(`notif:${title}:${user}`), user_id: user, type, title, body, data: { ...d, seed: 'masterplan' }, read_at: null, created_at: at(-0.2) });
await must(db.from('notifications').upsert([
  N(U.manager, 'announcement', 'Team invitation', 'Chinedu Okoro invited you to join Okoro Realty on RentCreeb. Open Team to accept.', { teamMemberId: sid('tm:manager') }),
  N(U.landlord, 'announcement', 'You earned referral credits 🎉', 'Someone you referred made their first payment. 2 boost credits were added to your account.', {}),
  N(U.agent, 'payment_success', 'Featured Listing is live', 'Your promotion runs for 7 days. It is shown with a "Sponsored" label.', { promotionId: sid('promo:feat') }),
  N(U.landlord, 'announcement', 'Team member joined', 'Chinedu Okoro joined your team.', {}),
]), 'notifications');
out.push('notifications: 4');

console.log(out.map((x) => '• ' + x).join('\n'));
console.log('\nDone. Remove it all with: node scripts/seed-master-plan.mjs --clean');
