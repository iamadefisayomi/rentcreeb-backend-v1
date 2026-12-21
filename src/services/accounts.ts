import { db } from '../lib/supabase';
import { badRequest, conflict } from '../lib/errors';
import { eraseOnClose } from './dataRights';
import { logger } from '../lib/logger';
import { recordClosedIdentities } from './closedIdentities';
import { snapshotAccount } from './deletedRecords';

/**
 * Deactivates and anonymises an account rather than hard-deleting it, so payments, tenancies, bookings and reviews
 * that other users depend on stay intact. Sign-in is blocked by banning the auth user.
 * Used by Settings → Delete Account and by admins handling data-deletion requests.
 */
export async function closeAccount(
  uid: string,
  opts: { force?: boolean; by?: 'user' | 'admin'; adminId?: string; reason?: string; ip?: string; userAgent?: string } = {},
) {
  const [wallet, bookings] = await Promise.all([
    db.from('wallets').select('available_kobo').eq('user_id', uid).maybeSingle(),
    db.from('bookings').select('id', { count: 'exact', head: true }).or(`tenant_id.eq.${uid},host_id.eq.${uid}`).in('status', ['paid', 'confirmed']),
  ]);
  if (!opts.force && Number(wallet.data?.available_kobo ?? 0) > 0) throw conflict('Withdraw your wallet balance before deleting your account', 'BALANCE_REMAINING');
  if (!opts.force && (bookings.count ?? 0) > 0) throw conflict('You have upcoming inspections. Complete or cancel them first.', 'ACTIVE_BOOKINGS');

  // Forensic record for full admins, before anything is erased (services/deletedRecords). Stops here if not saved.
  await snapshotAccount(uid, { kind: 'closed', by: opts.by ?? 'user', adminId: opts.adminId, reason: opts.reason, ip: opts.ip, userAgent: opts.userAgent });

  // The email, phone and NIN can't open a new account for 3 months (services/closedIdentities): fingerprinted now,
  // before the erasure below removes them.
  const [prof, auth, nins] = await Promise.all([
    db.from('profiles').select('email, phone').eq('id', uid).maybeSingle(),
    db.auth.admin.getUserById(uid),
    db.from('verifications').select('nin_hash').eq('user_id', uid),
  ]);
  const au: any = auth.data?.user;
  await recordClosedIdentities(uid, {
    emails: [prof.data?.email, au?.email, ...((au?.identities ?? []) as any[]).map((i) => i.identity_data?.email)],
    phones: [prof.data?.phone, au?.phone],
    ninHashes: (nins.data ?? []).map((v) => v.nin_hash),
  });

  await db.from('properties').update({ status: 'archived' }).eq('owner_id', uid).neq('status', 'archived');
  // Removed from the live app now (services/dataRights); the forensic record above keeps a copy for full admins.
  await eraseOnClose(uid);
  await db.from('profiles').update({
    first_name: 'Deleted', last_name: 'User', email: null, phone: null, avatar_url: null, bio: null, username: null,
    gender: null, date_of_birth: null, agency_name: null, license_number: null, location: null, expo_push_token: null,
    nin_verified: false, privacy_prefs: {}, notification_prefs: {},
    is_suspended: true, deleted_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  }).eq('id', uid);
  const { error } = await db.auth.admin.updateUserById(uid, { email: `deleted+${uid}@users.invalid`, ban_duration: '876000h', user_metadata: {} });
  if (error) throw badRequest(error.message);
  // Google / Apple logins still hold the real email, and Supabase would refuse that email for any new account
  // forever; they go now (the block above covers the 3 months). Needs migration 068.
  const { error: re } = await db.rpc('release_closed_account_logins', { uid });
  if (re) logger.warn({ err: re.message, uid }, 'closed account: social logins not released (run migration 068)');
}
