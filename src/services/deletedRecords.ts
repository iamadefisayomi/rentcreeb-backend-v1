import { db } from '../lib/supabase';
import { HttpError } from '../lib/errors';
import { logger } from '../lib/logger';

/**
 * Forensic record of a deleted account (migration 068). Before an account is closed or permanently deleted, everything
 * about the person is copied here as it was: profile, sign-in details (every email, phone and Google / Apple login),
 * every identity check with its NIN record and file paths, bank accounts, documents, wallet and payments. The files
 * themselves stay in private storage. The app shows the account as deleted; only full admins can open the record
 * (each view is audited).
 */
type Ctx = { kind: 'closed' | 'deleted'; by: 'user' | 'admin'; adminId?: string | null; reason?: string | null; ip?: string | null; userAgent?: string | null };

const rows = async (table: string, col: string, uid: string) => {
  const { data, error } = await db.from(table).select('*').eq(col, uid).limit(500);
  if (error && !/does not exist|schema cache/i.test(error.message)) logger.warn({ err: error.message, table }, 'deleted record: table not copied');
  return data ?? [];
};

/** Every private file path in the record (identity selfies / documents / NIMC photos, uploaded documents). */
export function privateFilesOf(s: any): string[] {
  const v = (s?.verifications ?? []).flatMap((x: any) => [x.selfie_path, x.document_path, ...(Array.isArray(x.nimc_files) ? x.nimc_files.map((f: any) => f?.path) : [])]);
  const d = [...(s?.documents ?? []), ...(s?.artisanDocuments ?? [])].map((x: any) => x.storage_path);
  return [...new Set([...v, ...d].filter((p): p is string => typeof p === 'string' && !!p))];
}

/** Takes the snapshot. Throws (and the deletion stops) when it can't be saved: a record is never lost. */
export async function snapshotAccount(uid: string, ctx: Ctx) {
  const [profile, auth, verifications, bank, documents, artisan, artisanDocuments, wallet, payments, withdrawals] = await Promise.all([
    db.from('profiles').select('*').eq('id', uid).maybeSingle().then((r) => r.data),
    db.auth.admin.getUserById(uid).then((r) => r.data?.user as any, () => null),
    rows('verifications', 'user_id', uid),
    rows('bank_accounts', 'user_id', uid),
    rows('user_documents', 'user_id', uid),
    db.from('artisan_profiles').select('*').eq('user_id', uid).maybeSingle().then((r) => r.data, () => null),
    rows('artisan_documents', 'user_id', uid),
    db.from('wallets').select('*').eq('user_id', uid).maybeSingle().then((r) => r.data, () => null),
    rows('payments', 'user_id', uid),
    rows('withdrawals', 'user_id', uid),
  ]);
  const { expo_push_token: _t, ...profileRest } = (profile ?? {}) as any;
  const snapshot = {
    profile: profile ? profileRest : null,
    auth: auth
      ? {
          email: auth.email ?? null, phone: auth.phone ?? null, createdAt: auth.created_at, lastSignInAt: auth.last_sign_in_at ?? null,
          emailConfirmedAt: auth.email_confirmed_at ?? null, providers: auth.app_metadata?.providers ?? [], metadata: auth.user_metadata ?? {},
          logins: (auth.identities ?? []).map((i: any) => ({ provider: i.provider, email: i.identity_data?.email ?? null, name: i.identity_data?.full_name ?? i.identity_data?.name ?? null, createdAt: i.created_at, lastSignInAt: i.last_sign_in_at })),
        }
      : null,
    verifications, bankAccounts: bank, documents, artisan, artisanDocuments, wallet, payments, withdrawals,
  };
  const p: any = profile ?? {};
  const { data, error } = await db.from('deleted_account_records').insert({
    user_id: uid, kind: ctx.kind, deleted_by: ctx.by, by_admin: ctx.adminId ?? null, reason: ctx.reason ?? null,
    name: [p.first_name, p.last_name].filter(Boolean).join(' ') || null, email: p.email ?? auth?.email ?? null, phone: p.phone ?? null, role: p.role ?? null,
    ip: ctx.ip ?? null, user_agent: ctx.userAgent?.slice(0, 300) ?? null, snapshot, file_paths: privateFilesOf(snapshot),
  }).select('id').single();
  if (error) {
    logger.error({ err: error.message, uid }, 'deleted record could not be saved: deletion stopped (run migration 068)');
    throw new HttpError(503, 'Account deletion is not available right now. Please try again later or contact RentCreeb Support.', 'RECORD_NOT_SAVED');
  }
  return data.id as string;
}
