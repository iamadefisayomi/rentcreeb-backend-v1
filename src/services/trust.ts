import { db } from '../lib/supabase';

/**
 * Trust levels (migration 048, master plan §13). Each badge describes exactly what was checked, with a date where it
 * has one, and a plain-language limit ("what this does not mean"). Used by listing pages, profiles and the Trust Centre.
 */
export type TrustLevel = { key: string; label: string; achieved: boolean; detail: string; date: string | null; limits: string };

const LIMITS: Record<string, string> = {
  registered: 'Anyone can create an account.',
  contact: 'Confirms a working phone number, nothing more.',
  identity: 'Confirms who the person is. It does not prove they own a property.',
  business: 'Confirms the business documents shown to RentCreeb. It is not an endorsement of the business.',
  authority: 'Confirms the lister showed authority to advertise this property. It does not guarantee the title.',
  inspection: 'An inspection covers what is listed in its scope on that date. It may not find every defect.',
  history: 'Counts completed transactions on RentCreeb only.',
};
const BASIS: Record<string, string> = { owner: 'the owner', agent_mandate: 'an agent with the owner’s written authority', manager_contract: 'a property manager under contract with the owner' };

async function count(table: string, build: (q: any) => any) {
  try { const { count: n, error } = await build(db.from(table).select('id', { count: 'exact', head: true })); return error ? 0 : n ?? 0; } catch { return 0; }
}

/** Completed RentCreeb transactions involving the user (inspections, repairs, stays, rent paid in the app). */
export async function transactionCount(userId: string) {
  const [insp, jobs, stays, rent] = await Promise.all([
    count('bookings', (q) => q.eq('status', 'completed').or(`host_id.eq.${userId},tenant_id.eq.${userId}`)),
    count('jobs', (q) => q.eq('status', 'completed').or(`artisan_id.eq.${userId},landlord_id.eq.${userId},tenant_id.eq.${userId}`)),
    count('shortlet_bookings', (q) => q.eq('status', 'completed').or(`host_id.eq.${userId},guest_id.eq.${userId}`)),
    count('payments', (q) => q.eq('purpose', 'rent').eq('status', 'success').eq('user_id', userId)),
  ]);
  return insp + jobs + stays + rent;
}

/** A person's trust levels. */
export async function userTrust(userId: string): Promise<{ levels: TrustLevel[]; transactions: number; openReports: number } | null> {
  const { data: p } = await db.from('profiles').select('*').eq('id', userId).maybeSingle();
  if (!p) return null;
  const [tx, reports] = await Promise.all([transactionCount(userId), count('reports', (q) => q.eq('agent_id', userId).in('status', ['open', 'investigating']))]);
  const business = p.business_status === 'verified';
  const levels: TrustLevel[] = [
    { key: 'registered', label: 'Account registered', achieved: true, detail: `Member since ${new Date(p.created_at).toLocaleDateString('en-NG', { month: 'long', year: 'numeric' })}`, date: p.created_at, limits: LIMITS.registered },
    { key: 'contact', label: 'Contact verified', achieved: !!p.phone_verified, detail: p.phone_verified ? 'Phone number confirmed with a one-time code' : 'Phone number not confirmed yet', date: null, limits: LIMITS.contact },
    { key: 'identity', label: 'Identity verified', achieved: !!p.nin_verified, detail: p.nin_verified ? 'NIN checked and matched to a live selfie' : 'Identity not verified yet', date: p.nin_verified_at ?? null, limits: LIMITS.identity },
    { key: 'business', label: 'Business verified', achieved: business, detail: business ? (p.business_note ? `Reviewed: ${p.business_note}` : 'Business registration documents reviewed by RentCreeb') : p.business_status === 'submitted' ? 'Business documents under review' : 'No business verification', date: p.business_verified_at ?? null, limits: LIMITS.business },
    { key: 'history', label: 'Transaction history', achieved: tx > 0, detail: tx ? `${tx} completed transaction${tx === 1 ? '' : 's'} on RentCreeb` : 'No completed RentCreeb transactions yet', date: null, limits: LIMITS.history },
  ];
  return { levels, transactions: tx, openReports: reports };
}

/** Trust Centre for one listing: the lister's levels plus authority review, inspection and freshness. */
export async function listingTrust(propertyId: string) {
  const { data: p } = await db.from('properties').select('*').eq('id', propertyId).maybeSingle();
  if (!p) return null;
  const owner = await userTrust(p.owner_id);
  const authority = p.authority_status === 'reviewed';
  const inspected = !!p.inspected_at;
  const listing: TrustLevel[] = [
    { key: 'authority', label: 'Listing authority reviewed', achieved: authority,
      detail: authority ? `RentCreeb reviewed that this is listed by ${BASIS[p.authority_basis] ?? 'someone with authority to advertise it'}${p.authority_note ? ` (${p.authority_note})` : ''}` : p.authority_status === 'submitted' ? 'Authority documents under review' : 'Not reviewed yet',
      date: p.authority_reviewed_at ?? null, limits: LIMITS.authority },
    { key: 'inspection', label: 'Property inspected', achieved: inspected,
      detail: inspected ? `Inspected ${new Date(p.inspected_at).toLocaleDateString('en-NG', { day: 'numeric', month: 'long', year: 'numeric' })}. Scope: ${p.inspection_scope ?? 'not stated'}.${p.inspection_findings ? ` Findings: ${p.inspection_findings}` : ''}` : 'Not inspected by RentCreeb',
      date: p.inspected_at ?? null, limits: LIMITS.inspection },
  ];
  return {
    listing, owner: owner?.levels ?? [], ownerTransactions: owner?.transactions ?? 0, openReports: owner?.openReports ?? 0,
    lastUpdated: p.updated_at ?? p.created_at, listedSince: p.created_at,
    disclaimer: 'Badges show only what was checked. Always inspect before paying, pay only through RentCreeb, and report anything that looks wrong.',
  };
}

/** Compact badge keys for cards and profiles. */
export async function badgeKeys(userId: string) {
  const t = await userTrust(userId);
  return (t?.levels ?? []).filter((l) => l.achieved && l.key !== 'registered').map((l) => l.key);
}
