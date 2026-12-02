import { db } from '../lib/supabase';

/**
 * Teams (migration 049, master plan §2): an owner's team members may act on the owner's listings and operations,
 * limited by named permissions. Every action is still made by (and logged under) the member's own account.
 */
export type Permission = 'listings' | 'bookings' | 'tenancies' | 'finance' | 'jobs' | 'customers' | 'team' | 'leads' | 'offers' | 'marketing' | 'compliance';
export const PERMISSIONS: Permission[] = ['listings', 'bookings', 'tenancies', 'finance', 'jobs', 'customers', 'team', 'leads', 'offers', 'marketing', 'compliance'];

/** True when `userId` is the owner, or an active member of the owner's team with `perm`. Fails closed. */
export async function teamAccess(userId: string, ownerId: string, perm: Permission): Promise<boolean> {
  if (userId === ownerId) return true;
  try {
    const { data } = await db.from('team_members').select('permissions, teams!inner(owner_id)').eq('user_id', userId).eq('status', 'active').eq('teams.owner_id', ownerId).maybeSingle();
    return !!data && (data.permissions ?? []).includes(perm);
  } catch { return false; }
}

/** Every role the account holds (the active one first). */
export const heldRoles = (p: { role: string; roles?: string[] | null }) => [...new Set([p.role, ...(p.roles ?? [])].filter(Boolean))];
