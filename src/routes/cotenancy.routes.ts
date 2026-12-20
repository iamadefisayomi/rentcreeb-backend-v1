import { getFees } from '../services/fees';
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { db, unwrap } from '../lib/supabase';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { fullName, uuid } from '../lib/common';
import { authenticate, optionalAuth } from '../middleware/auth';
import { signPrivateUrl } from '../lib/bunny';
import { ensureConversation } from '../services/conversations';
import { propertyAccess } from '../services/propertyOS';
import {
  LIVE_LISTING, MAX_OPEN_APPLICATIONS, MODELS, OPEN_APPLICATION, compatibility, defaultStructure, householdPrefs, landlordMustApprove, logActivity,
  matchScore, moveInLines, placementFeeInfo, placementFeeKobo, publishOutcome, refreshGroup, refreshListing, soft, splitCheck, tell,
} from '../services/coTenancy';

/**
 * Co-Tenancy marketplace (migration 058): discovery, listings with rooms, permission to list, applications,
 * compatibility, viewings, landlord approvals. Household management (agreements, payments, expenses, exits,
 * replacements) is in cotenancyHome.routes.ts. Addresses, documents, emergency contacts and incomes are never public.
 */
const r = Router();
const U: RequestHandler[] = [authenticate];
const nm = (p: any) => fullName(p ?? {}) || 'RentCreeb user';
const PERSON = 'id, first_name, last_name, avatar_url, nin_verified, role, created_at';
const LISTING_PUBLIC = 'id, creator_id, model, source, structure, is_replacement, title, description, state, lga, neighbourhood, property_type, bedrooms, bathrooms, photos, total_rent_kobo, creator_share_kobo, budget_min_kobo, budget_max_kobo, frequency, agency_fee_kobo, agreement_fee_kobo, utilities_note, maintenance_note, electricity, water, rent_payee, household, gender_preference, furnished, move_in_from, min_stay_months, tenancy_ends_on, occupancy_limit, areas, permission_status, status, published_at, featured_until, views, group_id, landlord_id, property_id';
const privatePath = (uid: string) => z.string().startsWith(`user-docs/${uid}/`).max(500);
const today = () => new Date().toISOString().slice(0, 10);
const isAdmin = (u: any) => u?.role === 'admin' || u?.role === 'admin_manager';
const verified = (u: any) => !!(u?.nin_verified || u?.verification_status === 'verified');

const roomSchema = z.object({
  id: uuid.optional(), name: z.string().trim().min(2).max(80), arrangement: z.enum(['private', 'shared']).default('private'), bathroom: z.enum(['private', 'shared']).default('shared'),
  furnished: z.boolean().default(false), wardrobe: z.boolean().default(false), airConditioning: z.boolean().default(false), storage: z.boolean().default(false),
  sharedFacilities: z.array(z.string().trim().min(2).max(40)).max(12).default([]), photos: z.array(z.string().url().max(600)).max(10).default([]),
  rentKobo: z.number().int().min(0).max(100_000_000_000), depositKobo: z.number().int().min(0).max(100_000_000_000).default(0), availableFrom: z.string().date().nullable().optional(),
});
const householdSchema = z.object({
  smoking: z.enum(['no', 'outside_only', 'yes']).optional(), pets: z.enum(['none', 'has_pets', 'ok_with_pets', 'no_pets_please']).optional(),
  visitors: z.number().int().min(1).max(5).optional(), noise: z.number().int().min(1).max(5).optional(), cleanliness: z.number().int().min(1).max(5).optional(),
  workSchedule: z.enum(['day', 'night', 'shifts', 'remote', 'student', 'flexible']).optional(), wfh: z.boolean().optional(),
  sharedExpenses: z.enum(['split_equally', 'by_usage', 'separate', 'flexible']).optional(),
  cleaning: z.string().trim().max(200).optional(), kitchen: z.string().trim().max(200).optional(), visitorPolicy: z.string().trim().max(300).optional(), notes: z.string().trim().max(800).optional(),
}).default({});
const listingSchema = z.object({
  model: z.enum(MODELS), source: z.enum(['rentcreeb_property', 'my_tenancy', 'new']).default('new'),
  propertyId: uuid.nullable().optional(), tenancyId: uuid.nullable().optional(),
  structure: z.enum(['joint_tenancy', 'approved_occupancy', 'room_licence']).optional(),
  title: z.string().trim().min(5).max(120), description: z.string().trim().max(4000).nullable().optional(),
  address: z.string().trim().max(300).nullable().optional(), state: z.string().trim().min(2).max(40).default('Lagos'), lga: z.string().trim().max(60).nullable().optional(), neighbourhood: z.string().trim().max(80).nullable().optional(),
  propertyType: z.string().trim().max(40).default('apartment'), bedrooms: z.number().int().min(0).max(30).nullable().optional(), bathrooms: z.number().int().min(0).max(30).nullable().optional(),
  photos: z.array(z.string().url().max(600)).max(20).default([]),
  totalRentKobo: z.number().int().min(0).nullable().optional(), creatorShareKobo: z.number().int().min(0).nullable().optional(),
  budgetMinKobo: z.number().int().min(0).nullable().optional(), budgetMaxKobo: z.number().int().min(0).nullable().optional(),
  frequency: z.enum(['monthly', 'quarterly', 'yearly']).default('yearly'),
  agencyFeeKobo: z.number().int().min(0).default(0), agreementFeeKobo: z.number().int().min(0).default(0),
  utilitiesNote: z.string().trim().max(500).nullable().optional(), maintenanceNote: z.string().trim().max(500).nullable().optional(),
  electricity: z.enum(['prepaid_meter', 'shared_meter', 'included', 'separate', 'other']).nullable().optional(), water: z.enum(['borehole', 'public_supply', 'included', 'buy_water', 'other']).nullable().optional(),
  rentPayee: z.enum(['landlord', 'primary_tenant']).optional(),
  household: householdSchema, genderPreference: z.enum(['any', 'male', 'female']).default('any'), furnished: z.boolean().nullable().optional(),
  moveInFrom: z.string().date().nullable().optional(), minStayMonths: z.number().int().min(1).max(120).nullable().optional(), tenancyEndsOn: z.string().date().nullable().optional(),
  occupancyLimit: z.number().int().min(1).max(50).nullable().optional(), areas: z.array(z.string().trim().min(2).max(60)).max(6).default([]),
  maxMembers: z.number().int().min(2).max(20).optional(),
  rooms: z.array(roomSchema).max(20).default([]),
});
const listingRow = (b: z.infer<typeof listingSchema>) => ({
  model: b.model, source: b.source, structure: b.structure ?? defaultStructure(b.model), title: b.title, description: b.description ?? null, address: b.address ?? null,
  state: b.state, lga: b.lga ?? null, neighbourhood: b.neighbourhood ?? null, property_type: b.propertyType, bedrooms: b.bedrooms ?? null, bathrooms: b.bathrooms ?? null, photos: b.photos,
  total_rent_kobo: b.totalRentKobo ?? null, creator_share_kobo: b.creatorShareKobo ?? null, budget_min_kobo: b.budgetMinKobo ?? null, budget_max_kobo: b.budgetMaxKobo ?? null,
  frequency: b.frequency, agency_fee_kobo: b.agencyFeeKobo, agreement_fee_kobo: b.agreementFeeKobo, utilities_note: b.utilitiesNote ?? null, maintenance_note: b.maintenanceNote ?? null,
  electricity: b.electricity ?? null, water: b.water ?? null, household: b.household, gender_preference: b.genderPreference, furnished: b.furnished ?? null,
  move_in_from: b.moveInFrom ?? null, min_stay_months: b.minStayMonths ?? null, tenancy_ends_on: b.tenancyEndsOn ?? null, occupancy_limit: b.occupancyLimit ?? null, areas: b.areas,
});
const roomRow = (x: z.infer<typeof roomSchema>, i: number) => ({
  name: x.name, arrangement: x.arrangement, bathroom: x.bathroom, furnished: x.furnished, wardrobe: x.wardrobe, air_conditioning: x.airConditioning, storage: x.storage,
  shared_facilities: x.sharedFacilities, photos: x.photos, rent_kobo: x.rentKobo, deposit_kobo: x.depositKobo, available_from: x.availableFrom ?? null, position: i,
});

/** Who the caller is to a listing. Address and private fields follow from this. */
async function relation(userId: string | undefined, l: any) {
  if (!userId) return { creator: false, landlord: false, member: false, accepted: false };
  const creator = l.creator_id === userId, landlord = l.landlord_id === userId;
  let member = false, accepted = false;
  if (l.group_id) member = !!(await soft(db.from('co_tenancy_members').select('id').eq('group_id', l.group_id).eq('user_id', userId).in('status', ['pending', 'active', 'exiting']).maybeSingle(), null as any));
  if (!member) accepted = !!(await soft(db.from('co_tenancy_applications').select('id').eq('listing_id', l.id).eq('applicant_id', userId).eq('status', 'accepted').maybeSingle(), null as any));
  return { creator, landlord, member, accepted };
}
async function ownListing(userId: string, id: string, opts: { landlordToo?: boolean } = {}) {
  const { data: l } = await db.from('co_tenancy_listings').select('*').eq('id', uuid.parse(id)).maybeSingle();
  if (!l || (l.creator_id !== userId && !(opts.landlordToo && l.landlord_id === userId))) throw notFound('Listing not found');
  return l;
}
async function blockedBetween(a: string, b: string) {
  const { data } = await db.from('co_tenancy_blocks').select('blocker_id').or(`and(blocker_id.eq.${a},blocked_id.eq.${b}),and(blocker_id.eq.${b},blocked_id.eq.${a})`).limit(1);
  return (data ?? []).length > 0;
}

// ───────── Discovery ─────────
r.get('/listings', optionalAuth, async (req, res) => {
  const f = z.object({
    state: z.string().trim().max(40).optional(), lga: z.string().trim().max(60).optional(), q: z.string().trim().max(80).optional(),
    maxContributionKobo: z.coerce.number().int().positive().optional(), propertyType: z.string().trim().max(40).optional(), rooms: z.coerce.number().int().min(1).max(10).optional(),
    gender: z.enum(['male', 'female']).optional(), furnished: z.enum(['true', 'false']).optional(), moveInBy: z.string().date().optional(),
    model: z.enum(MODELS).optional(), bathroom: z.enum(['private', 'shared']).optional(), electricity: z.string().max(20).optional(), water: z.string().max(20).optional(),
    replacement: z.enum(['true', 'false']).optional(), sort: z.enum(['match', 'newest', 'cheapest']).default('newest'), page: z.coerce.number().int().min(1).max(50).default(1),
  }).parse(req.query);
  let q = db.from('co_tenancy_listings').select(`${LISTING_PUBLIC}, co_tenancy_rooms(id, name, arrangement, bathroom, furnished, rent_kobo, deposit_kobo, status, available_from), creator:profiles!co_tenancy_listings_creator_id_fkey(${PERSON})`)
    .in('status', LIVE_LISTING as unknown as string[]).order('featured_until', { ascending: false, nullsFirst: false }).order('published_at', { ascending: false }).limit(300);
  if (f.state) q = q.ilike('state', f.state.replace(/[%_]/g, ''));
  if (f.lga) q = q.ilike('lga', `%${f.lga.replace(/[%_]/g, '')}%`);
  if (f.q) { const s = f.q.replace(/[%_,()]/g, ''); q = q.or(`title.ilike.%${s}%,neighbourhood.ilike.%${s}%,lga.ilike.%${s}%`); }
  if (f.propertyType) q = q.eq('property_type', f.propertyType);
  if (f.model) q = q.eq('model', f.model);
  if (f.furnished) q = q.eq('furnished', f.furnished === 'true');
  if (f.electricity) q = q.eq('electricity', f.electricity);
  if (f.water) q = q.eq('water', f.water);
  if (f.replacement) q = q.eq('is_replacement', f.replacement === 'true');
  if (f.gender) q = q.in('gender_preference', ['any', f.gender]);
  if (f.moveInBy) q = q.or(`move_in_from.is.null,move_in_from.lte.${f.moveInBy}`);
  const { data, error } = await q;
  if (error) { if (/co_tenancy/.test(error.message)) return res.json({ listings: [], total: 0, notReady: true }); throw error; }
  const prefs = req.user ? await soft(db.from('co_tenancy_preferences').select('*').eq('user_id', req.user.id).maybeSingle(), null as any) : null;
  const blocked = req.user ? new Set(((await soft(db.from('co_tenancy_blocks').select('blocker_id, blocked_id').or(`blocker_id.eq.${req.user.id},blocked_id.eq.${req.user.id}`), [] as any[])) as any[]).map((b) => (b.blocker_id === req.user.id ? b.blocked_id : b.blocker_id))) : new Set<string>();
  let list = ((data ?? []) as any[]).filter((l) => !blocked.has(l.creator_id)).map((l) => {
    const open = (l.co_tenancy_rooms ?? []).filter((x: any) => x.status === 'available');
    const cheapest = open.length ? Math.min(...open.map((x: any) => Number(x.rent_kobo))) : l.model === 'joint_acquisition' ? Number(l.budget_min_kobo ?? 0) || null : null;
    return { ...l, rooms: l.co_tenancy_rooms ?? [], co_tenancy_rooms: undefined, availableRooms: open.length, fromKobo: cheapest,
      match: prefs ? matchScore({ ...l, rooms: l.co_tenancy_rooms }, prefs) : null,
      compatibility: prefs ? compatibility(prefs, householdPrefs(l.household)).overall : null };
  });
  if (f.maxContributionKobo) list = list.filter((l) => l.fromKobo != null && l.fromKobo <= f.maxContributionKobo!);
  if (f.rooms) list = list.filter((l) => l.model === 'joint_acquisition' || l.availableRooms >= f.rooms!);
  if (f.bathroom) list = list.filter((l) => l.rooms.some((x: any) => x.status === 'available' && x.bathroom === f.bathroom));
  if (f.sort === 'cheapest') list.sort((a, b) => (a.fromKobo ?? 9e15) - (b.fromKobo ?? 9e15));
  if (f.sort === 'match') list.sort((a, b) => (b.match ?? -1) - (a.match ?? -1));
  const per = 20;
  res.json({ listings: list.slice((f.page - 1) * per, f.page * per), total: list.length, page: f.page, hasPreferences: !!prefs });
});

r.get('/listings/:id', optionalAuth, async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { data: l } = await db.from('co_tenancy_listings').select(`*, co_tenancy_rooms(*), creator:profiles!co_tenancy_listings_creator_id_fkey(${PERSON})`).eq('id', id).maybeSingle();
  if (!l) throw notFound('Listing not found');
  const rel = await relation(req.user?.id, l);
  const insider = rel.creator || rel.landlord || rel.member || rel.accepted || isAdmin(req.user);
  if (!(LIVE_LISTING as readonly string[]).includes(l.status) && l.status !== 'fully_occupied' && !insider) throw notFound('Listing not found');
  if (!insider) void Promise.resolve(db.from('co_tenancy_listings').update({ views: Number(l.views ?? 0) + 1 }).eq('id', l.id)).catch(() => null);
  // Current occupants: first names and verification only.
  const occupants = l.group_id ? ((await soft(db.from('co_tenancy_members').select(`role, status, user:profiles!co_tenancy_members_user_id_fkey(id, first_name, avatar_url, nin_verified)`).eq('group_id', l.group_id).in('status', ['active', 'exiting']), [] as any[])) as any[])
    .map((m) => ({ firstName: m.user?.first_name ?? 'Member', avatarUrl: m.user?.avatar_url ?? null, verified: !!m.user?.nin_verified, role: m.role, leaving: m.status === 'exiting' })) : [];
  const prefs = req.user ? await soft(db.from('co_tenancy_preferences').select('*').eq('user_id', req.user.id).maybeSingle(), null as any) : null;
  const mine = req.user ? await soft(db.from('co_tenancy_applications').select('id, status, room_id, created_at').eq('listing_id', l.id).eq('applicant_id', req.user.id).order('created_at', { ascending: false }).limit(1).maybeSingle(), null as any) : null;
  const rooms = [...(l.co_tenancy_rooms ?? [])].sort((a: any, b: any) => a.position - b.position);
  await getFees();
  const fee = placementFeeInfo();
  const costs = rooms.map((x: any) => ({ roomId: x.id, ...moveInLines({ roomRentKobo: Number(x.rent_kobo), depositKobo: Number(x.deposit_kobo), agencyFeeKobo: Number(l.agency_fee_kobo), agreementFeeKobo: Number(l.agreement_fee_kobo), frequency: l.frequency, placementFeeKobo: placementFeeKobo(Number(x.rent_kobo)) }) }));
  const out: any = { ...l, co_tenancy_rooms: undefined, rooms, occupants, costs,
    address: insider ? l.address : null, permission_doc_path: undefined, permission_note: insider ? l.permission_note : undefined,
    listedBy: l.model === 'landlord_managed' ? 'landlord' : l.model === 'joint_acquisition' ? 'group' : 'tenant',
    landlordApprovalRequired: landlordMustApprove(l), placementFeeKobo: fee.kobo, placementFeeLabel: fee.label,
    compatibility: prefs ? compatibility(prefs, householdPrefs(l.household)) : null, match: prefs ? matchScore({ ...l, rooms }, prefs) : null,
    myApplication: mine, role: rel.creator ? 'creator' : rel.landlord ? 'landlord' : rel.member ? 'member' : null, hasPreferences: !!prefs };
  res.json({ listing: out });
});

// ───────── Preferences (compatibility profile + search preferences) ─────────
const prefsSchema = z.object({
  work_schedule: z.enum(['day', 'night', 'shifts', 'remote', 'student', 'flexible']).nullable().optional(),
  cleanliness: z.number().int().min(1).max(5).nullable().optional(), noise_tolerance: z.number().int().min(1).max(5).nullable().optional(), visitors: z.number().int().min(1).max(5).nullable().optional(),
  shared_expenses: z.enum(['split_equally', 'by_usage', 'separate', 'flexible']).nullable().optional(), smoking: z.enum(['no', 'outside_only', 'yes']).nullable().optional(),
  pets: z.enum(['none', 'has_pets', 'ok_with_pets', 'no_pets_please']).nullable().optional(), cooking: z.enum(['rarely', 'sometimes', 'often']).nullable().optional(), sleep: z.enum(['early', 'late', 'varies']).nullable().optional(),
  budget_max_kobo: z.number().int().positive().nullable().optional(), areas: z.array(z.string().trim().min(2).max(60)).max(6).default([]),
  move_in_from: z.string().date().nullable().optional(), stay_months: z.number().int().min(1).max(120).nullable().optional(), wants_private_bathroom: z.boolean().nullable().optional(),
});
r.get('/preferences', ...U, async (req, res) => {
  res.json({ preferences: await soft(db.from('co_tenancy_preferences').select('*').eq('user_id', req.user.id).maybeSingle(), null as any) });
});
r.put('/preferences', ...U, async (req, res) => {
  const b = prefsSchema.parse(req.body);
  const p = unwrap(await db.from('co_tenancy_preferences').upsert({ user_id: req.user.id, ...b, updated_at: new Date().toISOString() }).select().single());
  res.json({ preferences: p });
});

// ───────── Hub ─────────
r.get('/me', ...U, async (req, res) => {
  const uid = req.user.id;
  const [listings, applications, memberships, approvals, landlordListings] = await Promise.all([
    soft(db.from('co_tenancy_listings').select('id, title, model, status, is_replacement, neighbourhood, lga, state, photos, updated_at, co_tenancy_rooms(id, status)').eq('creator_id', uid).neq('status', 'cancelled').order('updated_at', { ascending: false }).limit(50), [] as any[]),
    soft(db.from('co_tenancy_applications').select('id, status, created_at, updated_at, listing:co_tenancy_listings(id, title, neighbourhood, lga, photos)').eq('applicant_id', uid).order('updated_at', { ascending: false }).limit(50), [] as any[]),
    soft(db.from('co_tenancy_members').select('id, status, role, share_kobo, group:co_tenancy_groups(id, name, status, kind, frequency, end_date)').eq('user_id', uid).in('status', ['pending', 'active', 'exiting']), [] as any[]),
    soft(db.from('co_tenancy_approvals').select('id, kind, status, created_at, listing:co_tenancy_listings(id, title)').eq('approver_id', uid).eq('status', 'pending').order('created_at').limit(50), [] as any[]),
    soft(db.from('co_tenancy_listings').select('id', { count: 'exact', head: false }).eq('landlord_id', uid).neq('creator_id', uid).limit(1), [] as any[]),
  ]);
  const listingIds = (listings as any[]).map((l) => l.id);
  const incoming = listingIds.length ? await soft(db.from('co_tenancy_applications').select('id, listing_id').in('listing_id', listingIds).in('status', OPEN_APPLICATION as unknown as string[]), [] as any[]) : [];
  res.json({
    listings: (listings as any[]).map((l) => ({ ...l, openApplications: (incoming as any[]).filter((a) => a.listing_id === l.id).length, rooms: (l.co_tenancy_rooms ?? []).length, co_tenancy_rooms: undefined })),
    applications, households: memberships, pendingApprovals: approvals, isLandlord: (landlordListings as any[]).length > 0 || (approvals as any[]).length > 0,
    preferences: await soft(db.from('co_tenancy_preferences').select('user_id').eq('user_id', uid).maybeSingle(), null as any) ? true : false,
  });
});

/** Where a new listing can come from: properties the user owns or manages, and their active tenancies. */
r.get('/sources', ...U, async (req, res) => {
  const uid = req.user.id;
  const [owned, auths, tenancies] = await Promise.all([
    soft(db.from('properties').select('id, title, address, area, state, property_type, bedrooms, bathrooms, price_kobo, price_period').eq('owner_id', uid).neq('status', 'archived').limit(100), [] as any[]),
    soft(db.from('property_authorizations').select('property_id, role, permissions, status, properties(id, title, address, area, state, property_type, bedrooms, bathrooms, price_kobo, price_period)').eq('grantee_id', uid).eq('status', 'active').limit(100), [] as any[]),
    soft(db.from('tenancies').select('id, lease_end, rent_kobo, frequency, landlord_id, properties(id, title, address, area, state, property_type, bedrooms, bathrooms)').eq('tenant_id', uid).eq('status', 'active').limit(20), [] as any[]),
  ]);
  res.json({ owned, managed: (auths as any[]).filter((a) => (a.permissions ?? []).includes('listings')).map((a) => a.properties).filter(Boolean), tenancies });
});

// ───────── Listing creation ─────────
async function resolveSource(userId: string, b: z.infer<typeof listingSchema>) {
  let property_id: string | null = null, tenancy_id: string | null = null, landlord_id: string | null = null;
  let permission_basis: string | null = null, permission_status = 'not_submitted';
  if (b.model === 'joint_acquisition') return { property_id, tenancy_id, landlord_id, permission_basis: 'not_required', permission_status: 'not_required' };
  if (b.model === 'landlord_managed') {
    if (!b.propertyId) throw badRequest('Choose the property you own or manage');
    const a = await propertyAccess(userId, b.propertyId);
    if (!a || (!a.isOwner && !a.perms.has('listings'))) throw forbidden('You can only list rooms in a property you own or are authorised to let', 'NO_AUTHORITY');
    return { property_id: b.propertyId, tenancy_id, landlord_id: a.property.owner_id, permission_basis: a.isOwner ? 'owner' : 'manager_authorization', permission_status: 'approved' };
  }
  // existing_tenant
  if (b.source === 'my_tenancy') {
    if (!b.tenancyId) throw badRequest('Choose your tenancy');
    const { data: t } = await db.from('tenancies').select('id, property_id, landlord_id, tenant_id, status, lease_end').eq('id', b.tenancyId).maybeSingle();
    if (!t || t.tenant_id !== userId || t.status !== 'active') throw forbidden('That isn’t your active tenancy');
    property_id = t.property_id; tenancy_id = t.id; landlord_id = t.landlord_id; permission_basis = 'landlord_approval';
  } else if (b.source === 'rentcreeb_property' && b.propertyId) {
    const { data: p } = await db.from('properties').select('id, owner_id').eq('id', b.propertyId).maybeSingle();
    if (!p) throw notFound('Property not found');
    property_id = p.id; landlord_id = p.owner_id;
  }
  if (landlord_id === userId) throw badRequest('You own this property: list it as landlord-managed');
  return { property_id, tenancy_id, landlord_id, permission_basis, permission_status };
}
r.post('/listings', ...U, async (req, res) => {
  const b = listingSchema.parse(req.body);
  const src = await resolveSource(req.user.id, b);
  if (b.model !== 'joint_acquisition' && !b.rooms.length) throw badRequest('Add at least one available room');
  if (b.model === 'joint_acquisition' && !b.budgetMaxKobo) throw badRequest('Give the budget per person');
  const { count } = await db.from('co_tenancy_listings').select('id', { count: 'exact', head: true }).eq('creator_id', req.user.id).in('status', ['draft', 'pending_verification', 'pending_landlord_approval', ...LIVE_LISTING]);
  if ((count ?? 0) >= 10) throw conflict('You have 10 open co-tenancy listings. Close one before adding another.', 'LIMIT');
  const rentPayee = b.rentPayee ?? (src.landlord_id ? 'landlord' : 'primary_tenant');
  const l = unwrap(await db.from('co_tenancy_listings').insert({ ...listingRow(b), ...src, rent_payee: b.model === 'landlord_managed' ? 'landlord' : rentPayee, creator_id: req.user.id }).select().single());
  if (b.rooms.length) await db.from('co_tenancy_rooms').insert(b.rooms.map((x, i) => ({ ...roomRow(x, i), listing_id: l.id })));
  await logActivity({ listingId: l.id, actorId: req.user.id, action: 'listing.created', detail: { model: b.model } });
  res.status(201).json({ listing: l, split: splitCheck(b.totalRentKobo, b.creatorShareKobo, b.rooms.map((x) => x.rentKobo)) });
});
r.put('/listings/:id', ...U, async (req, res) => {
  const l = await ownListing(req.user.id, String(req.params.id));
  if (['suspended', 'cancelled', 'expired'].includes(l.status)) throw badRequest('This listing can’t be edited', 'BAD_STATE');
  const b = listingSchema.parse({ ...req.body, model: l.model });
  const row: any = listingRow(b);
  if (l.status !== 'draft') { delete row.model; delete row.structure; } // the arrangement can't change once people have seen it
  if (l.model === 'landlord_managed') row.rent_payee = 'landlord'; else if (b.rentPayee) row.rent_payee = b.rentPayee;
  await db.from('co_tenancy_listings').update({ ...row, updated_at: new Date().toISOString() }).eq('id', l.id);
  // Rooms: update by id, add new ones, remove only rooms nobody has applied for or occupies.
  const { data: existing } = await db.from('co_tenancy_rooms').select('id, status').eq('listing_id', l.id);
  const keep = new Set(b.rooms.filter((x) => x.id).map((x) => x.id));
  for (const x of existing ?? []) if (!keep.has(x.id)) {
    const { count } = await db.from('co_tenancy_applications').select('id', { count: 'exact', head: true }).eq('room_id', x.id).not('status', 'in', '(rejected,withdrawn,expired)');
    if (x.status !== 'available' || (count ?? 0) > 0) throw conflict('A room with applications or occupants can’t be removed. Mark it unavailable instead.', 'ROOM_IN_USE');
    await db.from('co_tenancy_rooms').delete().eq('id', x.id);
  }
  for (const [i, x] of b.rooms.entries()) {
    if (x.id && (existing ?? []).some((e: any) => e.id === x.id)) await db.from('co_tenancy_rooms').update(roomRow(x, i)).eq('id', x.id);
    else await db.from('co_tenancy_rooms').insert({ ...roomRow(x, i), listing_id: l.id });
  }
  await logActivity({ listingId: l.id, actorId: req.user.id, action: 'listing.edited' });
  res.json({ ok: true, split: splitCheck(b.totalRentKobo, b.creatorShareKobo, b.rooms.map((x) => x.rentKobo)) });
});
r.post('/rooms/:id/availability', ...U, async (req, res) => {
  const { available } = z.object({ available: z.boolean() }).parse(req.body);
  const { data: room } = await db.from('co_tenancy_rooms').select('*, co_tenancy_listings(creator_id, landlord_id)').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!room || ![(room as any).co_tenancy_listings?.creator_id, (room as any).co_tenancy_listings?.landlord_id].includes(req.user.id)) throw notFound('Room not found');
  if (!['available', 'unavailable'].includes(room.status)) throw badRequest('This room is reserved or occupied', 'BAD_STATE');
  await db.from('co_tenancy_rooms').update({ status: available ? 'available' : 'unavailable' }).eq('id', room.id);
  await refreshListing(room.listing_id);
  res.json({ ok: true });
});

/** Permission to bring in an occupant: landlord approval in the app, or a consent document RentCreeb reviews. */
r.post('/listings/:id/permission', ...U, async (req, res) => {
  const b = z.object({ basis: z.enum(['landlord_approval', 'landlord_consent_document']), documentPath: z.string().max(500).optional(), note: z.string().trim().max(500).optional(), occupancyLimit: z.number().int().min(1).max(50).optional() }).parse(req.body);
  const l = await ownListing(req.user.id, String(req.params.id));
  if (l.model !== 'existing_tenant') throw badRequest('Only tenant listings need this');
  if (l.permission_status === 'approved') throw badRequest('Already approved');
  if (b.basis === 'landlord_approval' && !l.landlord_id) throw badRequest('Your landlord isn’t on RentCreeb. Upload their written consent instead.', 'NO_LANDLORD');
  if (b.basis === 'landlord_consent_document') privatePath(req.user.id).parse(b.documentPath);
  await db.from('co_tenancy_approvals').update({ status: 'cancelled' }).eq('listing_id', l.id).eq('kind', 'listing_permission').eq('status', 'pending');
  await db.from('co_tenancy_listings').update({ permission_basis: b.basis, permission_status: 'pending', permission_doc_path: b.documentPath ?? null, permission_note: b.note ?? null, occupancy_limit: b.occupancyLimit ?? l.occupancy_limit, updated_at: new Date().toISOString() }).eq('id', l.id);
  await db.from('co_tenancy_approvals').insert({ kind: 'listing_permission', listing_id: l.id, requested_by: req.user.id, approver_id: b.basis === 'landlord_approval' ? l.landlord_id : null, note: b.note ?? null });
  if (b.basis === 'landlord_approval') void tell(l.landlord_id, 'Co-tenant permission requested', `${nm(req.user)} wants to bring a co-tenant into ${l.title}. Approve or decline in Co-Tenancy.`, { coListingId: l.id });
  await logActivity({ listingId: l.id, actorId: req.user.id, action: 'permission.requested', detail: { basis: b.basis } });
  res.json({ status: 'pending' });
});

r.post('/listings/:id/publish', ...U, async (req, res) => {
  const { acceptRules } = z.object({ acceptRules: z.boolean() }).parse(req.body);
  const l = await ownListing(req.user.id, String(req.params.id));
  if (!['draft', 'expired'].includes(l.status)) throw badRequest('Already submitted', 'BAD_STATE');
  const { count } = await db.from('co_tenancy_rooms').select('id', { count: 'exact', head: true }).eq('listing_id', l.id);
  const out = publishOutcome(l, verified(req.user), acceptRules || !!l.rules_accepted_at, count ?? 0);
  if (!out.ok) throw badRequest(out.problems.join('. '), 'NOT_READY');
  const now = new Date();
  const patch: any = { status: out.status, rules_accepted_at: l.rules_accepted_at ?? now.toISOString(), updated_at: now.toISOString() };
  if (out.status === 'published') Object.assign(patch, { published_at: now.toISOString(), expires_at: new Date(now.getTime() + 90 * 864e5).toISOString() });
  // Every listing has a group: a joint search group, or the household that new co-tenants join.
  if (!l.group_id) {
    const g = unwrap(await db.from('co_tenancy_groups').insert({
      listing_id: l.id, kind: l.model === 'joint_acquisition' ? 'search_group' : 'household', name: l.title, lead_id: req.user.id, landlord_id: l.landlord_id, property_id: l.property_id, tenancy_id: l.tenancy_id,
      structure: l.structure, frequency: l.frequency, total_rent_kobo: l.total_rent_kobo, end_date: l.tenancy_ends_on, max_members: l.occupancy_limit, status: l.model === 'joint_acquisition' ? 'forming' : 'pending_agreement',
    }).select().single());
    patch.group_id = g.id;
    if (l.model !== 'landlord_managed') await db.from('co_tenancy_members').insert({ group_id: g.id, user_id: req.user.id, role: l.model === 'existing_tenant' ? 'primary_tenant' : 'lead', share_kobo: Number(l.creator_share_kobo ?? 0), status: 'active', starts_on: today() });
  }
  await db.from('co_tenancy_listings').update(patch).eq('id', l.id);
  await logActivity({ listingId: l.id, actorId: req.user.id, action: 'listing.submitted', detail: { status: out.status } });
  res.json({ status: out.status, note: out.status === 'published' ? 'Your listing is live.' : out.status === 'pending_landlord_approval' ? 'Your landlord has been asked to approve. It goes live once they do.' : 'RentCreeb is checking your consent document. It goes live once approved.' });
});
r.post('/listings/:id/status', ...U, async (req, res) => {
  const { action } = z.object({ action: z.enum(['pause', 'reopen', 'cancel']) }).parse(req.body);
  const l = await ownListing(req.user.id, String(req.params.id));
  if (l.status === 'suspended') throw forbidden('This listing is suspended by RentCreeb. Contact support.', 'SUSPENDED');
  if (action === 'cancel') {
    await db.from('co_tenancy_listings').update({ status: 'cancelled', updated_at: new Date().toISOString() }).eq('id', l.id);
    const { data: open } = await db.from('co_tenancy_applications').update({ status: 'withdrawn', decision_note: 'The listing was closed', updated_at: new Date().toISOString() }).eq('listing_id', l.id).in('status', OPEN_APPLICATION as unknown as string[]).select('applicant_id');
    for (const a of open ?? []) void tell(a.applicant_id, 'Listing closed', `${l.title} is no longer available.`, { coListingId: l.id });
  } else if (action === 'pause') {
    if (!(LIVE_LISTING as readonly string[]).includes(l.status)) throw badRequest('Not live', 'BAD_STATE');
    await db.from('co_tenancy_listings').update({ status: 'expired', status_note: 'Paused by the lister', updated_at: new Date().toISOString() }).eq('id', l.id);
  } else {
    if (l.status !== 'expired') throw badRequest('Not paused', 'BAD_STATE');
    const now = new Date();
    await db.from('co_tenancy_listings').update({ status: 'published', status_note: null, published_at: now.toISOString(), expires_at: new Date(now.getTime() + 90 * 864e5).toISOString(), updated_at: now.toISOString() }).eq('id', l.id);
    await refreshListing(l.id);
  }
  await logActivity({ listingId: l.id, actorId: req.user.id, action: `listing.${action}` });
  res.json({ ok: true });
});

/** The lister's (or landlord's) workspace for one listing. */
r.get('/listings/:id/manage', ...U, async (req, res) => {
  const l = await ownListing(req.user.id, String(req.params.id), { landlordToo: true });
  const [rooms, apps, approvals, group] = await Promise.all([
    soft(db.from('co_tenancy_rooms').select('*').eq('listing_id', l.id).order('position'), [] as any[]),
    soft(db.from('co_tenancy_applications').select(`id, status, room_id, intro, move_in_date, stay_months, occupation, employment_status, created_at, updated_at, is_replacement, answers, applicant:profiles!co_tenancy_applications_applicant_id_fkey(${PERSON})`).eq('listing_id', l.id).order('created_at', { ascending: false }).limit(200), [] as any[]),
    soft(db.from('co_tenancy_approvals').select('id, kind, status, note, created_at, decided_at, application_id').eq('listing_id', l.id).order('created_at', { ascending: false }).limit(50), [] as any[]),
    l.group_id ? soft(db.from('co_tenancy_groups').select('id, name, status, kind').eq('id', l.group_id).maybeSingle(), null as any) : Promise.resolve(null),
  ]);
  const hh = householdPrefs(l.household);
  res.json({
    listing: { ...l, permission_doc_path: l.permission_doc_path ? 'uploaded' : null },
    rooms, approvals, group, role: l.creator_id === req.user.id ? 'creator' : 'landlord',
    applications: (apps as any[]).map((a) => ({ ...a, compatibility: compatibility(a.answers ?? {}, hh).overall, answers: undefined })),
    split: splitCheck(l.total_rent_kobo, l.creator_share_kobo, (rooms as any[]).map((x) => Number(x.rent_kobo))),
  });
});

// ───────── Applications ─────────
const applySchema = z.object({
  roomId: uuid.nullable().optional(), intro: z.string().trim().min(20).max(1500), moveInDate: z.string().date(), stayMonths: z.number().int().min(1).max(120),
  occupation: z.string().trim().min(2).max(80), employer: z.string().trim().max(120).nullable().optional(),
  employmentStatus: z.enum(['employed', 'self_employed', 'business_owner', 'student', 'unemployed', 'retired', 'other']),
  incomeBand: z.enum(['under_100k', '100k_250k', '250k_500k', '500k_1m', 'over_1m', 'prefer_not']).default('prefer_not'), canAfford: z.literal(true, { errorMap: () => ({ message: 'Confirm you can meet the agreed contribution' }) }),
  answers: prefsSchema.pick({ work_schedule: true, cleanliness: true, noise_tolerance: true, visitors: true, shared_expenses: true, smoking: true, pets: true, cooking: true, sleep: true }).default({}),
  emergencyContact: z.object({ name: z.string().trim().min(2).max(120), phone: z.string().trim().min(7).max(30), relation: z.string().trim().max(60).optional() }),
  documents: z.array(z.string().max(500)).max(5).default([]),
  consent: z.literal(true, { errorMap: () => ({ message: 'Agree to share this application with the people reviewing it' }) }),
});
r.post('/listings/:id/apply', ...U, async (req, res) => {
  const b = applySchema.parse(req.body);
  for (const d of b.documents) privatePath(req.user.id).parse(d);
  const { data: l } = await db.from('co_tenancy_listings').select('*').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!l || !(LIVE_LISTING as readonly string[]).includes(l.status)) throw notFound('This listing isn’t taking applications');
  if (l.creator_id === req.user.id) throw badRequest('This is your listing');
  if (await blockedBetween(req.user.id, l.creator_id)) throw forbidden('You can’t apply to this listing');
  if (l.gender_preference !== 'any') {
    // Only a self-declared gender (roommate profile) is used; unknown never blocks.
    const g = (await soft(db.from('roommate_profiles').select('gender').eq('user_id', req.user.id).maybeSingle(), null as any))?.gender;
    if (g && g !== l.gender_preference) throw badRequest('This household asked for a different arrangement', 'PREFERENCE');
  }
  let room: any = null;
  if (l.model !== 'joint_acquisition') {
    if (!b.roomId) throw badRequest('Choose a room');
    room = (await db.from('co_tenancy_rooms').select('*').eq('id', b.roomId).eq('listing_id', l.id).maybeSingle()).data;
    if (!room || room.status !== 'available') throw conflict('That room is no longer available', 'ROOM_TAKEN');
  }
  const { count: openCount } = await db.from('co_tenancy_applications').select('id', { count: 'exact', head: true }).eq('applicant_id', req.user.id).in('status', OPEN_APPLICATION as unknown as string[]);
  if ((openCount ?? 0) >= MAX_OPEN_APPLICATIONS) throw conflict(`You have ${MAX_OPEN_APPLICATIONS} open applications. Withdraw one before applying again.`, 'TOO_MANY');
  const status = verified(req.user) ? 'under_review' : 'pending_verification';
  const ins = await db.from('co_tenancy_applications').insert({
    listing_id: l.id, room_id: room?.id ?? null, applicant_id: req.user.id, status, intro: b.intro, move_in_date: b.moveInDate, stay_months: b.stayMonths,
    occupation: b.occupation, employer: b.employer ?? null, employment_status: b.employmentStatus, income_band: b.incomeBand, can_afford: true,
    answers: b.answers, emergency_contact: b.emergencyContact, documents: b.documents, consent_at: new Date().toISOString(), is_replacement: !!l.is_replacement,
  }).select().single();
  if (ins.error?.code === '23505') throw conflict('You already applied to this listing', 'EXISTS');
  const app = unwrap(ins);
  // Remember the answers for next time (the compatibility profile).
  await Promise.resolve(db.from('co_tenancy_preferences').upsert({ user_id: req.user.id, ...b.answers, updated_at: new Date().toISOString() }, { onConflict: 'user_id' })).catch(() => null);
  void tell(l.creator_id, 'New co-tenancy application', `${req.user.first_name || 'Someone'} applied for ${room?.name ? `${room.name} in ` : ''}${l.title}.`, { coApplicationId: app.id, coListingId: l.id });
  void tell(req.user.id, 'Application received', status === 'pending_verification' ? `Your application for ${l.title} was sent. Verify your identity so it can be reviewed.` : `Your application for ${l.title} was sent. You’ll hear back here.`, { coApplicationId: app.id });
  await logActivity({ listingId: l.id, applicationId: app.id, actorId: req.user.id, action: 'application.submitted', detail: { status } });
  await refreshListing(l.id);
  res.status(201).json({ application: app, needsVerification: status === 'pending_verification' });
});

async function appFor(userId: string, id: string) {
  const { data: a } = await db.from('co_tenancy_applications').select(`*, listing:co_tenancy_listings(*), room:co_tenancy_rooms(*), applicant:profiles!co_tenancy_applications_applicant_id_fkey(${PERSON}, phone, email)`).eq('id', uuid.parse(id)).maybeSingle();
  if (!a) throw notFound('Application not found');
  const l = (a as any).listing;
  const role = a.applicant_id === userId ? 'applicant' : l.creator_id === userId ? 'creator' : l.landlord_id === userId && ['pending_landlord_approval', 'accepted', 'rejected'].includes(a.status) ? 'landlord' : null;
  if (!role) throw notFound('Application not found');
  return { a: a as any, l, role: role as 'applicant' | 'creator' | 'landlord' };
}
r.get('/applications/mine', ...U, async (req, res) => {
  const data = await soft(db.from('co_tenancy_applications').select('id, status, created_at, updated_at, move_in_date, decision_note, listing:co_tenancy_listings(id, title, neighbourhood, lga, state, photos, model), room:co_tenancy_rooms(name, rent_kobo)').eq('applicant_id', req.user.id).order('updated_at', { ascending: false }).limit(100), [] as any[]);
  res.json({ applications: data });
});
r.get('/applications/:id', ...U, async (req, res) => {
  const { a, l, role } = await appFor(req.user.id, String(req.params.id));
  const viewings = await soft(db.from('co_tenancy_viewings').select('*').eq('application_id', a.id).order('created_at', { ascending: false }), [] as any[]);
  const accepted = a.status === 'accepted';
  const applicant = role === 'applicant' ? a.applicant : { ...a.applicant, phone: accepted ? a.applicant?.phone : null, email: accepted ? a.applicant?.email : null };
  // Reviewers see an income band, never an amount; emergency contacts only after acceptance.
  res.json({
    application: { ...a, applicant, listing: { ...l, address: role === 'applicant' && !accepted ? null : l.address, permission_doc_path: undefined },
      emergency_contact: role === 'applicant' || accepted ? a.emergency_contact : null, documents: (a.documents ?? []).map((_: string, i: number) => ({ index: i })) },
    role, viewings, compatibility: compatibility(a.answers ?? {}, householdPrefs(l.household)),
    landlordApprovalRequired: landlordMustApprove(l),
  });
});
/** A supporting document, for the people reviewing (logged every time). */
r.get('/applications/:id/documents/:i', ...U, async (req, res) => {
  const { a, role } = await appFor(req.user.id, String(req.params.id));
  const path = (a.documents ?? [])[Number(req.params.i)];
  if (!path) throw notFound('Document not found');
  await logActivity({ listingId: a.listing_id, applicationId: a.id, actorId: req.user.id, action: 'application.document_opened', detail: { index: Number(req.params.i), role } });
  res.json({ url: signPrivateUrl(path, 300) });
});
r.post('/applications/:id/withdraw', ...U, async (req, res) => {
  const { a, l, role } = await appFor(req.user.id, String(req.params.id));
  if (role !== 'applicant' || !(OPEN_APPLICATION as readonly string[]).includes(a.status)) throw badRequest('Nothing to withdraw', 'BAD_STATE');
  await db.from('co_tenancy_applications').update({ status: 'withdrawn', updated_at: new Date().toISOString() }).eq('id', a.id);
  await db.from('co_tenancy_approvals').update({ status: 'cancelled' }).eq('application_id', a.id).eq('status', 'pending');
  void tell(l.creator_id, 'Application withdrawn', `${a.applicant?.first_name ?? 'An applicant'} withdrew from ${l.title}.`, { coListingId: l.id });
  await logActivity({ listingId: l.id, applicationId: a.id, actorId: req.user.id, action: 'application.withdrawn' });
  await refreshListing(l.id);
  res.json({ status: 'withdrawn' });
});
/** Application-specific conversation (reuses Messages: images and voice notes included). */
r.post('/applications/:id/chat', ...U, async (req, res) => {
  const { a, l, role } = await appFor(req.user.id, String(req.params.id));
  if (role === 'landlord') throw badRequest('Message the tenant from the household instead');
  if (await blockedBetween(a.applicant_id, l.creator_id)) throw forbidden('Messaging is blocked between you');
  const conv = await ensureConversation('cotenancy', a.id, l.creator_id, a.applicant_id);
  if (!conv) throw conflict('Messaging isn’t ready yet. Try again shortly.', 'NOT_READY');
  if (!a.conversation_id) await db.from('co_tenancy_applications').update({ conversation_id: conv.id }).eq('id', a.id);
  res.json({ conversationId: conv.id });
});

/** The lister decides. Acceptance needs a verified applicant and, where required, the landlord's own decision. */
r.post('/applications/:id/decide', ...U, async (req, res) => {
  const b = z.object({ accept: z.boolean(), note: z.string().trim().max(1000).optional() }).parse(req.body);
  const { a, l, role } = await appFor(req.user.id, String(req.params.id));
  if (role !== 'creator') throw forbidden('Only the lister decides here');
  if (!['under_review', 'viewing_requested', 'viewing_completed', 'pending_verification', 'submitted'].includes(a.status)) throw badRequest('This application was already decided', 'BAD_STATE');
  const now = new Date().toISOString();
  if (!b.accept) {
    if (!b.note || b.note.length < 3) throw badRequest('Give a short reason (it helps the applicant)');
    await db.from('co_tenancy_applications').update({ status: 'rejected', decision_note: b.note, decided_by: req.user.id, decided_at: now, updated_at: now }).eq('id', a.id);
    void tell(a.applicant_id, 'Application not successful', `${l.title}: ${b.note}`, { coApplicationId: a.id });
    await logActivity({ listingId: l.id, applicationId: a.id, actorId: req.user.id, action: 'application.rejected' });
    await refreshListing(l.id);
    return res.json({ status: 'rejected' });
  }
  const { data: applicant } = await db.from('profiles').select('nin_verified, verification_status').eq('id', a.applicant_id).maybeSingle();
  if (!verified(applicant)) throw badRequest('The applicant must verify their identity before you can accept', 'APPLICANT_NOT_VERIFIED');
  if (a.room_id) {
    const { data: held } = await db.from('co_tenancy_rooms').update({ status: 'reserved' }).eq('id', a.room_id).eq('status', 'available').select('id').maybeSingle();
    if (!held) throw conflict('That room was just taken by another applicant', 'ROOM_TAKEN');
  }
  const { count: occupants } = l.group_id ? await db.from('co_tenancy_members').select('id', { count: 'exact', head: true }).eq('group_id', l.group_id).in('status', ['pending', 'active']) : { count: 0 };
  if (l.occupancy_limit && (occupants ?? 0) >= l.occupancy_limit) {
    if (a.room_id) await db.from('co_tenancy_rooms').update({ status: 'available' }).eq('id', a.room_id);
    throw conflict(`The home is at its approved occupancy limit (${l.occupancy_limit}).`, 'OCCUPANCY_LIMIT');
  }
  const approver = await approverFor(l);
  if (approver) {
    await db.from('co_tenancy_applications').update({ status: 'pending_landlord_approval', decision_note: b.note ?? null, decided_by: req.user.id, decided_at: now, updated_at: now }).eq('id', a.id);
    await db.from('co_tenancy_approvals').insert({ kind: l.is_replacement ? 'replacement' : 'occupant', listing_id: l.id, application_id: a.id, group_id: l.group_id, requested_by: req.user.id, approver_id: approver });
    if (l.is_replacement && l.group_id) await db.from('co_tenancy_replacements').update({ status: 'landlord_pending', application_id: a.id, updated_at: now }).eq('listing_id', l.id).not('status', 'in', '(completed,cancelled)');
    void tell(approver, l.is_replacement ? 'Approve a replacement' : 'Approve a new occupant', `${nm(req.user)} wants ${a.applicant?.first_name ?? 'a verified applicant'} to join ${l.title}. Your decision is needed.`, { coApplicationId: a.id });
    void tell(a.applicant_id, 'Good news: shortlisted', `${l.title}: ${approver === l.landlord_id ? 'the landlord' : 'the household'} now needs to approve.`, { coApplicationId: a.id });
    await logActivity({ listingId: l.id, applicationId: a.id, actorId: req.user.id, action: 'application.sent_to_landlord' });
    return res.json({ status: 'pending_landlord_approval' });
  }
  await acceptApplication(a, l, req.user.id);
  res.json({ status: 'accepted' });
});

/**
 * Who must also say yes before an applicant is accepted: the landlord where needed; for a replacement with no landlord
 * on RentCreeb, the household lead (the person leaving can't choose their successor alone). Null: the lister decides.
 */
async function approverFor(l: any): Promise<string | null> {
  if (landlordMustApprove(l)) return l.landlord_id;
  if (l.is_replacement && l.group_id) {
    const { data: g } = await db.from('co_tenancy_groups').select('lead_id, landlord_id').eq('id', l.group_id).maybeSingle();
    if (g?.landlord_id && g.landlord_id !== l.creator_id) return g.landlord_id;
    if (g?.lead_id && g.lead_id !== l.creator_id) return g.lead_id;
  }
  return null;
}

/** Final acceptance: the applicant joins the household (or search group) as a pending member. */
async function acceptApplication(a: any, l: any, actorId: string) {
  const now = new Date().toISOString();
  await db.from('co_tenancy_applications').update({ status: 'accepted', decided_by: a.decided_by ?? actorId, decided_at: a.decided_at ?? now, updated_at: now }).eq('id', a.id);
  const room = a.room_id ? (await db.from('co_tenancy_rooms').select('*').eq('id', a.room_id).maybeSingle()).data : null;
  if (l.group_id) {
    const searching = l.model === 'joint_acquisition';
    // The one-membership index is partial, so this is a plain insert; only "already a member" is tolerated.
    const { error } = await db.from('co_tenancy_members').insert({
      group_id: l.group_id, user_id: a.applicant_id, room_id: a.room_id, application_id: a.id, role: l.model === 'landlord_managed' ? 'occupant' : 'co_tenant',
      share_kobo: Number(room?.rent_kobo ?? 0), deposit_kobo: Number(room?.deposit_kobo ?? 0), status: searching ? 'active' : 'pending', starts_on: a.move_in_date ?? null,
    });
    if (error && error.code !== '23505') throw error;
    if (l.is_replacement) await db.from('co_tenancy_replacements').update({ status: 'agreement_pending', application_id: a.id, incoming_user_id: a.applicant_id, updated_at: now }).eq('listing_id', l.id).not('status', 'in', '(completed,cancelled)');
    if (!searching) await refreshGroup(l.group_id);
  }
  void tell(a.applicant_id, 'Application accepted 🎉', l.model === 'joint_acquisition' ? `You’re in the group for ${l.title}. Plan your search together in Co-Tenancy.` : `${l.title}: next, everyone signs the co-tenancy agreement, then you pay your share.`, { coApplicationId: a.id, coGroupId: l.group_id });
  await logActivity({ listingId: l.id, applicationId: a.id, groupId: l.group_id, actorId, action: 'application.accepted' });
  await refreshListing(l.id);
}

// ───────── Viewings ─────────
r.post('/applications/:id/viewings', ...U, async (req, res) => {
  const b = z.object({ proposedAt: z.string().datetime({ offset: true }), method: z.enum(['in_person', 'video']).default('in_person'), message: z.string().trim().max(500).optional() }).parse(req.body);
  const { a, l, role } = await appFor(req.user.id, String(req.params.id));
  if (role === 'landlord') throw forbidden();
  if (!['under_review', 'viewing_requested', 'viewing_completed', 'pending_verification', 'submitted'].includes(a.status)) throw badRequest('Viewings are for open applications', 'BAD_STATE');
  if (Date.parse(b.proposedAt) < Date.now() + 30 * 60_000) throw badRequest('Choose a time at least 30 minutes from now');
  const v = unwrap(await db.from('co_tenancy_viewings').insert({ application_id: a.id, requested_by: req.user.id, proposed_at: b.proposedAt, method: b.method, message: b.message ?? null }).select().single());
  if (a.status !== 'pending_verification') await db.from('co_tenancy_applications').update({ status: 'viewing_requested', last_activity_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('id', a.id);
  const other = role === 'applicant' ? l.creator_id : a.applicant_id;
  void tell(other, 'Viewing requested', `${nm(req.user)} proposed a ${b.method === 'video' ? 'video ' : ''}viewing of ${l.title}.`, { coApplicationId: a.id });
  await logActivity({ listingId: l.id, applicationId: a.id, actorId: req.user.id, action: 'viewing.requested', detail: { method: b.method } });
  res.status(201).json({ viewing: v });
});
r.post('/viewings/:id/respond', ...U, async (req, res) => {
  const b = z.object({ action: z.enum(['accept', 'decline', 'reschedule', 'complete', 'cancel']), counterAt: z.string().datetime({ offset: true }).optional(), note: z.string().trim().max(500).optional() }).parse(req.body);
  const { data: v } = await db.from('co_tenancy_viewings').select('*').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!v) throw notFound('Viewing not found');
  const { a, l, role } = await appFor(req.user.id, v.application_id);
  if (role === 'landlord') throw forbidden();
  const mine = v.requested_by === req.user.id;
  const now = new Date().toISOString();
  if (b.action === 'cancel') { if (!mine && b.action === 'cancel' && v.status === 'requested') throw badRequest('Decline it instead'); }
  else if (b.action === 'complete') { if (role !== 'creator' || v.status !== 'accepted') throw badRequest('Only an accepted viewing can be marked done, by the lister', 'BAD_STATE'); }
  else if (mine || v.status !== 'requested') throw badRequest('Only the other person can answer this request', 'BAD_STATE');
  if (b.action === 'reschedule' && (!b.counterAt || Date.parse(b.counterAt) < Date.now() + 30 * 60_000)) throw badRequest('Suggest a time at least 30 minutes from now');
  const status = { accept: 'accepted', decline: 'declined', reschedule: 'rescheduled', complete: 'completed', cancel: 'cancelled' }[b.action];
  await db.from('co_tenancy_viewings').update({ status, counter_at: b.counterAt ?? null, response_note: b.note ?? null, updated_at: now }).eq('id', v.id);
  if (b.action === 'reschedule') await db.from('co_tenancy_viewings').insert({ application_id: a.id, requested_by: req.user.id, proposed_at: b.counterAt, method: v.method, message: b.note ?? 'Suggested another time' });
  if (b.action === 'complete' && ['viewing_requested', 'under_review'].includes(a.status)) await db.from('co_tenancy_applications').update({ status: 'viewing_completed', updated_at: now, last_activity_at: now }).eq('id', a.id);
  const other = role === 'applicant' ? l.creator_id : a.applicant_id;
  const msg = { accept: 'Viewing confirmed', decline: 'Viewing declined', reschedule: 'New viewing time suggested', complete: 'Viewing completed', cancel: 'Viewing cancelled' }[b.action];
  void tell(other, msg, `${l.title}${b.action === 'accept' ? ` on ${new Date(v.proposed_at).toLocaleString('en-NG', { timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'short' })}` : ''}.`, { coApplicationId: a.id });
  if (b.action === 'accept') void tell(req.user.id, 'Viewing confirmed', `${l.title}. Meet safely and keep payments on RentCreeb.`, { coApplicationId: a.id });
  await logActivity({ listingId: l.id, applicationId: a.id, actorId: req.user.id, action: `viewing.${b.action}` });
  res.json({ status });
});

// ───────── Approvals (landlord / manager) ─────────
r.get('/approvals', ...U, async (req, res) => {
  const data = await soft(db.from('co_tenancy_approvals').select(`*, listing:co_tenancy_listings(id, title, neighbourhood, lga, model, occupancy_limit, creator:profiles!co_tenancy_listings_creator_id_fkey(${PERSON})), application:co_tenancy_applications(id, occupation, employment_status, move_in_date, stay_months, intro, applicant:profiles!co_tenancy_applications_applicant_id_fkey(${PERSON}))`)
    .eq('approver_id', req.user.id).order('created_at', { ascending: false }).limit(100), [] as any[]);
  res.json({ approvals: data });
});
r.post('/approvals/:id/decide', ...U, async (req, res) => {
  const b = z.object({ approve: z.boolean(), note: z.string().trim().max(1000).optional(), occupancyLimit: z.number().int().min(1).max(50).optional() }).parse(req.body);
  const { data: ap } = await db.from('co_tenancy_approvals').select('*').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!ap || ap.approver_id !== req.user.id) throw notFound('Approval not found');
  if (ap.status !== 'pending') throw badRequest('Already decided', 'BAD_STATE');
  if (!b.approve && (!b.note || b.note.length < 3)) throw badRequest('Give a reason');
  const now = new Date().toISOString();
  const { data: done } = await db.from('co_tenancy_approvals').update({ status: b.approve ? 'approved' : 'rejected', note: b.note ?? ap.note, decided_by: req.user.id, decided_at: now }).eq('id', ap.id).eq('status', 'pending').select('id').maybeSingle();
  if (!done) throw conflict('Already decided');
  await applyApproval(ap, b.approve, b.note ?? null, req.user.id, b.occupancyLimit);
  res.json({ status: b.approve ? 'approved' : 'rejected' });
});
/** Shared with the admin queue (uploaded consent documents). */
export async function applyApproval(ap: any, approve: boolean, note: string | null, actorId: string, occupancyLimit?: number) {
  const { data: l } = ap.listing_id ? await db.from('co_tenancy_listings').select('*').eq('id', ap.listing_id).maybeSingle() : { data: null as any };
  const now = new Date();
  if (ap.kind === 'listing_permission' && l) {
    if (approve) {
      const live = ['pending_landlord_approval', 'pending_verification'].includes(l.status);
      await db.from('co_tenancy_listings').update({ permission_status: 'approved', occupancy_limit: occupancyLimit ?? l.occupancy_limit, updated_at: now.toISOString(),
        ...(live ? { status: 'published', published_at: now.toISOString(), expires_at: new Date(now.getTime() + 90 * 864e5).toISOString() } : {}) }).eq('id', l.id);
      void tell(l.creator_id, 'Co-tenancy approved', `${l.title} is approved${live ? ' and now live' : ''}.`, { coListingId: l.id });
    } else {
      await db.from('co_tenancy_listings').update({ permission_status: 'rejected', status: ['pending_landlord_approval', 'pending_verification'].includes(l.status) ? 'draft' : l.status, permission_note: note, updated_at: now.toISOString() }).eq('id', l.id);
      void tell(l.creator_id, 'Co-tenancy not approved', `${l.title}: ${note ?? 'permission was declined'}. You can’t publish it without permission.`, { coListingId: l.id });
    }
  }
  if ((ap.kind === 'occupant' || ap.kind === 'replacement') && ap.application_id) {
    const { data: a } = await db.from('co_tenancy_applications').select('*').eq('id', ap.application_id).maybeSingle();
    if (a && a.status === 'pending_landlord_approval' && l) {
      await db.from('co_tenancy_applications').update({ landlord_note: note, landlord_decided_at: now.toISOString(), updated_at: now.toISOString() }).eq('id', a.id);
      if (approve) await acceptApplication({ ...a, landlord_note: note }, l, actorId);
      else {
        await db.from('co_tenancy_applications').update({ status: 'rejected', decision_note: note ?? 'The landlord did not approve' }).eq('id', a.id);
        if (a.room_id) await db.from('co_tenancy_rooms').update({ status: 'available' }).eq('id', a.room_id).eq('status', 'reserved');
        void tell(a.applicant_id, 'Not approved by the landlord', `${l.title}: ${note ?? 'the landlord did not approve this occupant'}.`, { coApplicationId: a.id });
        void tell(l.creator_id, 'Landlord declined the applicant', `${l.title}: ${note ?? ''}`, { coListingId: l.id });
        if (ap.kind === 'replacement') await db.from('co_tenancy_replacements').update({ status: 'searching', application_id: null, incoming_user_id: null, updated_at: now.toISOString() }).eq('listing_id', l.id).not('status', 'in', '(completed,cancelled)');
        await refreshListing(l.id);
      }
    }
  }
  if (ap.kind === 'joint_application' && ap.group_id) {
    const { data: g } = await db.from('co_tenancy_groups').select('*').eq('id', ap.group_id).maybeSingle();
    if (g && g.status === 'applied') {
      if (approve) {
        await db.from('co_tenancy_groups').update({ kind: 'household', property_id: g.target_property_id, landlord_id: actorId, structure: 'joint_tenancy', status: 'pending_agreement', updated_at: now.toISOString() }).eq('id', g.id);
        await db.from('co_tenancy_members').update({ status: 'pending' }).eq('group_id', g.id).eq('status', 'active');
      } else await db.from('co_tenancy_groups').update({ status: 'searching', target_property_id: null, updated_at: now.toISOString() }).eq('id', g.id);
      const { data: ms } = await db.from('co_tenancy_members').select('user_id').eq('group_id', g.id).in('status', ['pending', 'active']);
      for (const m of ms ?? []) void tell(m.user_id, approve ? 'Joint application approved 🎉' : 'Joint application declined', approve ? `${g.name}: the landlord said yes. Set each person’s share, then sign the joint tenancy agreement.` : `${g.name}: ${note ?? 'the landlord declined'}. Keep searching together.`, { coGroupId: g.id });
    }
  }
  await logActivity({ listingId: ap.listing_id, applicationId: ap.application_id, groupId: ap.group_id, actorId, action: `approval.${ap.kind}.${approve ? 'approved' : 'rejected'}`, detail: { note } });
}

/** Landlord / manager overview: every co-tenancy on their properties, occupants, collection, approvals, exits, issues. */
r.get('/landlord', ...U, async (req, res) => {
  const uid = req.user.id;
  const groups = await soft(db.from('co_tenancy_groups').select(`id, name, status, structure, frequency, total_rent_kobo, start_date, end_date, listing_id, property_id, properties:properties!co_tenancy_groups_property_id_fkey(id, title, area), co_tenancy_members(id, status, role, share_kobo, user:profiles!co_tenancy_members_user_id_fkey(${PERSON}), room:co_tenancy_rooms(name))`)
    .eq('landlord_id', uid).neq('kind', 'search_group').order('updated_at', { ascending: false }).limit(200), [] as any[]);
  const ids = (groups as any[]).map((g) => g.id);
  const [obligations, exits, approvals, disputes, listings] = await Promise.all([
    ids.length ? soft(db.from('co_tenancy_obligations').select('group_id, user_id, kind, amount_kobo, paid_kobo, status, due_date').in('group_id', ids).eq('payee_id', uid).neq('status', 'cancelled'), [] as any[]) : [],
    ids.length ? soft(db.from('co_tenancy_exit_requests').select('id, group_id, departure_date, status, wants_replacement, user:profiles!co_tenancy_exit_requests_user_id_fkey(first_name, last_name)').in('group_id', ids).not('status', 'in', '(completed,cancelled)'), [] as any[]) : [],
    soft(db.from('co_tenancy_approvals').select('id, kind, created_at, listing:co_tenancy_listings(id, title)').eq('approver_id', uid).eq('status', 'pending'), [] as any[]),
    ids.length ? soft(db.from('co_tenancy_disputes').select('id, ref, kind, status, created_at, group_id').in('group_id', ids).in('status', ['open', 'investigating']), [] as any[]) : [],
    soft(db.from('co_tenancy_listings').select('id, title, status, model, occupancy_limit, creator_id').eq('landlord_id', uid).neq('status', 'cancelled').order('updated_at', { ascending: false }).limit(100), [] as any[]),
  ]);
  const sum = (xs: any[], k: string) => xs.reduce((s, x) => s + Number(x[k] ?? 0), 0);
  res.json({
    households: (groups as any[]).map((g) => {
      const o = (obligations as any[]).filter((x) => x.group_id === g.id);
      return { ...g, members: (g.co_tenancy_members ?? []).filter((m: any) => ['pending', 'active', 'exiting'].includes(m.status)), co_tenancy_members: undefined,
        expectedKobo: sum(o, 'amount_kobo'), collectedKobo: sum(o, 'paid_kobo'), overdue: o.filter((x) => x.status === 'overdue').length,
        perOccupant: Object.values(o.reduce((acc: any, x) => { acc[x.user_id] ??= { userId: x.user_id, dueKobo: 0, paidKobo: 0 }; acc[x.user_id].dueKobo += Number(x.amount_kobo); acc[x.user_id].paidKobo += Number(x.paid_kobo); return acc; }, {})) };
    }),
    exits, approvals, disputes, listings,
  });
});
r.patch('/listings/:id/occupancy-limit', ...U, async (req, res) => {
  const { limit } = z.object({ limit: z.number().int().min(1).max(50) }).parse(req.body);
  const l = await ownListing(req.user.id, String(req.params.id), { landlordToo: true });
  if (l.landlord_id !== req.user.id) throw forbidden('Only the landlord sets the occupancy limit');
  await db.from('co_tenancy_listings').update({ occupancy_limit: limit, updated_at: new Date().toISOString() }).eq('id', l.id);
  if (l.group_id) await db.from('co_tenancy_groups').update({ max_members: limit }).eq('id', l.group_id);
  await logActivity({ listingId: l.id, actorId: req.user.id, action: 'listing.occupancy_limit', detail: { limit } });
  res.json({ ok: true });
});

export default r;
