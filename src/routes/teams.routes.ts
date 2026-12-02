import { Router } from 'express';
import { z } from 'zod';
import { db, unwrap } from '../lib/supabase';
import { uuid, normalizePhone } from '../lib/common';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { authenticate } from '../middleware/auth';
import { notify } from '../services/notify';
import { sendEmail } from '../lib/email';
import { entitlements, audienceFor } from '../services/plans';
import { PERMISSIONS } from '../services/teams';

/**
 * Teams (migration 049). Owners invite people to help with their listings, bookings, tenancies or finance views; seats
 * come from the owner's plan (owner included). Invitees accept or decline; members can leave; owners can change
 * permissions or remove people.
 */
const r = Router();
r.use(authenticate);
const OWNER_ROLES = ['agent', 'landlord', 'estate_manager', 'developer', 'artisan'];
/** Artisan businesses (migration 051): team roles for technicians and office staff. */
const ARTISAN_ROLE = z.enum(['admin', 'operations', 'supervisor', 'technician', 'finance', 'support']);
const PERM = z.array(z.enum(PERMISSIONS as [string, ...string[]])).min(1).max(PERMISSIONS.length);
const name = (p: any) => [p?.first_name, p?.last_name].filter(Boolean).join(' ') || p?.email || 'RentCreeb user';
const PERSON = 'id, first_name, last_name, avatar_url, email, phone, role';

/** The role whose plan sets the seats: the active role if it can own a team, else the first business role held. */
const businessRole = (u: { role: string; roles?: string[] | null }) => (OWNER_ROLES.includes(u.role) ? u.role : (u.roles ?? []).find((r) => OWNER_ROLES.includes(r)) ?? null);
async function seatInfo(user: { id: string; role: string; roles?: string[] | null }, teamId: string | null) {
  const role = businessRole(user) ?? user.role;
  const ent = await entitlements({ id: user.id, role }, audienceFor(role));
  const limit = ent.limits.seats; // null = unlimited; owner counts as one seat
  const { count } = teamId ? await db.from('team_members').select('id', { count: 'exact', head: true }).eq('team_id', teamId).in('status', ['invited', 'active']) : { count: 0 };
  return { used: 1 + (count ?? 0), limit, plan: ent.plan?.name ?? 'Free' };
}
async function ownTeam(userId: string, create = false, label?: string) {
  const { data } = await db.from('teams').select('*').eq('owner_id', userId).maybeSingle();
  if (data || !create) return data;
  return unwrap(await db.from('teams').insert({ owner_id: userId, name: label ?? 'My team' }).select().single());
}

/** My team (as owner) with members and seats, and the teams I belong to or am invited to. */
r.get('/mine', async (req, res) => {
  const team = await ownTeam(req.user.id);
  // Invitations sent to my email / phone before I had an account: attach them to me now.
  const contact = [req.user.email ? `invite_email.ilike.${req.user.email}` : null, req.user.phone ? `invite_phone.eq.${req.user.phone}` : null].filter(Boolean).join(',');
  if (contact) await db.from('team_members').update({ user_id: req.user.id }).is('user_id', null).eq('status', 'invited').or(contact);
  const [members, mine] = await Promise.all([
    team ? db.from('team_members').select(`*, member:profiles!team_members_user_id_fkey(${PERSON})`).eq('team_id', team.id).in('status', ['invited', 'active']).order('created_at') : Promise.resolve({ data: [] as any[] }),
    db.from('team_members').select(`*, teams!inner(id, name, owner:profiles!teams_owner_id_fkey(${PERSON}))`).eq('user_id', req.user.id).in('status', ['invited', 'active']),
  ]);
  res.json({
    team, seats: businessRole(req.user as any) ? await seatInfo(req.user as any, team?.id ?? null) : null,
    members: (members.data ?? []).map((m: any) => ({ id: m.id, status: m.status, permissions: m.permissions, artisanRole: m.artisan_role ?? null, skills: m.skills ?? [], userId: m.user_id ?? null, name: m.member ? name(m.member) : m.invite_email ?? m.invite_phone, avatarUrl: m.member?.avatar_url ?? null, contact: m.invite_email ?? m.invite_phone ?? m.member?.email ?? null, joinedAt: m.joined_at })),
    memberships: (mine.data ?? []).map((m: any) => ({ id: m.id, status: m.status, permissions: m.permissions, artisanRole: m.artisan_role ?? null, teamName: m.teams?.name, owner: m.teams?.owner ? { id: m.teams.owner.id, name: name(m.teams.owner), avatarUrl: m.teams.owner.avatar_url, role: m.teams.owner.role } : null })),
  });
});

r.patch('/mine', async (req, res) => {
  const { name: n } = z.object({ name: z.string().trim().min(2).max(60) }).parse(req.body);
  const t = await ownTeam(req.user.id, true, n);
  await db.from('teams').update({ name: n }).eq('id', t.id);
  res.json({ ok: true });
});

/** Invite by email or phone (an existing account is notified now; otherwise the invite waits for them to sign up). */
r.post('/members', async (req, res) => {
  if (!businessRole(req.user as any)) throw forbidden('Teams are for agents, landlords, property managers, developers and artisan businesses');
  const b = z.object({ email: z.string().trim().email().max(200).optional(), phone: z.string().trim().max(20).optional(), permissions: PERM,
    artisanRole: ARTISAN_ROLE.optional(), skills: z.array(z.string().trim().max(60)).max(20).optional() }).refine((x) => x.email || x.phone, 'Enter an email or phone number').parse(req.body);
  const team = await ownTeam(req.user.id, true, `${name(req.user)}'s team`);
  const seats = await seatInfo(req.user, team.id);
  if (seats.limit != null && seats.used >= seats.limit)
    throw forbidden(`Your ${seats.plan} plan includes ${seats.limit} seat${seats.limit === 1 ? '' : 's'} (you included). Upgrade your plan to add team members.`, 'SEAT_LIMIT_REACHED');
  const phone = b.phone ? normalizePhone(b.phone) : null;
  if (b.phone && !phone) throw badRequest('Enter a valid Nigerian phone number');
  let q = db.from('profiles').select(PERSON).limit(1);
  q = b.email ? q.ilike('email', b.email) : q.eq('phone', phone!);
  const { data: found } = await q.maybeSingle();
  if (found?.id === req.user.id) throw badRequest('You are already the owner of this team');
  if (found) {
    const { data: dup } = await db.from('team_members').select('id').eq('team_id', team.id).eq('user_id', found.id).in('status', ['invited', 'active']).maybeSingle();
    if (dup) throw badRequest('This person is already on your team or invited', 'ALREADY_MEMBER');
  }
  const m = unwrap(await db.from('team_members').insert({ team_id: team.id, user_id: found?.id ?? null, invite_email: found ? null : b.email?.toLowerCase() ?? null, invite_phone: found ? null : phone, permissions: b.permissions, invited_by: req.user.id, ...(b.artisanRole ? { artisan_role: b.artisanRole, skills: b.skills ?? [] } : {}) }).select().single());
  if (found) void notify(found.id, 'announcement', 'Team invitation', `${name(req.user)} invited you to join ${team.name} on RentCreeb. Open Team to accept.`, { teamMemberId: m.id });
  else if (b.email) void sendEmail(b.email, `${name(req.user)} invited you to their RentCreeb team`,
    `<p>${name(req.user)} invited you to help manage their properties on RentCreeb.</p><p>Download the RentCreeb app or visit rentcreeb.com, sign up with this email address, and open <b>Team</b> to accept.</p>`).catch(() => {});
  res.status(201).json({ member: m, message: found ? 'Invitation sent' : 'Invitation saved. They will see it when they sign up with that email or phone.' });
});

r.post('/invites/:id/:decision', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const decision = z.enum(['accept', 'decline']).parse(req.params.decision);
  const { data: m } = await db.from('team_members').select('id, user_id, status, teams(owner_id, name)').eq('id', id).maybeSingle();
  if (!m || m.user_id !== req.user.id || m.status !== 'invited') throw notFound('Invitation not found');
  await db.from('team_members').update(decision === 'accept' ? { status: 'active', joined_at: new Date().toISOString() } : { status: 'declined' }).eq('id', id);
  const owner = (m as any).teams?.owner_id;
  if (owner) void notify(owner, 'announcement', decision === 'accept' ? 'Team member joined' : 'Invitation declined', `${name(req.user)} ${decision === 'accept' ? 'joined' : 'declined to join'} your team.`);
  res.json({ ok: true });
});

/** Owner: change permissions. */
r.patch('/members/:id', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const b = z.object({ permissions: PERM, artisanRole: ARTISAN_ROLE.nullable().optional(), skills: z.array(z.string().trim().max(60)).max(20).optional(), workingHours: z.string().max(120).optional() }).parse(req.body);
  const team = await ownTeam(req.user.id);
  if (!team) throw notFound('Member not found');
  const patch: Record<string, unknown> = { permissions: b.permissions };
  if (b.artisanRole !== undefined) patch.artisan_role = b.artisanRole;
  if (b.skills) patch.skills = b.skills;
  if (b.workingHours !== undefined) patch.working_hours = b.workingHours;
  const { data } = await db.from('team_members').update(patch).eq('id', id).eq('team_id', team.id).select('id').maybeSingle();
  if (!data) throw notFound('Member not found');
  res.json({ ok: true });
});

/** Owner removes someone, or a member leaves. */
r.delete('/members/:id', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { data: m } = await db.from('team_members').select('id, user_id, teams(owner_id)').eq('id', id).maybeSingle();
  const owner = (m as any)?.teams?.owner_id;
  if (!m || (owner !== req.user.id && m.user_id !== req.user.id)) throw notFound('Member not found');
  await db.from('team_members').update({ status: 'removed' }).eq('id', id);
  if (owner !== req.user.id && owner) void notify(owner, 'announcement', 'Team member left', `${name(req.user)} left your team.`);
  else if (m.user_id) void notify(m.user_id, 'announcement', 'Removed from team', 'You no longer have access to that team’s properties.');
  res.status(204).end();
});

/** A member's view of the owner's listings (needs the listings permission). */
r.get('/:ownerId/listings', async (req, res) => {
  const ownerId = uuid.parse(req.params.ownerId);
  const { data: m } = await db.from('team_members').select('permissions, teams!inner(owner_id)').eq('user_id', req.user.id).eq('status', 'active').eq('teams.owner_id', ownerId).maybeSingle();
  if (!m || !(m.permissions ?? []).includes('listings')) throw forbidden('You need the listings permission on this team');
  const { data } = await db.from('properties').select('id, title, area, city, status, price_kobo, price_period, listed_in, property_type, created_at, property_media(url, media_type, position)').eq('owner_id', ownerId).neq('status', 'archived').order('created_at', { ascending: false });
  res.json({ properties: data ?? [] });
});

export default r;
