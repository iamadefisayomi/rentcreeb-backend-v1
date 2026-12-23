import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import { sendEmail } from '../lib/email';
import { layout } from './mailing';

/**
 * Data subject rights under the Nigeria Data Protection Act 2023 (sections 34–38): access and portability (a full copy
 * of a person's data in a machine-readable file) and erasure (what account deletion removes beyond the profile).
^ * app docs/compliance/NDPA-2023.md lists what is kept after deletion and why.
 */

/** Version of the Terms and Privacy Policy a person accepts at sign-up (recorded with the date). */
export const LEGAL_VERSION = '2026-12-16';

/**
 * Tables holding a person's own data, with the columns that point at them. Staff-only columns (who reviewed, who
 * decided, internal admin notes) and secrets are left out: the export is what the person gave us or did, and what we
 * hold about them as a user.
 */
const SUBJECT_TABLES: Record<string, string[]> = {
  academy_progress: ['user_id'], agent_contacts: ['user_id'], agent_leads: ['customer_id'], agent_profiles: ['user_id'],
  app_feedback: ['user_id'], artisan_documents: ['user_id'], artisan_portfolio: ['user_id'], artisan_profiles: ['user_id'], artisan_references: ['user_id'],
  artisan_services: ['artisan_id'], assistant_conversations: ['user_id'], bank_accounts: ['user_id'], bill_items: ['tenant_id'], bills: ['landlord_id'],
  bookings: ['tenant_id', 'host_id'], calls: ['caller_id', 'callee_id'], career_applications: ['user_id'], co_tenancy_applications: ['applicant_id'],
  co_tenancy_members: ['user_id'], co_tenancy_obligations: ['user_id'], co_tenancy_payments: ['payer_id'], co_tenancy_posts: ['author_id'], co_tenancy_preferences: ['user_id'],
  conversations: ['participant_a', 'participant_b'], dev_projects: ['developer_id'], dev_reservations: ['buyer_id'], dev_watchlist: ['user_id'], escrows: ['payer_id'],
  facility_bookings: ['user_id'], job_invoices: ['customer_id', 'artisan_id'], job_quotes: ['artisan_id'], job_reviews: ['reviewer_id', 'reviewee_id'],
  jobs: ['tenant_id', 'landlord_id', 'artisan_id'], landlord_profiles: ['user_id'], lease_agreements: ['tenant_id', 'landlord_id'], maintenance_requests: ['tenant_id', 'landlord_id', 'reported_by'],
  manager_profiles: ['user_id'], messages: ['sender_id'], move_checklists: ['user_id'], notifications: ['user_id'], partner_leads: ['user_id'], payments: ['user_id'],
  promotions: ['user_id'], properties: ['owner_id'], property_offers: ['customer_id'], referrals: ['referrer_id', 'referee_id'], rent_certificates: ['user_id'],
  rental_applications: ['tenant_id'], rentsave_entries: ['user_id'], rentsave_plans: ['tenant_id'], reviews: ['reviewer_id', 'agent_id'], roommate_profiles: ['user_id'],
  saved_collections: ['user_id'], saved_properties: ['user_id'], saved_searches: ['user_id'], screening_requests: ['tenant_id'], shortlet_bookings: ['guest_id', 'host_id'],
  shortlet_reviews: ['guest_id'], subscriptions: ['agent_id'], support_tickets: ['user_id'], team_members: ['user_id'], tenancies: ['tenant_id', 'landlord_id'],
  tenant_profiles: ['user_id'], tenant_utility_accounts: ['user_id'], user_documents: ['user_id'], utility_orders: ['user_id'], verifications: ['user_id'],
  wallet_transactions: ['user_id'], wallets: ['user_id'], withdrawals: ['user_id'],
};
/** Never exported: hashes, encrypted values, one-time codes, tokens and gateway internals. */
const SECRET = /(^|_)(hash|enc|secret|token|password|otp|code_hash|access_code|recipient_code|api_key)$/i;
const strip = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).filter(([k]) => !SECRET.test(k)));

/** Everything RentCreeb holds about one person, as one JSON object. Tables that don't exist yet are skipped. */
export async function exportUserData(uid: string) {
  const { data: profile } = await db.from('profiles').select('*').eq('id', uid).maybeSingle();
  const { data: auth } = await db.auth.admin.getUserById(uid);
  const out: Record<string, unknown[]> = {};
  await Promise.all(Object.entries(SUBJECT_TABLES).map(async ([table, cols]) => {
    const q: any = (db as any).from(table).select('*').limit(5000);
    const { data, error } = await (cols.length === 1 ? q.eq(cols[0], uid) : q.or(cols.map((c) => `${c}.eq.${uid}`).join(',')));
    if (error) return; // table not created on this database yet
    if (data?.length) out[table] = data.map(strip);
  }));
  return {
    about: {
      generatedAt: new Date().toISOString(),
      controller: 'RentCreeb (rentcreeb.com)',
      law: 'Nigeria Data Protection Act 2023 — right of access and data portability',
      notes: [
        'Your NIN is never stored in full: only a one-way fingerprint and its last 3 digits.',
        'Identity photos (your selfie and the NIN record photo) are not included in this file. You can view them in the app under Settings → Identity Verification.',
        'Messages are the ones you sent. Conversations list who you talked to.',
      ],
    },
    profile: profile ? strip(profile) : null,
    signIn: auth?.user ? { email: auth.user.email, phone: auth.user.phone, createdAt: auth.user.created_at, lastSignInAt: auth.user.last_sign_in_at, providers: (auth.user.app_metadata as any)?.providers ?? [] } : null,
    data: out,
  };
}

/** Builds the export and emails it to the account's address as a JSON attachment. */
export async function emailDataExport(user: { id: string; email?: string | null; first_name?: string | null }) {
  if (!user.email) return false;
  const data = await exportUserData(user.id);
  const file = Buffer.from(JSON.stringify(data, null, 2)).toString('base64');
  const name = `rentcreeb-my-data-${new Date().toISOString().slice(0, 10)}.json`;
  const tables = Object.keys(data.data).length;
  const html = layout(`<p>Hi ${String(user.first_name ?? '').replace(/[<>&"']/g, '') || 'there'},</p>
    <p>As you asked, attached is a copy of the personal data RentCreeb holds about you (${tables} kinds of records), in a standard file (JSON) that you can open or move to another service.</p>
    <p>If anything in it is wrong, you can correct it in the app or reply to this email. You can also ask us to delete your account from Settings → Privacy Settings → Delete Account.</p>
    <p>If you did not ask for this, please contact support straight away.</p>`, { kind: 'service', preheader: 'Your RentCreeb data is attached' });
  return sendEmail(user.email, 'Your RentCreeb data', html, { key: 'email.data_export', sender: 'privacy', attachments: [{ filename: name, content: file }] });
}

/**
 * What closing an account removes from the live app: identity evidence, the NIN fingerprint, payout bank details,
 * uploaded documents, saved searches and notifications. A full copy is kept first in the forensic record for full
 * admins (services/deletedRecords), and the private files stay in storage for it. Records other people depend on
 * (payments, tenancies, bookings) stay, under the anonymised profile.
 */
export async function eraseOnClose(uid: string) {
  const step = async (label: string, fn: () => Promise<unknown>) => { try { await fn(); } catch (err) { logger.error({ err, uid, step: label }, 'account erasure step failed'); } };
  // The files stay in private storage for the forensic record (services/deletedRecords); the live rows let go of them.
  await step('identity evidence', async () => {
    await db.from('verifications').update({ selfie_path: null, document_path: null, nimc_files: null, nimc_record: null }).eq('user_id', uid);
  });
  await step('nin fingerprint', async () => {
    const { data } = await db.from('verifications').select('id').eq('user_id', uid);
    for (const v of data ?? []) await db.from('verifications').update({ nin_hash: `erased:${v.id}`, metadata: { erased_at: new Date().toISOString() } }).eq('id', v.id);
  });
  await step('documents', async () => {
    await db.from('user_documents').delete().eq('user_id', uid);
  });
  for (const t of ['bank_accounts', 'saved_searches', 'saved_properties', 'saved_collections', 'notifications', 'roommate_profiles', 'co_tenancy_preferences', 'tenant_utility_accounts'])
    await step(t, async () => { const { error } = await db.from(t).delete().eq('user_id', uid); if (error && !/does not exist|schema cache/.test(error.message)) throw new Error(error.message); });
  await step('mailing', () => db.from('mailing_contacts').update({ status: 'unsubscribed' }).eq('user_id', uid) as any);
}
