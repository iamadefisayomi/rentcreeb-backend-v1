import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { db, unwrap } from '../lib/supabase';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { kobo, uuid, fullName } from '../lib/common';
import { authenticate } from '../middleware/auth';
import { notify } from '../services/notify';
import { assertCapacity, entitlements } from '../services/plans';
import { signPrivateUrl } from '../lib/bunny';
import { listingQuality } from '../services/agentOS';
import { tenancyView, TENANCY_SELECT } from '../services/tenancy';
import { audit, buildStatement, marketRange, mustAccess, noi, PERMS, portfolioKpis, propertyAccess, ROLE_DEFAULTS, workspacePropertyIds, type Perm } from '../services/propertyOS';

/**
 * Property OS (migration 054) for landlords and property managers, on one shared property → building → unit model.
 * Owners grant scoped, time-bound authorisations; managers act only within them. Money: income is what was collected
 * (never rent merely due), expenses above a manager's limit wait for the owner, corrections are new records.
 */
const r = Router();
const U: RequestHandler[] = [authenticate];
const nm = (p: any) => fullName(p ?? {}) || 'RentCreeb user';
const today = () => new Date().toISOString().slice(0, 10);
const period = z.string().regex(/^\d{4}-\d{2}$/);
const thisPeriod = () => new Date().toISOString().slice(0, 7);
const privatePath = (uid: string) => z.string().startsWith(`user-docs/${uid}/`).max(500);
const soft = async <T>(p: PromiseLike<{ data: T | null; error?: any }>, fb: T): Promise<T> => { try { const x = await p; return (x.error ? fb : x.data ?? fb) as T; } catch { return fb; } };

// ───────── Profiles ─────────
r.get('/landlord-profile', ...U, async (req, res) => res.json({ profile: await soft(db.from('landlord_profiles').select('*').eq('user_id', req.user.id).maybeSingle(), null) }));
r.put('/landlord-profile', ...U, async (req, res) => {
  const b = z.object({ accountType: z.enum(['owner', 'representative', 'investor', 'organization', 'commercial']).optional(), companyName: z.string().max(160).nullable().optional(),
    cacNumber: z.string().max(40).nullable().optional(), businessAddress: z.string().max(300).nullable().optional(), emergencyName: z.string().max(120).nullable().optional(),
    emergencyPhone: z.string().max(30).nullable().optional(), rentGraceDays: z.number().int().min(0).max(60).optional(), emergencyLimitKobo: z.number().int().min(0).optional(),
    preapprovedCategories: z.array(z.string().max(40)).max(20).optional() }).parse(req.body);
  const row = Object.fromEntries(Object.entries({ account_type: b.accountType, company_name: b.companyName, cac_number: b.cacNumber, business_address: b.businessAddress, emergency_name: b.emergencyName,
    emergency_phone: b.emergencyPhone, rent_grace_days: b.rentGraceDays, emergency_limit_kobo: b.emergencyLimitKobo, preapproved_categories: b.preapprovedCategories }).filter(([, v]) => v !== undefined));
  res.json({ profile: unwrap(await db.from('landlord_profiles').upsert({ user_id: req.user.id, ...row, updated_at: new Date().toISOString() }, { onConflict: 'user_id' }).select().single()) });
});
r.get('/manager-profile', ...U, async (req, res) => res.json({ profile: await soft(db.from('manager_profiles').select('*').eq('user_id', req.user.id).maybeSingle(), null) }));
r.put('/manager-profile', ...U, async (req, res) => {
  const b = z.object({ accountType: z.enum(['independent', 'company', 'estate', 'commercial', 'shortlet', 'portfolio']).optional(), displayName: z.string().max(120).nullable().optional(),
    bio: z.string().max(2000).nullable().optional(), yearsExperience: z.number().int().min(0).max(70).nullable().optional(), areas: z.array(z.string().max(60)).max(30).optional(),
    specializations: z.array(z.string().max(40)).max(10).optional(), services: z.array(z.string().max(60)).max(20).optional(), qualifications: z.string().max(1000).nullable().optional(),
    clientReferences: z.string().max(1000).nullable().optional() }).parse(req.body);
  const prev = await soft(db.from('manager_profiles').select('public_slug').eq('user_id', req.user.id).maybeSingle(), null as any);
  const slug = prev?.public_slug ?? `${String(b.displayName || nm(req.user)).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'manager'}-${randomBytes(2).toString('hex')}`;
  const row = Object.fromEntries(Object.entries({ account_type: b.accountType, display_name: b.displayName, bio: b.bio, years_experience: b.yearsExperience, areas: b.areas, specializations: b.specializations,
    services: b.services, qualifications: b.qualifications, client_references: b.clientReferences }).filter(([, v]) => v !== undefined));
  res.json({ profile: unwrap(await db.from('manager_profiles').upsert({ user_id: req.user.id, public_slug: slug, ...row, updated_at: new Date().toISOString() }, { onConflict: 'user_id' }).select().single()) });
});
r.post('/manager-profile/submit', ...U, async (req, res) => {
  const { data } = await db.from('manager_profiles').update({ professional_status: 'submitted', updated_at: new Date().toISOString() }).eq('user_id', req.user.id).in('professional_status', ['none', 'rejected']).select('user_id').maybeSingle();
  if (!data) throw badRequest('Save your profile first, or it is already submitted');
  res.json({ ok: true, message: 'Submitted. We review experience and references; your identity must be verified too.' });
});
/** Public manager profile: performance from real records only. */
r.get('/managers/:slug', async (req, res) => {
  const { data: m } = await db.from('manager_profiles').select('*').eq('public_slug', String(req.params.slug).toLowerCase().slice(0, 80)).maybeSingle();
  if (!m) throw notFound('Manager not found');
  const [{ data: p }, { data: auths }, { data: reviews }] = await Promise.all([
    db.from('profiles').select('first_name, last_name, avatar_url, nin_verified, business_status, rating_avg, rating_count, created_at').eq('id', m.user_id).maybeSingle(),
    db.from('property_authorizations').select('property_id').eq('grantee_id', m.user_id).eq('role', 'manager').eq('status', 'active'),
    db.from('reviews').select('rating, comment, created_at').eq('agent_id', m.user_id).order('created_at', { ascending: false }).limit(10).then((x) => x, () => ({ data: [] as any[] })),
  ]);
  res.json({ manager: { name: m.display_name || nm(p), avatarUrl: p?.avatar_url, accountType: m.account_type, bio: m.bio, yearsExperience: m.years_experience, areas: m.areas, specializations: m.specializations, services: m.services,
    propertiesManaged: new Set((auths ?? []).map((a: any) => a.property_id)).size, rating: Number(p?.rating_avg ?? 0), reviews: Number(p?.rating_count ?? 0), since: p?.created_at },
    badges: [p?.nin_verified ? 'Identity Verified' : null, p?.business_status === 'verified' ? 'Organization Verified' : null, (auths ?? []).length ? 'Authorized Property Manager' : null, m.professional_status === 'verified' ? 'Professional Manager' : null].filter(Boolean),
    reviews: reviews ?? [] });
});

// ───────── Workspace: owned + managed properties, portfolios ─────────
r.get('/workspace', ...U, async (req, res) => {
  const { owned, managed } = await workspacePropertyIds(req.user.id);
  const ids = [...owned, ...managed];
  const [{ data: props }, { data: units }, { data: auths }, ports] = await Promise.all([
    ids.length ? db.from('properties').select('id, title, area, city, status, owner_id, portfolio_id, property_type, listed_in, authority_status, owner:profiles!properties_owner_id_fkey(first_name, last_name)').in('id', ids) : Promise.resolve({ data: [] as any[] }),
    ids.length ? db.from('units').select('id, property_id, status, building_id') .in('property_id', ids) : Promise.resolve({ data: [] as any[] }),
    managed.length ? db.from('property_authorizations').select('property_id, role, permissions, expires_on').eq('grantee_id', req.user.id).eq('status', 'active').in('property_id', managed) : Promise.resolve({ data: [] as any[] }),
    soft(db.from('property_portfolios').select('*').eq('workspace_id', req.user.id).order('name'), [] as any[]),
  ]);
  const ent = await entitlements(req.user).catch(() => null);
  res.json({
    portfolios: ports, plan: ent ? { name: ent.plan?.name, limits: ent.limits, usage: ent.usage } : null,
    properties: (props ?? []).map((p: any) => {
      const us = (units ?? []).filter((u: any) => u.property_id === p.id);
      const a = (auths ?? []).find((x: any) => x.property_id === p.id);
      return { ...p, ownerName: nm(p.owner), mine: p.owner_id === req.user.id, role: p.owner_id === req.user.id ? 'owner' : a?.role ?? 'team', permissions: p.owner_id === req.user.id ? PERMS : a?.permissions ?? [],
        authorizationExpires: a?.expires_on ?? null, units: us.length, occupied: us.filter((u: any) => u.status === 'occupied').length, vacant: us.filter((u: any) => u.status === 'vacant').length };
    }),
  });
});
r.post('/portfolios', ...U, async (req, res) => {
  const b = z.object({ name: z.string().trim().min(2).max(120), clientOwnerId: uuid.optional(), clientName: z.string().max(160).optional() }).parse(req.body);
  res.status(201).json({ portfolio: unwrap(await db.from('property_portfolios').insert({ workspace_id: req.user.id, name: b.name, client_owner_id: b.clientOwnerId ?? null, client_name: b.clientName ?? null }).select().single()) });
});
r.delete('/portfolios/:id', ...U, async (req, res) => { await db.from('property_portfolios').delete().eq('id', uuid.parse(req.params.id)).eq('workspace_id', req.user.id); res.status(204).end(); });
r.post('/properties/:id/portfolio', ...U, async (req, res) => {
  const { portfolioId } = z.object({ portfolioId: uuid.nullable() }).parse(req.body);
  const a = await mustAccess(req.user.id, String(req.params.id), 'property');
  if (portfolioId) { const { data: pf } = await db.from('property_portfolios').select('id').eq('id', portfolioId).eq('workspace_id', req.user.id).maybeSingle(); if (!pf) throw notFound('Portfolio not found'); }
  // Portfolios are the owner's grouping; a manager groups in their own portfolios without changing the owner's.
  if (!a.isOwner && portfolioId) { /* managers group via their portfolio's client link; property.portfolio_id stays the owner's */ return res.json({ ok: true, note: 'Grouped in your workspace.' }); }
  await db.from('properties').update({ portfolio_id: portfolioId }).eq('id', a.property.id);
  res.json({ ok: true });
});

// ───────── Buildings and units ─────────
r.get('/properties/:id/structure', ...U, async (req, res) => {
  const a = await mustAccess(req.user.id, String(req.params.id));
  const [{ data: b }, { data: u }, { data: t }] = await Promise.all([
    db.from('property_buildings').select('*').eq('property_id', a.property.id).order('position'),
    db.from('units').select('*').eq('property_id', a.property.id).order('label'),
    db.from('tenancies').select('id, unit_id, status, lease_end, rent_kobo, tenant:profiles!tenancies_tenant_id_fkey(first_name, last_name), invite_name').eq('property_id', a.property.id).eq('status', 'active'),
  ]);
  const canSeeTenants = a.perms.has('tenants');
  res.json({ property: { id: a.property.id, title: a.property.title, ownerId: a.property.owner_id }, role: a.role, permissions: [...a.perms], buildings: b ?? [],
    units: (u ?? []).map((x: any) => { const tt = (t ?? []).find((y: any) => y.unit_id === x.id); return { ...x, tenancy: tt && canSeeTenants ? { id: tt.id, tenant: tt.tenant ? nm(tt.tenant) : tt.invite_name, leaseEnd: tt.lease_end, rentKobo: Number(tt.rent_kobo) } : tt ? { id: tt.id } : null }; }) });
});
r.post('/properties/:id/buildings', ...U, async (req, res) => {
  const b = z.object({ name: z.string().trim().min(1).max(80), floors: z.number().int().min(0).max(200).optional() }).parse(req.body);
  const a = await mustAccess(req.user.id, String(req.params.id), 'property');
  const { data, error } = await db.from('property_buildings').insert({ property_id: a.property.id, name: b.name, floors: b.floors ?? null }).select().single();
  if (error) { if (error.code === '23505') throw conflict('There is already a building with that name'); throw error; }
  await audit(a.property.id, req.user.id, 'building.added', { name: b.name });
  res.status(201).json({ building: data });
});
r.delete('/buildings/:id', ...U, async (req, res) => {
  const { data: b } = await db.from('property_buildings').select('id, property_id').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!b) throw notFound('Building not found');
  await mustAccess(req.user.id, b.property_id, 'property');
  await db.from('property_buildings').delete().eq('id', b.id);
  res.status(204).end();
});
const UNIT = z.object({ label: z.string().trim().min(1).max(40), buildingId: uuid.nullable().optional(), floor: z.string().max(20).optional(), unitType: z.enum(['studio', '1_bed', '2_bed', '3_bed', '4_bed', 'other']).default('2_bed'),
  bedrooms: z.number().int().min(0).max(20).optional(), bathrooms: z.number().int().min(0).max(20).optional(), rentKobo: z.number().int().min(0).default(0), sizeSqm: z.number().positive().optional() });
r.post('/properties/:id/units/bulk', ...U, async (req, res) => {
  const { units } = z.object({ units: z.array(UNIT).min(1).max(300) }).parse(req.body);
  const a = await mustAccess(req.user.id, String(req.params.id), 'property');
  // Capacity counts against the person who adds units (the owner's plan for owners, the manager's for managers).
  await assertCapacity(req.user, 'units', units.length);
  const rows = units.map((u) => ({ property_id: a.property.id, label: u.label, building_id: u.buildingId ?? null, floor: u.floor ?? null, unit_type: u.unitType, bedrooms: u.bedrooms ?? null,
    bathrooms: u.bathrooms ?? 1, rent_kobo: u.rentKobo, size_sqm: u.sizeSqm ?? null, status: 'vacant', vacant_since: today() }));
  const { data, error } = await db.from('units').insert(rows).select('id, label');
  if (error) { if (error.code === '23505') throw conflict('A unit with one of those labels already exists'); throw error; }
  await db.from('properties').update({ unit_mode: 'mixed' }).eq('id', a.property.id).eq('unit_mode', 'single');
  await audit(a.property.id, req.user.id, 'units.added', { count: rows.length });
  res.status(201).json({ created: data?.length ?? 0 });
});
r.patch('/units/:id', ...U, async (req, res) => {
  const b = z.object({ status: z.enum(['vacant', 'unavailable', 'reserved', 'under_maintenance']).optional(), rentKobo: z.number().int().min(0).optional(), buildingId: uuid.nullable().optional(),
    floor: z.string().max(20).nullable().optional(), notes: z.string().max(1000).nullable().optional(), label: z.string().trim().min(1).max(40).optional() }).parse(req.body);
  const { data: u } = await db.from('units').select('*').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!u) throw notFound('Unit not found');
  const a = await mustAccess(req.user.id, u.property_id, 'property');
  // Asking rent changes are the owner's call unless pricing was delegated (the "listings" permission).
  if (b.rentKobo != null && b.rentKobo !== Number(u.rent_kobo) && !a.isOwner && !a.perms.has('listings')) throw forbidden('Ask the owner to approve a rent change', 'OWNER_APPROVAL');
  if (b.status && u.status === 'occupied') throw badRequest('This unit has an active tenancy. End the tenancy to change its status.', 'OCCUPIED');
  await db.from('units').update(Object.fromEntries(Object.entries({ status: b.status, rent_kobo: b.rentKobo, building_id: b.buildingId, floor: b.floor, notes: b.notes, label: b.label,
    vacant_since: b.status === 'vacant' && u.status !== 'vacant' ? today() : undefined }).filter(([, v]) => v !== undefined))).eq('id', u.id);
  await audit(u.property_id, req.user.id, 'unit.updated', { unitId: u.id, ...b, previousRent: b.rentKobo != null ? Number(u.rent_kobo) : undefined });
  res.json({ ok: true });
});
/** Update several units at once without touching tenancies (rent on an active tenancy only changes through renewal). */
r.post('/units/bulk', ...U, async (req, res) => {
  const b = z.object({ ids: z.array(uuid).min(1).max(300), status: z.enum(['vacant', 'unavailable', 'under_maintenance']).optional(), rentKobo: z.number().int().min(0).optional() }).parse(req.body);
  const { data: us } = await db.from('units').select('id, property_id, status').in('id', b.ids);
  const props = [...new Set((us ?? []).map((u: any) => u.property_id))];
  for (const pid of props) { const a = await mustAccess(req.user.id, pid, 'property'); if (b.rentKobo != null && !a.isOwner && !a.perms.has('listings')) throw forbidden('Ask the owner to approve rent changes', 'OWNER_APPROVAL'); }
  let updated = 0, skipped = 0;
  for (const u of us ?? []) {
    if (b.status && u.status === 'occupied') { skipped++; continue; }
    await db.from('units').update(Object.fromEntries(Object.entries({ status: b.status, rent_kobo: b.rentKobo }).filter(([, v]) => v !== undefined))).eq('id', u.id); updated++;
  }
  for (const pid of props) await audit(pid, req.user.id, 'units.bulk_updated', { status: b.status, rentKobo: b.rentKobo });
  res.json({ updated, skipped, note: skipped ? `${skipped} occupied unit(s) left unchanged.` : undefined });
});

// ───────── Listing visibility, private links, duplicate ─────────
r.post('/properties/:id/visibility', ...U, async (req, res) => {
  const { visibility } = z.object({ visibility: z.enum(['public', 'private_link', 'invite_only', 'agent_only', 'hidden']) }).parse(req.body);
  const a = await mustAccess(req.user.id, String(req.params.id), 'listings');
  const token = ['private_link', 'invite_only'].includes(visibility) ? a.property.private_token ?? randomBytes(9).toString('base64url') : a.property.private_token;
  await db.from('properties').update({ listing_visibility: visibility, private_token: token }).eq('id', a.property.id);
  await audit(a.property.id, req.user.id, 'listing.visibility', { visibility });
  res.json({ visibility, link: token && ['private_link', 'invite_only'].includes(visibility) ? `https://rentcreeb.com/property/${a.property.id}?k=${token}` : null });
});
r.post('/properties/:id/duplicate', ...U, async (req, res) => {
  const a = await mustAccess(req.user.id, String(req.params.id), 'listings');
  if (!a.isOwner) await assertCapacity(req.user, 'listings');
  const p = a.property;
  const copy = Object.fromEntries(Object.entries(p).filter(([k]) => !['id', 'created_at', 'updated_at', 'slug', 'status', 'private_token', 'ai_review', 'ai_reviewed_at', 'last_confirmed_at', 'availability_paused_at', 'legacy_id', 'quality_score', 'authority_status', 'authority_reviewed_at', 'inspected_at'].includes(k)));
  const { data } = await db.from('properties').insert({ ...copy, title: `${p.title} (copy)`, status: 'unlisted' }).select('id').single();
  const { data: media } = await db.from('property_media').select('url, media_type, position').eq('property_id', p.id);
  if (data && media?.length) await db.from('property_media').insert(media.map((m: any) => ({ ...m, property_id: data.id })));
  await audit(p.id, req.user.id, 'listing.duplicated', { copyId: data?.id });
  res.status(201).json({ id: data?.id, note: 'Saved as a draft. Edit the unit details, then submit it for review.' });
});
r.get('/properties/:id/pricing', ...U, async (req, res) => {
  const a = await mustAccess(req.user.id, String(req.params.id), 'listings');
  const p = a.property;
  const [range, { count: media }] = await Promise.all([marketRange({ area: p.area, type: p.property_type, bedrooms: p.bedrooms, period: p.price_period }), db.from('property_media').select('id', { count: 'exact', head: true }).eq('property_id', p.id)]);
  const q = listingQuality(p, media ?? 0);
  const price = Number(p.price_kobo);
  const flag = range.medianKobo && range.comparables >= 5 ? (price < range.medianKobo * 0.5 ? 'Much lower than similar listings: check the price is right.' : price > range.medianKobo * 1.8 ? 'Much higher than similar listings: expect fewer enquiries.' : null) : null;
  res.json({ ...range, yourPriceKobo: price, priceFlag: flag, quality: q, note: `${range.note} Nothing is changed until you change it.` });
});
r.get('/market', ...U, async (req, res) => {
  const q = z.object({ area: z.string().max(60).optional(), type: z.string().max(40).optional(), bedrooms: z.coerce.number().int().min(0).max(20).optional(), period: z.enum(['year', 'month', 'outright']).optional() }).parse(req.query);
  res.json(await marketRange(q));
});

// ───────── Authorisations ─────────
const AUTH_SELECT = '*, grantee:profiles!property_authorizations_grantee_id_fkey(id, first_name, last_name, role, nin_verified), owner:profiles!property_authorizations_owner_id_fkey(id, first_name, last_name), properties(id, title, area)';
r.get('/properties/:id/authorizations', ...U, async (req, res) => {
  const a = await mustAccess(req.user.id, String(req.params.id));
  const { data } = await db.from('property_authorizations').select(AUTH_SELECT).eq('property_id', a.property.id).order('created_at', { ascending: false });
  res.json({ authorizations: a.isOwner ? data ?? [] : (data ?? []).filter((x: any) => x.grantee_id === req.user.id), permissions: PERMS, defaults: ROLE_DEFAULTS });
});
r.get('/authorizations', ...U, async (req, res) => {
  const [{ data: given }, { data: received }] = await Promise.all([
    db.from('property_authorizations').select(AUTH_SELECT).eq('owner_id', req.user.id).order('created_at', { ascending: false }).limit(300),
    db.from('property_authorizations').select(AUTH_SELECT).eq('grantee_id', req.user.id).order('created_at', { ascending: false }).limit(300),
  ]);
  res.json({ given: given ?? [], received: received ?? [] });
});
/** The owner grants access to a manager, agent, finance officer or co-owner. Active at once; the grantee is told. */
r.post('/properties/:id/authorizations', ...U, async (req, res) => {
  const b = z.object({ granteeId: uuid.optional(), granteeEmail: z.string().email().optional(), role: z.enum(['manager', 'agent', 'finance', 'co_owner']),
    permissions: z.array(z.enum(PERMS)).max(PERMS.length).optional(), unitIds: z.array(uuid).max(500).optional(), spendingLimitKobo: z.number().int().min(0).default(0),
    commissionPct: z.number().min(0).max(30).optional(), commissionFixedKobo: z.number().int().min(0).optional(), expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    agreementId: uuid.optional(), note: z.string().max(500).optional() }).parse(req.body);
  const a = await mustAccess(req.user.id, String(req.params.id));
  if (!a.isOwner) throw forbidden('Only the owner can authorise someone on this property', 'OWNER_ONLY');
  let grantee = b.granteeId ?? null;
  if (!grantee && b.granteeEmail) grantee = (await db.from('profiles').select('id').ilike('email', b.granteeEmail.replace(/[%_]/g, '')).maybeSingle()).data?.id ?? null;
  if (!grantee) throw notFound('No RentCreeb account with that email. Ask them to sign up first.');
  if (grantee === req.user.id) throw badRequest('That’s you');
  if (b.expiresOn && b.expiresOn <= today()) throw badRequest('The end date must be in the future');
  if (b.agreementId) { const { data: ag } = await db.from('management_agreements').select('id, owner_id, manager_id, status').eq('id', b.agreementId).maybeSingle(); if (!ag || ag.owner_id !== req.user.id || ag.manager_id !== grantee) throw badRequest('That agreement isn’t between you and this person'); }
  const perms = (b.permissions ?? ROLE_DEFAULTS[b.role]).filter((p) => b.role === 'agent' ? ['listings', 'inspections'].includes(p) : true);
  const { data, error } = await db.from('property_authorizations').insert({ property_id: a.property.id, owner_id: req.user.id, grantee_id: grantee, role: b.role, permissions: perms, unit_ids: b.unitIds ?? null,
    spending_limit_kobo: b.spendingLimitKobo, commission_pct: b.commissionPct ?? null, commission_fixed_kobo: b.commissionFixedKobo ?? null, expires_on: b.expiresOn ?? null, agreement_id: b.agreementId ?? null,
    requested_by: 'owner', status: 'active', note: b.note ?? null, decided_at: new Date().toISOString() }).select().single();
  if (error) { if (error.code === '23505') throw conflict('They already have access in this role. Edit or revoke it first.'); throw error; }
  await audit(a.property.id, req.user.id, 'authorization.granted', { grantee, role: b.role, permissions: perms, expiresOn: b.expiresOn ?? null, spendingLimitKobo: b.spendingLimitKobo });
  void notify(grantee, 'authorization', `You were authorised on ${a.property.title}`, `${nm(req.user)} added you as ${b.role.replace('_', '-')}${b.expiresOn ? ` until ${b.expiresOn}` : ''}.`, { propertyId: a.property.id });
  res.status(201).json({ authorization: data });
});
/** A manager or agent asks for authority. Owner on RentCreeb approves; otherwise RentCreeb reviews the signed evidence. */
r.post('/authorizations/request', ...U, async (req, res) => {
  const b = z.object({ propertyId: uuid, role: z.enum(['manager', 'agent']), permissions: z.array(z.enum(PERMS)).optional(), evidencePath: privatePath(req.user.id).optional(), note: z.string().max(500).optional(),
    expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.body);
  const { data: p } = await db.from('properties').select('id, title, owner_id').eq('id', b.propertyId).maybeSingle();
  if (!p) throw notFound('Property not found');
  if (p.owner_id === req.user.id) throw badRequest('You already own this property');
  if (!req.user.nin_verified) throw forbidden('Verify your identity before requesting authority on a property', 'VERIFICATION_REQUIRED');
  const { data, error } = await db.from('property_authorizations').insert({ property_id: p.id, owner_id: p.owner_id, grantee_id: req.user.id, role: b.role, permissions: b.permissions ?? ROLE_DEFAULTS[b.role],
    requested_by: 'grantee', evidence_path: b.evidencePath ?? null, note: b.note ?? null, expires_on: b.expiresOn ?? null, status: 'pending' }).select().single();
  if (error) { if (error.code === '23505') throw conflict('You already have a request or access on this property'); throw error; }
  void notify(p.owner_id, 'authorization', 'Authority requested on your property', `${nm(req.user)} asked to act as ${b.role} on ${p.title}. Approve or decline it.`, { authorizationId: data.id, propertyId: p.id });
  await audit(p.id, req.user.id, 'authorization.requested', { role: b.role });
  res.status(201).json({ authorization: data, note: 'Sent to the owner. Nothing is accessible until they approve.' });
});
r.post('/authorizations/:id/:action', ...U, async (req, res) => {
  const action = z.enum(['approve', 'decline', 'suspend', 'reactivate', 'revoke', 'resign', 'update']).parse(req.params.action);
  const { data: x } = await db.from('property_authorizations').select('*, properties(title)').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!x) throw notFound('Authorisation not found');
  const owner = x.owner_id === req.user.id; const grantee = x.grantee_id === req.user.id;
  if (!owner && !(grantee && action === 'resign')) throw forbidden('Only the owner can change this authorisation');
  const now = new Date().toISOString();
  let patch: any;
  if (action === 'approve') { if (x.status !== 'pending') throw badRequest('Not waiting for approval'); patch = { status: 'active', decided_at: now }; }
  else if (action === 'decline') { if (x.status !== 'pending') throw badRequest('Not waiting for approval'); patch = { status: 'declined', decided_at: now }; }
  else if (action === 'suspend') patch = { status: 'suspended' };
  else if (action === 'reactivate') { if (x.status !== 'suspended') throw badRequest('Not suspended'); patch = { status: 'active' }; }
  else if (action === 'revoke' || action === 'resign') {
    const { reason } = z.object({ reason: z.string().trim().max(500).optional() }).parse(req.body ?? {});
    patch = { status: 'revoked', revoked_at: now, revoke_reason: reason ?? (action === 'resign' ? 'Resigned by the grantee' : null) };
  } else {
    const b = z.object({ permissions: z.array(z.enum(PERMS)).optional(), spendingLimitKobo: z.number().int().min(0).optional(), expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
      unitIds: z.array(uuid).nullable().optional() }).parse(req.body);
    patch = Object.fromEntries(Object.entries({ permissions: b.permissions, spending_limit_kobo: b.spendingLimitKobo, expires_on: b.expiresOn, unit_ids: b.unitIds }).filter(([, v]) => v !== undefined));
  }
  await db.from('property_authorizations').update(patch).eq('id', x.id);
  await audit(x.property_id, req.user.id, `authorization.${action}`, { authorizationId: x.id, before: { status: x.status, permissions: x.permissions, spendingLimit: x.spending_limit_kobo }, after: patch });
  const other = owner ? x.grantee_id : x.owner_id;
  void notify(other, 'authorization', `Authorisation ${action === 'update' ? 'changed' : action === 'approve' ? 'approved' : action + 'd'}`, `${(x as any).properties?.title ?? 'A property'}: ${x.role}.`, { authorizationId: x.id, propertyId: x.property_id });
  res.json({ ok: true });
});

// ───────── Management agreements (owner ↔ manager) ─────────
const AG_SELECT = '*, owner:profiles!management_agreements_owner_id_fkey(id, first_name, last_name, email), manager:profiles!management_agreements_manager_id_fkey(id, first_name, last_name)';
r.get('/agreements', ...U, async (req, res) => {
  const { data } = await db.from('management_agreements').select(AG_SELECT).or(`owner_id.eq.${req.user.id},manager_id.eq.${req.user.id}`).order('created_at', { ascending: false }).limit(200);
  res.json({ agreements: (data ?? []).map((a: any) => ({ ...a, side: a.owner_id === req.user.id ? 'owner' : 'manager' })) });
});
const AGREEMENT = z.object({ ownerId: uuid.optional(), ownerEmail: z.string().email().optional(), ownerName: z.string().max(160).optional(), ownerPhone: z.string().max(30).optional(),
  title: z.string().max(160).optional(), services: z.array(z.string().max(60)).max(20).default([]),
  feeType: z.enum(['pct_collected', 'pct_due', 'fixed_monthly', 'fixed_annual', 'per_unit', 'none', 'custom']), feeValue: z.number().min(0),
  feeOnServiceCharge: z.boolean().default(false), feeOnVacant: z.boolean().default(false), leasingCommissionPct: z.number().min(0).max(30).optional(),
  rentCollection: z.boolean().default(false), spendingLimitKobo: z.number().int().min(0).default(0), reporting: z.enum(['monthly', 'quarterly']).default('monthly'),
  startsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), endsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), terms: z.string().max(8000).optional(), documentPath: z.string().max(500).optional() });
r.post('/agreements', ...U, async (req, res) => {
  const b = AGREEMENT.parse(req.body);
  if (b.feeType.startsWith('pct') && b.feeValue > 30) throw badRequest('A percentage fee above 30% looks wrong. Check it.');
  let ownerId = b.ownerId ?? null;
  if (!ownerId && b.ownerEmail) ownerId = (await db.from('profiles').select('id').ilike('email', b.ownerEmail.replace(/[%_]/g, '')).maybeSingle()).data?.id ?? null;
  if (ownerId === req.user.id) throw badRequest('You can’t manage for yourself');
  if (ownerId) {
    const ent = await entitlements(req.user).catch(() => null);
    const limit = Number((ent?.plan as any)?.limits?.owners ?? 0);
    if (limit) { const { data: cur } = await db.from('management_agreements').select('owner_id').eq('manager_id', req.user.id).in('status', ['proposed', 'active']); const n = new Set((cur ?? []).map((x: any) => x.owner_id).filter(Boolean)); if (!n.has(ownerId) && n.size >= limit) throw forbidden(`Your plan covers ${limit} owner${limit === 1 ? '' : 's'}. Upgrade to add more.`, 'LISTING_LIMIT_REACHED'); }
  }
  const row = { owner_id: ownerId, owner_name: b.ownerName ?? null, owner_email: b.ownerEmail ?? null, owner_phone: b.ownerPhone ?? null, manager_id: req.user.id, title: b.title ?? 'Property management agreement',
    services: b.services, fee_type: b.feeType, fee_value: b.feeValue, fee_on_service_charge: b.feeOnServiceCharge, fee_on_vacant: b.feeOnVacant, leasing_commission_pct: b.leasingCommissionPct ?? null,
    rent_collection: b.rentCollection, spending_limit_kobo: b.spendingLimitKobo, reporting: b.reporting, starts_on: b.startsOn ?? today(), ends_on: b.endsOn ?? null, terms: b.terms ?? null,
    document_path: b.documentPath ?? null, status: ownerId ? 'proposed' : 'draft' };
  const ag = unwrap(await db.from('management_agreements').insert(row).select().single());
  if (ownerId) void notify(ownerId, 'authorization', 'Management agreement to review', `${nm(req.user)} proposed managing your property. Review the fee and terms.`, { agreementId: ag.id });
  res.status(201).json({ agreement: ag, note: ownerId ? 'Sent to the owner to accept.' : 'Saved. When the owner joins RentCreeb with this email, send it to them.' });
});
r.post('/agreements/:id/:action', ...U, async (req, res) => {
  const action = z.enum(['accept', 'decline', 'end', 'revise']).parse(req.params.action);
  const { data: ag } = await db.from('management_agreements').select('*').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!ag || (ag.owner_id !== req.user.id && ag.manager_id !== req.user.id)) throw notFound('Agreement not found');
  const now = new Date().toISOString();
  if (action === 'accept' || action === 'decline') {
    if (ag.owner_id !== req.user.id || ag.status !== 'proposed') throw badRequest('Nothing for you to answer');
    await db.from('management_agreements').update({ status: action === 'accept' ? 'active' : 'declined', owner_accepted_at: action === 'accept' ? now : null, updated_at: now }).eq('id', ag.id);
    if (action === 'accept' && ag.supersedes_id) await db.from('management_agreements').update({ status: 'ended', updated_at: now }).eq('id', ag.supersedes_id);
    void notify(ag.manager_id, 'authorization', action === 'accept' ? 'Agreement accepted ✅' : 'Agreement declined', action === 'accept' ? 'The owner can now authorise you on their properties.' : 'The owner declined the agreement.', { agreementId: ag.id });
    return res.json({ status: action === 'accept' ? 'active' : 'declined' });
  }
  if (action === 'end') {
    if (ag.status !== 'active') throw badRequest('Only an active agreement can end');
    await db.from('management_agreements').update({ status: 'ended', ends_on: today(), updated_at: now }).eq('id', ag.id);
    // Ending the agreement ends the authorisations attached to it.
    await db.from('property_authorizations').update({ status: 'revoked', revoked_at: now, revoke_reason: 'Management agreement ended' }).eq('agreement_id', ag.id).in('status', ['active', 'pending', 'suspended']);
    void notify(ag.owner_id === req.user.id ? ag.manager_id : ag.owner_id, 'authorization', 'Management agreement ended', 'Access under this agreement has ended. Records are kept.', { agreementId: ag.id });
    return res.json({ status: 'ended' });
  }
  if (ag.manager_id !== req.user.id) throw forbidden('The manager proposes revisions');
  const b = AGREEMENT.partial().parse(req.body);
  const next = { ...ag, id: undefined, created_at: undefined, version: Number(ag.version) + 1, supersedes_id: ag.id, status: 'proposed', owner_accepted_at: null, updated_at: now,
    ...Object.fromEntries(Object.entries({ services: b.services, fee_type: b.feeType, fee_value: b.feeValue, rent_collection: b.rentCollection, spending_limit_kobo: b.spendingLimitKobo, reporting: b.reporting, ends_on: b.endsOn, terms: b.terms, document_path: b.documentPath }).filter(([, v]) => v !== undefined)) };
  delete (next as any).id; delete (next as any).created_at;
  const nv = unwrap(await db.from('management_agreements').insert(next).select().single());
  if (ag.owner_id) void notify(ag.owner_id, 'authorization', 'Revised management agreement', 'Your manager proposed new terms. The current agreement stays in force until you accept.', { agreementId: nv.id });
  res.status(201).json({ agreement: nv });
});

// ───────── Owners (manager CRM) and the owner portal ─────────
r.get('/owners', ...U, async (req, res) => {
  const [{ data: ags }, { data: auths }, ports] = await Promise.all([
    db.from('management_agreements').select(AG_SELECT).eq('manager_id', req.user.id).in('status', ['draft', 'proposed', 'active']),
    db.from('property_authorizations').select('owner_id, property_id, status, expires_on, owner:profiles!property_authorizations_owner_id_fkey(id, first_name, last_name, email, phone, nin_verified)').eq('grantee_id', req.user.id).eq('role', 'manager').in('status', ['active', 'pending', 'suspended']),
    soft(db.from('property_portfolios').select('*').eq('workspace_id', req.user.id), [] as any[]),
  ]);
  const map = new Map<string, any>();
  for (const a of ags ?? []) { const k = a.owner_id ?? `email:${a.owner_email ?? a.id}`; map.set(k, { ...(map.get(k) ?? {}), key: k, ownerId: a.owner_id, name: a.owner ? nm(a.owner) : a.owner_name, email: a.owner?.email ?? a.owner_email, agreement: a, properties: map.get(k)?.properties ?? [] }); }
  for (const x of auths ?? []) { const k = x.owner_id; const cur = map.get(k) ?? { key: k, ownerId: k, name: nm(x.owner), email: (x.owner as any)?.email, verified: !!(x.owner as any)?.nin_verified, properties: [] }; cur.properties = [...new Set([...(cur.properties ?? []), x.property_id])]; map.set(k, cur); }
  res.json({ owners: [...map.values()].map((o) => ({ ...o, portfolios: ports.filter((p: any) => p.client_owner_id === o.ownerId).map((p: any) => ({ id: p.id, name: p.name })), propertyCount: (o.properties ?? []).length })) });
});
r.get('/owner-portal', ...U, async (req, res) => {
  const { data: props } = await db.from('properties').select('id, title, area').eq('owner_id', req.user.id).neq('status', 'archived');
  const ids = (props ?? []).map((p: any) => p.id);
  const [{ data: auths }, { data: pending }, { data: statements }, { data: activity }, { data: ags }] = await Promise.all([
    ids.length ? db.from('property_authorizations').select(AUTH_SELECT).in('property_id', ids).in('status', ['active', 'pending', 'suspended']) : Promise.resolve({ data: [] as any[] }),
    ids.length ? db.from('property_expenses').select('*, properties(title), recorder:profiles!property_expenses_recorded_by_fkey(first_name, last_name)').in('property_id', ids).eq('status', 'pending_approval') : Promise.resolve({ data: [] as any[] }),
    db.from('owner_statements').select('id, period, status, totals, manager_id, sent_at').eq('owner_id', req.user.id).neq('status', 'draft').order('period', { ascending: false }).limit(24).then((x) => x, () => ({ data: [] as any[] })),
    ids.length ? db.from('property_audit_logs').select('action, details, created_at, property_id, actor:profiles!property_audit_logs_actor_id_fkey(first_name, last_name)').in('property_id', ids).neq('actor_id', req.user.id).order('created_at', { ascending: false }).limit(50) : Promise.resolve({ data: [] as any[] }),
    db.from('management_agreements').select(AG_SELECT).eq('owner_id', req.user.id).in('status', ['proposed', 'active']),
  ]);
  res.json({ properties: props ?? [], authorizations: auths ?? [], pendingExpenses: pending ?? [], statements: statements ?? [], activity: activity ?? [], agreements: ags ?? [], kpis: await portfolioKpis(ids).catch(() => null) });
});

// ───────── Money: expenses (maker-checker), other income, rent ledger, statements ─────────
r.post('/expenses', ...U, async (req, res) => {
  const b = z.object({ propertyId: uuid, unitId: uuid.optional(), category: z.enum(['maintenance', 'repairs', 'cleaning', 'security', 'utilities', 'management_fee', 'agent_commission', 'insurance', 'tax', 'renovation', 'mortgage', 'capex', 'legal', 'marketing', 'other']),
    classification: z.enum(['operating', 'capital', 'financing', 'tax']).optional(), amountKobo: kobo, incurredOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), vendor: z.string().max(160).optional(),
    description: z.string().max(1000).optional(), receiptPath: privatePath(req.user.id).optional(), jobId: uuid.optional() }).parse(req.body);
  const a = await mustAccess(req.user.id, b.propertyId, 'maintenance').catch(() => mustAccess(req.user.id, b.propertyId, 'finance'));
  const cls = b.classification ?? (b.category === 'mortgage' ? 'financing' : b.category === 'tax' ? 'tax' : ['renovation', 'capex'].includes(b.category) ? 'capital' : 'operating');
  const needsOwner = !a.isOwner && b.amountKobo > a.spendingLimitKobo;
  const e = unwrap(await db.from('property_expenses').insert({ property_id: b.propertyId, unit_id: b.unitId ?? null, recorded_by: req.user.id, category: b.category, classification: cls, amount_kobo: b.amountKobo,
    incurred_on: b.incurredOn ?? today(), vendor: b.vendor ?? null, description: b.description ?? null, receipt_path: b.receiptPath ?? null, job_id: b.jobId ?? null, status: needsOwner ? 'pending_approval' : 'recorded' }).select().single());
  await audit(b.propertyId, req.user.id, 'expense.recorded', { expenseId: e.id, amountKobo: b.amountKobo, category: b.category, status: e.status });
  if (needsOwner) void notify(a.property.owner_id, 'authorization', 'Expense needs your approval', `${nm(req.user)}: ₦${(b.amountKobo / 100).toLocaleString('en-NG')} ${b.category} on ${a.property.title}.`, { expenseId: e.id, propertyId: b.propertyId });
  res.status(201).json({ expense: e, note: needsOwner ? 'Above your spending limit: sent to the owner for approval.' : undefined });
});
r.get('/expenses', ...U, async (req, res) => {
  const q = z.object({ propertyId: uuid.optional(), status: z.string().max(20).optional() }).parse(req.query);
  const { owned, managed } = await workspacePropertyIds(req.user.id);
  const ids = q.propertyId ? [q.propertyId] : [...owned, ...managed];
  if (q.propertyId) await mustAccess(req.user.id, q.propertyId);
  if (!ids.length) return res.json({ expenses: [] });
  let s = db.from('property_expenses').select('*, properties(title)').in('property_id', ids).order('incurred_on', { ascending: false }).limit(500);
  if (q.status) s = s.eq('status', q.status);
  res.json({ expenses: await soft(s, [] as any[]) });
});
r.post('/expenses/:id/:decision', ...U, async (req, res) => {
  const decision = z.enum(['approve', 'reject', 'void']).parse(req.params.decision);
  const { note } = z.object({ note: z.string().max(500).optional() }).parse(req.body ?? {});
  const { data: e } = await db.from('property_expenses').select('*, properties(owner_id, title)').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!e) throw notFound('Expense not found');
  const isOwner = (e as any).properties?.owner_id === req.user.id;
  if (decision !== 'void' && (!isOwner || e.status !== 'pending_approval')) throw forbidden('Only the owner approves this', 'OWNER_ONLY');
  if (decision === 'void' && !(isOwner || e.recorded_by === req.user.id)) throw forbidden();
  if (decision === 'void' && !note) throw badRequest('Say why it’s being voided (it stays in the record)');
  // One person can't both raise and approve the same large expense.
  if (decision === 'approve' && e.recorded_by === req.user.id && !isOwner) throw forbidden('Someone else must approve an expense you raised');
  await db.from('property_expenses').update({ status: decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'void', approved_by: req.user.id, approved_at: new Date().toISOString(), decision_note: note ?? null }).eq('id', e.id);
  await audit(e.property_id, req.user.id, `expense.${decision}`, { expenseId: e.id, amountKobo: Number(e.amount_kobo), note });
  if (e.recorded_by !== req.user.id) void notify(e.recorded_by, 'authorization', `Expense ${decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'voided'}`, `₦${(Number(e.amount_kobo) / 100).toLocaleString('en-NG')} on ${(e as any).properties?.title ?? 'a property'}.`, { expenseId: e.id });
  res.json({ ok: true });
});
r.get('/expenses/:id/receipt', ...U, async (req, res) => {
  const { data: e } = await db.from('property_expenses').select('property_id, receipt_path').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!e?.receipt_path) throw notFound('No receipt');
  await mustAccess(req.user.id, e.property_id);
  res.json({ url: signPrivateUrl(e.receipt_path, 300) });
});
r.post('/income', ...U, async (req, res) => {
  const b = z.object({ propertyId: uuid, unitId: uuid.optional(), kind: z.enum(['service_charge', 'parking', 'shortlet', 'deposit', 'other']), amountKobo: z.number().int().refine((n) => n !== 0),
    receivedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), reference: z.string().max(120).optional(), note: z.string().max(500).optional(), adjustsId: uuid.optional() }).parse(req.body);
  await mustAccess(req.user.id, b.propertyId, 'finance').catch(() => mustAccess(req.user.id, b.propertyId, 'rent_view'));
  if (b.amountKobo < 0 && !b.adjustsId) throw badRequest('A negative amount must correct an earlier entry');
  const x = unwrap(await db.from('property_income').insert({ property_id: b.propertyId, unit_id: b.unitId ?? null, recorded_by: req.user.id, kind: b.kind, amount_kobo: b.amountKobo, received_on: b.receivedOn ?? today(),
    source: 'manual', reference: b.reference ?? null, note: b.note ?? null, adjusts_id: b.adjustsId ?? null }).select().single());
  await audit(b.propertyId, req.user.id, 'income.recorded', { incomeId: x.id, amountKobo: b.amountKobo, kind: b.kind });
  res.status(201).json({ income: x });
});
r.get('/rent-ledger', ...U, async (req, res) => {
  const q = z.object({ propertyId: uuid.optional() }).parse(req.query);
  const { owned, managed } = await workspacePropertyIds(req.user.id, undefined);
  let ids = q.propertyId ? [q.propertyId] : [...owned];
  if (!q.propertyId) { const ok = await workspacePropertyIds(req.user.id, 'rent_view'); ids = [...owned, ...ok.managed]; }
  else await mustAccess(req.user.id, q.propertyId, 'rent_view');
  void managed;
  const { data: ts } = ids.length ? await db.from('tenancies').select('id, property_id, unit_label, properties(title), tenant:profiles!tenancies_tenant_id_fkey(first_name, last_name), invite_name').in('property_id', ids) : { data: [] as any[] };
  const tids = (ts ?? []).map((t: any) => t.id);
  const { data: rps } = tids.length ? await db.from('rent_payments').select('*').in('tenancy_id', tids).order('due_date', { ascending: false }).limit(1000) : { data: [] as any[] };
  const t0 = today();
  res.json({ payments: (rps ?? []).map((p: any) => {
    const t = (ts ?? []).find((x: any) => x.id === p.tenancy_id);
    const source = p.status !== 'paid' ? null : ['paystack', 'rentsave'].includes(p.method) ? 'Through RentCreeb' : p.confirmation === 'tenant_confirmed' ? 'Paid directly, tenant confirmed' : p.confirmation === 'disputed' ? 'Disputed by tenant' : 'Recorded, awaiting tenant confirmation';
    return { ...p, property: t?.properties?.title, unit: t?.unit_label, tenant: t?.tenant ? nm(t.tenant) : t?.invite_name, displayStatus: p.status === 'paid' ? (p.confirmation === 'disputed' ? 'disputed' : 'paid') : p.due_date < t0 ? 'overdue' : 'pending', source };
  }) });
});
/** Tenant: payments the landlord/manager recorded that the tenant hasn't confirmed yet. */
r.get('/rent/unconfirmed', ...U, async (req, res) => {
  const { data: ts } = await db.from('tenancies').select('id, properties(title)').eq('tenant_id', req.user.id);
  const ids = (ts ?? []).map((t: any) => t.id);
  const { data } = ids.length ? await db.from('rent_payments').select('id, tenancy_id, amount_kobo, due_date, paid_at, method, reference').in('tenancy_id', ids).eq('status', 'paid').eq('confirmation', 'unconfirmed').then((x) => x, () => ({ data: [] as any[] })) : { data: [] as any[] };
  res.json({ payments: (data ?? []).map((p: any) => ({ ...p, property: ((ts ?? []).find((t: any) => t.id === p.tenancy_id) as any)?.properties?.title })) });
});
/** Tenant confirms or disputes a payment their landlord/manager recorded. */
r.post('/rent/:id/:answer', ...U, async (req, res) => {
  const answer = z.enum(['confirm', 'dispute']).parse(req.params.answer);
  const { reason } = z.object({ reason: z.string().trim().min(5).max(1000).optional() }).parse(req.body ?? {});
  const { data: rp } = await db.from('rent_payments').select('*, tenancies(tenant_id, landlord_id, property_id)').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!rp || (rp as any).tenancies?.tenant_id !== req.user.id) throw notFound('Payment not found');
  if (rp.status !== 'paid' || rp.confirmation !== 'unconfirmed') throw badRequest('Nothing to confirm on this payment');
  if (answer === 'dispute' && !reason) throw badRequest('Say what’s wrong with this record');
  await db.from('rent_payments').update({ confirmation: answer === 'confirm' ? 'tenant_confirmed' : 'disputed', dispute_reason: reason ?? null }).eq('id', rp.id);
  await audit((rp as any).tenancies.property_id, req.user.id, `rent.${answer}`, { rentPaymentId: rp.id, reason });
  void notify((rp as any).tenancies.landlord_id, 'rent_paid', answer === 'confirm' ? 'Tenant confirmed a payment' : 'Tenant disputed a payment', answer === 'confirm' ? `₦${(Number(rp.amount_kobo) / 100).toLocaleString('en-NG')} confirmed.` : reason!.slice(0, 140), { rentPaymentId: rp.id });
  res.json({ ok: true });
});
r.get('/finance', ...U, async (req, res) => {
  const q = z.object({ period: period.optional(), months: z.coerce.number().int().min(1).max(24).default(12), propertyId: uuid.optional(), ownerId: uuid.optional() }).parse(req.query);
  let ids: string[];
  if (q.propertyId) { await mustAccess(req.user.id, q.propertyId, 'rent_view'); ids = [q.propertyId]; }
  else { const w = await workspacePropertyIds(req.user.id, 'rent_view'); ids = [...w.owned, ...w.managed]; }
  if (q.ownerId && ids.length) { const { data } = await db.from('properties').select('id').in('id', ids).eq('owner_id', q.ownerId); ids = (data ?? []).map((x: any) => x.id); }
  const p = q.period ?? thisPeriod();
  const [stmt, kpis] = await Promise.all([buildStatement(ids, p, null), portfolioKpis(ids, q.months)]);
  // Year to date by classification for NOI (operating vs capital / financing / tax kept apart).
  const yStart = `${p.slice(0, 4)}-01-01`;
  const { data: ex } = ids.length ? await db.from('property_expenses').select('classification, amount_kobo').in('property_id', ids).in('status', ['recorded', 'approved']).gte('incurred_on', yStart) : { data: [] as any[] };
  const by = (c: string) => (ex ?? []).filter((e: any) => e.classification === c).reduce((s: number, e: any) => s + Number(e.amount_kobo), 0);
  res.json({ period: p, properties: ids.length, month: stmt.totals, lines: stmt.lines.slice(0, 200), kpis,
    yearToDate: noi({ income: kpis?.rentCollectedKobo ?? 0, operating: by('operating'), capital: by('capital'), financing: by('financing'), tax: by('tax') }) });
});
r.post('/statements/generate', ...U, async (req, res) => {
  const b = z.object({ period: period.default(thisPeriod()), ownerId: uuid.optional() }).parse(req.body ?? {});
  let ids: string[]; let ag: any = null; let ownerId = req.user.id; let managerId: string | null = null;
  if (b.ownerId && b.ownerId !== req.user.id) {
    const w = await workspacePropertyIds(req.user.id, 'rent_view');
    const { data } = w.managed.length ? await db.from('properties').select('id').in('id', w.managed).eq('owner_id', b.ownerId) : { data: [] as any[] };
    ids = (data ?? []).map((x: any) => x.id);
    if (!ids.length) throw forbidden('You don’t manage any property for this owner', 'NO_ACCESS');
    ag = (await db.from('management_agreements').select('*').eq('owner_id', b.ownerId).eq('manager_id', req.user.id).eq('status', 'active').maybeSingle()).data;
    ownerId = b.ownerId; managerId = req.user.id;
  } else ids = (await workspacePropertyIds(req.user.id)).owned;
  const s = await buildStatement(ids, b.period, ag);
  const row = { owner_id: ownerId, manager_id: managerId, period: b.period, property_ids: ids, totals: s.totals, lines: s.lines, status: 'draft', generated_by: req.user.id };
  const { data: existing } = await db.from('owner_statements').select('id, status').eq('owner_id', ownerId).eq('period', b.period).filter('manager_id', managerId ? 'eq' : 'is', managerId ?? null).maybeSingle();
  if (existing && existing.status !== 'draft') throw conflict('This statement was already sent. Corrections go into next month’s statement.', 'SENT');
  const st = existing ? unwrap(await db.from('owner_statements').update(row).eq('id', existing.id).select().single()) : unwrap(await db.from('owner_statements').insert(row).select().single());
  res.status(existing ? 200 : 201).json({ statement: st });
});
r.get('/statements', ...U, async (req, res) => {
  const { data } = await db.from('owner_statements').select('*, owner:profiles!owner_statements_owner_id_fkey(first_name, last_name), manager:profiles!owner_statements_manager_id_fkey(first_name, last_name)')
    .or(`owner_id.eq.${req.user.id},manager_id.eq.${req.user.id}`).order('period', { ascending: false }).limit(200).then((x) => x, () => ({ data: [] as any[] }));
  res.json({ statements: (data ?? []).filter((s: any) => s.manager_id === req.user.id || s.status !== 'draft' || !s.manager_id) });
});
r.post('/statements/:id/:action', ...U, async (req, res) => {
  const action = z.enum(['send', 'acknowledge', 'dispute']).parse(req.params.action);
  const { note } = z.object({ note: z.string().max(1000).optional() }).parse(req.body ?? {});
  const { data: s } = await db.from('owner_statements').select('*').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!s) throw notFound('Statement not found');
  const now = new Date().toISOString();
  if (action === 'send') {
    if (s.manager_id !== req.user.id || s.status !== 'draft') throw badRequest('Only a draft you prepared can be sent');
    await db.from('owner_statements').update({ status: 'sent', sent_at: now, note: note ?? null }).eq('id', s.id);
    if (s.owner_id) void notify(s.owner_id, 'authorization', `Statement for ${s.period}`, `Net payable ₦${(Number(s.totals?.netPayableKobo ?? 0) / 100).toLocaleString('en-NG')}. Review and acknowledge it.`, { statementId: s.id });
  } else {
    if (s.owner_id !== req.user.id || s.status !== 'sent') throw badRequest('Nothing to answer');
    if (action === 'dispute' && !note) throw badRequest('Say what’s wrong');
    await db.from('owner_statements').update({ status: action === 'acknowledge' ? 'acknowledged' : 'disputed', acknowledged_at: action === 'acknowledge' ? now : null, dispute_note: note ?? null }).eq('id', s.id);
    if (s.manager_id) void notify(s.manager_id, 'authorization', action === 'acknowledge' ? `Owner acknowledged ${s.period}` : `Owner disputed ${s.period}`, note ?? '', { statementId: s.id });
  }
  res.json({ ok: true });
});
r.get('/statements/:id/csv', ...U, async (req, res) => {
  const { data: s } = await db.from('owner_statements').select('*').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!s || (s.owner_id !== req.user.id && s.manager_id !== req.user.id)) throw notFound('Statement not found');
  const t = s.totals ?? {}; const n = (k: number) => (Number(k ?? 0) / 100).toFixed(2);
  const rows = [['RentCreeb owner statement', s.period], [], ['Rent expected', n(t.rentDueKobo)], ['Rent collected', n(t.rentCollectedKobo)], ['Outstanding', n(t.outstandingKobo)], ['Other income', n(t.otherIncomeKobo)],
    ['Operating expenses', n(t.operatingExpensesKobo)], ['Capital/financing/tax', n(t.otherExpensesKobo)], ['Management fee', n(t.managementFeeKobo)], ['Agent commission', n(t.agentCommissionKobo)], ['Net payable to owner', n(t.netPayableKobo)], [],
    ['Kind', 'Category', 'Amount (NGN)', 'Note'], ...(s.lines ?? []).map((l: any) => [l.kind, l.category ?? '', n(l.amountKobo), (l.note ?? '').replace(/[\r\n,]/g, ' ')])];
  res.setHeader('content-type', 'text/csv; charset=utf-8'); res.setHeader('content-disposition', `attachment; filename="statement-${s.period}.csv"`);
  res.send(rows.map((r) => r.join(',')).join('\n'));
});
r.get('/kpis', ...U, async (req, res) => {
  const q = z.object({ months: z.coerce.number().int().min(1).max(24).default(12), propertyId: uuid.optional() }).parse(req.query);
  if (q.propertyId) { await mustAccess(req.user.id, q.propertyId, 'rent_view'); return res.json(await portfolioKpis([q.propertyId], q.months)); }
  const w = await workspacePropertyIds(req.user.id, 'rent_view');
  res.json(await portfolioKpis([...w.owned, ...w.managed], q.months) ?? {});
});

// ───────── Tenants across the workspace ─────────
r.get('/tenants', ...U, async (req, res) => {
  const w = await workspacePropertyIds(req.user.id, 'tenants');
  const ids = [...w.owned, ...w.managed];
  if (!ids.length) return res.json({ tenancies: [] });
  const { data } = await db.from('tenancies').select(TENANCY_SELECT).in('property_id', ids).order('created_at', { ascending: false }).limit(1000);
  res.json({ tenancies: (data ?? []).map((t: any) => ({ id: t.id, propertyId: t.property_id, managed: !w.owned.includes(t.property_id), view: tenancyView(t) })) });
});

// ───────── Tasks ─────────
async function workspaceOf(userId: string, requested?: string) {
  if (!requested || requested === userId) return userId;
  const { data } = await db.from('team_members').select('id, teams!inner(owner_id)').eq('user_id', userId).eq('status', 'active').eq('teams.owner_id', requested).maybeSingle().then((x) => x, () => ({ data: null }));
  if (!data) throw forbidden('You’re not on this team');
  return requested;
}
r.get('/tasks', ...U, async (req, res) => {
  const q = z.object({ workspace: uuid.optional(), status: z.string().max(20).optional(), mine: z.enum(['true', 'false']).optional(), propertyId: uuid.optional() }).parse(req.query);
  const ws = await workspaceOf(req.user.id, q.workspace);
  let s = db.from('ops_tasks').select('*, properties(title), assignee:profiles!ops_tasks_assignee_id_fkey(first_name, last_name)').eq('workspace_id', ws).order('due_on', { ascending: true, nullsFirst: false }).limit(500);
  if (q.status === 'open') s = s.not('status', 'in', '(done,cancelled)'); else if (q.status) s = s.eq('status', q.status);
  if (q.mine === 'true') s = s.eq('assignee_id', req.user.id);
  if (q.propertyId) s = s.eq('property_id', q.propertyId);
  const tasks = await soft(s, [] as any[]);
  const t0 = today();
  res.json({ tasks: tasks.map((t: any) => ({ ...t, overdue: !['done', 'cancelled'].includes(t.status) && t.due_on && t.due_on < t0 })), counts: {
    open: tasks.filter((t: any) => !['done', 'cancelled'].includes(t.status)).length, overdue: tasks.filter((t: any) => !['done', 'cancelled'].includes(t.status) && t.due_on && t.due_on < t0).length,
    awaitingApproval: tasks.filter((t: any) => t.status === 'awaiting_approval').length } });
});
const TASK = z.object({ title: z.string().trim().min(2).max(200), category: z.enum(['rent_followup', 'onboarding', 'renewal', 'inspection', 'maintenance', 'vendor_payment', 'owner_report', 'vacancy', 'document', 'utility', 'estate', 'sales', 'construction', 'handover', 'other']).default('other'),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'), propertyId: uuid.optional(), unitId: uuid.optional(), projectId: uuid.optional(), assigneeId: uuid.optional(),
  dueOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), recurring: z.enum(['none', 'weekly', 'monthly', 'quarterly', 'yearly']).default('none'), notes: z.string().max(2000).optional(), workspace: uuid.optional() });
r.post('/tasks', ...U, async (req, res) => {
  const b = TASK.parse(req.body);
  const ws = await workspaceOf(req.user.id, b.workspace);
  if (b.propertyId) await mustAccess(req.user.id, b.propertyId);
  const t = unwrap(await db.from('ops_tasks').insert({ workspace_id: ws, title: b.title, category: b.category, priority: b.priority, property_id: b.propertyId ?? null, unit_id: b.unitId ?? null, project_id: b.projectId ?? null,
    assignee_id: b.assigneeId ?? null, due_on: b.dueOn ?? null, recurring: b.recurring, notes: b.notes ?? null, created_by: req.user.id }).select().single());
  if (b.assigneeId && b.assigneeId !== req.user.id) void notify(b.assigneeId, 'task', 'New task for you', b.title, { taskId: t.id });
  res.status(201).json({ task: t });
});
r.patch('/tasks/:id', ...U, async (req, res) => {
  const b = TASK.partial().extend({ status: z.enum(['todo', 'in_progress', 'awaiting_approval', 'blocked', 'done', 'cancelled']).optional() }).parse(req.body);
  const { data: t } = await db.from('ops_tasks').select('*').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!t) throw notFound('Task not found');
  await workspaceOf(req.user.id, t.workspace_id);
  const now = new Date().toISOString();
  await db.from('ops_tasks').update(Object.fromEntries(Object.entries({ title: b.title, priority: b.priority, status: b.status, assignee_id: b.assigneeId, due_on: b.dueOn, notes: b.notes, updated_at: now,
    completed_at: b.status === 'done' ? now : undefined }).filter(([, v]) => v !== undefined))).eq('id', t.id);
  // Recurring task done → the next one is created.
  if (b.status === 'done' && t.recurring !== 'none') {
    const d = new Date(t.due_on ?? today()); const step: Record<string, () => void> = { weekly: () => d.setDate(d.getDate() + 7), monthly: () => d.setMonth(d.getMonth() + 1), quarterly: () => d.setMonth(d.getMonth() + 3), yearly: () => d.setFullYear(d.getFullYear() + 1) };
    step[t.recurring]?.();
    await db.from('ops_tasks').insert({ ...t, id: undefined, status: 'todo', completed_at: null, due_on: d.toISOString().slice(0, 10), created_at: now, updated_at: now, source: 'recurring', source_ref: null });
  }
  if (b.assigneeId && b.assigneeId !== t.assignee_id && b.assigneeId !== req.user.id) void notify(b.assigneeId, 'task', 'Task assigned to you', t.title, { taskId: t.id });
  res.json({ ok: true });
});

// ───────── Inspections, assets, vendors ─────────
r.get('/properties/:id/inspections', ...U, async (req, res) => {
  const a = await mustAccess(req.user.id, String(req.params.id), 'inspections');
  res.json({ inspections: await soft(db.from('property_inspections').select('*').eq('property_id', a.property.id).order('scheduled_on', { ascending: false }).limit(200), [] as any[]) });
});
r.post('/properties/:id/inspections', ...U, async (req, res) => {
  const b = z.object({ kind: z.enum(['initial', 'routine', 'maintenance', 'safety', 'pre_renewal', 'turnover', 'common_area']), scheduledOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), unitId: uuid.optional(),
    inspectorId: uuid.optional(), repeatEvery: z.enum(['none', 'monthly', 'quarterly', 'six_months', 'yearly']).default('none') }).parse(req.body);
  const a = await mustAccess(req.user.id, String(req.params.id), 'inspections');
  const x = unwrap(await db.from('property_inspections').insert({ property_id: a.property.id, unit_id: b.unitId ?? null, kind: b.kind, scheduled_on: b.scheduledOn, inspector_id: b.inspectorId ?? req.user.id, repeat_every: b.repeatEvery, created_by: req.user.id }).select().single());
  res.status(201).json({ inspection: x });
});
r.patch('/inspections/:id', ...U, async (req, res) => {
  const b = z.object({ status: z.enum(['completed', 'cancelled', 'missed']).optional(), items: z.array(z.object({ area: z.string().max(80), condition: z.enum(['good', 'fair', 'poor', 'damaged']), note: z.string().max(500).optional(), photos: z.array(z.string().max(500)).max(10).optional() })).max(80).optional(),
    findings: z.string().max(4000).optional(), recommended: z.string().max(2000).optional(), estimatedCostKobo: z.number().int().min(0).optional(), followUpOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.body);
  const { data: x } = await db.from('property_inspections').select('*').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!x) throw notFound('Inspection not found');
  const a = await mustAccess(req.user.id, x.property_id, 'inspections');
  await db.from('property_inspections').update(Object.fromEntries(Object.entries({ status: b.status, items: b.items, findings: b.findings, recommended: b.recommended, estimated_cost_kobo: b.estimatedCostKobo, follow_up_on: b.followUpOn,
    completed_at: b.status === 'completed' ? new Date().toISOString() : undefined }).filter(([, v]) => v !== undefined))).eq('id', x.id);
  if (b.status === 'completed') {
    const bad = (b.items ?? []).filter((i) => ['poor', 'damaged'].includes(i.condition));
    if (bad.length || b.recommended) await db.from('ops_tasks').insert({ workspace_id: req.user.id, property_id: x.property_id, unit_id: x.unit_id, title: `Follow up inspection: ${bad.map((i) => i.area).join(', ') || 'recommended work'}`.slice(0, 200), category: 'maintenance', priority: bad.some((i) => i.condition === 'damaged') ? 'high' : 'normal', due_on: b.followUpOn ?? null, source: 'inspection', created_by: req.user.id });
    const step: Record<string, number> = { monthly: 1, quarterly: 3, six_months: 6, yearly: 12 };
    if (step[x.repeat_every]) { const d = new Date(x.scheduled_on); d.setMonth(d.getMonth() + step[x.repeat_every]); await db.from('property_inspections').insert({ property_id: x.property_id, unit_id: x.unit_id, kind: x.kind, scheduled_on: d.toISOString().slice(0, 10), inspector_id: x.inspector_id, repeat_every: x.repeat_every, created_by: req.user.id }); }
    if (!a.isOwner && (bad.length || b.recommended)) void notify(a.property.owner_id, 'maintenance_update', 'Inspection report', `${a.property.title}: ${bad.length} issue(s) found.`, { inspectionId: x.id, propertyId: x.property_id });
  }
  res.json({ ok: true });
});
r.get('/properties/:id/assets', ...U, async (req, res) => {
  const a = await mustAccess(req.user.id, String(req.params.id));
  const t0 = today();
  const rows = await soft(db.from('property_assets').select('*').eq('property_id', a.property.id).order('name'), [] as any[]);
  res.json({ assets: rows.map((x: any) => { const next = x.service_every_days && x.last_serviced_on ? new Date(Date.parse(x.last_serviced_on) + x.service_every_days * 864e5).toISOString().slice(0, 10) : null; return { ...x, nextServiceOn: next, serviceDue: !!next && next <= t0, warrantyActive: !!x.warranty_until && x.warranty_until >= t0 }; }) });
});
r.post('/properties/:id/assets', ...U, async (req, res) => {
  const b = z.object({ name: z.string().trim().min(2).max(120), kind: z.enum(['generator', 'borehole', 'water_treatment', 'elevator', 'pump', 'ac', 'fire_safety', 'security', 'solar', 'gate', 'appliance', 'other']).default('other'),
    serial: z.string().max(80).optional(), installedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), warrantyUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    serviceEveryDays: z.number().int().min(7).max(730).optional(), lastServicedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), vendor: z.string().max(120).optional(), notes: z.string().max(1000).optional() }).parse(req.body);
  const a = await mustAccess(req.user.id, String(req.params.id), 'maintenance');
  res.status(201).json({ asset: unwrap(await db.from('property_assets').insert({ property_id: a.property.id, name: b.name, kind: b.kind, serial: b.serial ?? null, installed_on: b.installedOn ?? null, warranty_until: b.warrantyUntil ?? null,
    service_every_days: b.serviceEveryDays ?? null, last_serviced_on: b.lastServicedOn ?? null, vendor: b.vendor ?? null, notes: b.notes ?? null }).select().single()) });
});
r.post('/assets/:id/serviced', ...U, async (req, res) => {
  const { data: x } = await db.from('property_assets').select('id, property_id').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!x) throw notFound('Asset not found');
  await mustAccess(req.user.id, x.property_id, 'maintenance');
  await db.from('property_assets').update({ last_serviced_on: today() }).eq('id', x.id);
  res.json({ ok: true });
});
r.get('/vendors', ...U, async (req, res) => res.json({ vendors: await soft(db.from('vendors').select('*, artisan:profiles!vendors_artisan_id_fkey(first_name, last_name, rating_avg, rating_count)').eq('workspace_id', req.user.id).order('name'), [] as any[]) }));
r.post('/vendors', ...U, async (req, res) => {
  const b = z.object({ name: z.string().trim().min(2).max(160), category: z.string().max(60).default('general'), phone: z.string().max(30).optional(), email: z.string().email().optional(), artisanId: uuid.optional(),
    areas: z.array(z.string().max(60)).max(20).default([]), notes: z.string().max(1000).optional() }).parse(req.body);
  res.status(201).json({ vendor: unwrap(await db.from('vendors').insert({ workspace_id: req.user.id, name: b.name, category: b.category, phone: b.phone ?? null, email: b.email ?? null, artisan_id: b.artisanId ?? null, areas: b.areas, notes: b.notes ?? null }).select().single()) });
});
r.patch('/vendors/:id', ...U, async (req, res) => {
  const b = z.object({ status: z.enum(['active', 'suspended']).optional(), notes: z.string().max(1000).optional() }).parse(req.body);
  await db.from('vendors').update(b).eq('id', uuid.parse(req.params.id)).eq('workspace_id', req.user.id);
  res.json({ ok: true });
});
r.get('/properties/:id/audit', ...U, async (req, res) => {
  const a = await mustAccess(req.user.id, String(req.params.id));
  if (!a.isOwner && !a.perms.has('finance')) throw forbidden('The activity log is for the owner');
  res.json({ log: await soft(db.from('property_audit_logs').select('*, actor:profiles!property_audit_logs_actor_id_fkey(first_name, last_name, role)').eq('property_id', a.property.id).order('created_at', { ascending: false }).limit(300), [] as any[]) });
});

// ───────── Team roles for organisations ─────────
r.patch('/team/members/:id', ...U, async (req, res) => {
  const b = z.object({ orgRole: z.string().max(40).nullable().optional(), propertyIds: z.array(uuid).max(1000).nullable().optional(), projectIds: z.array(uuid).max(200).nullable().optional(), approvalLimitKobo: z.number().int().min(0).nullable().optional() }).parse(req.body);
  const { data: m } = await db.from('team_members').select('id, teams!inner(owner_id)').eq('id', uuid.parse(req.params.id)).maybeSingle();
  if (!m || (m as any).teams.owner_id !== req.user.id) throw notFound('Member not found');
  await db.from('team_members').update(Object.fromEntries(Object.entries({ org_role: b.orgRole, property_ids: b.propertyIds, project_ids: b.projectIds, approval_limit_kobo: b.approvalLimitKobo }).filter(([, v]) => v !== undefined))).eq('id', m.id);
  res.json({ ok: true });
});

// ───────── Dashboard (landlord or manager) ─────────
r.get('/dashboard', ...U, async (req, res) => {
  const w = await workspacePropertyIds(req.user.id);
  const ids = [...w.owned, ...w.managed];
  const t0 = today(); const in90 = new Date(Date.now() + 90 * 864e5).toISOString().slice(0, 10); const month = thisPeriod();
  const [{ data: props }, { data: units }, { data: ts }, { data: maint }, tasks, { data: pendingAuth }, { data: ags }] = await Promise.all([
    ids.length ? db.from('properties').select('id, status, authority_status, owner_id').in('id', ids) : Promise.resolve({ data: [] as any[] }),
    ids.length ? db.from('units').select('id, status').in('property_id', ids) : Promise.resolve({ data: [] as any[] }),
    ids.length ? db.from('tenancies').select('id, status, lease_end').in('property_id', ids).eq('status', 'active') : Promise.resolve({ data: [] as any[] }),
    ids.length ? db.from('maintenance_requests').select('id, status').in('property_id', ids).not('status', 'in', '(completed,rejected,cancelled)') : Promise.resolve({ data: [] as any[] }),
    soft(db.from('ops_tasks').select('id, status, due_on').eq('workspace_id', req.user.id).not('status', 'in', '(done,cancelled)'), [] as any[]),
    db.from('property_authorizations').select('id').eq('owner_id', req.user.id).eq('status', 'pending').then((x) => x, () => ({ data: [] as any[] })),
    db.from('management_agreements').select('owner_id, fee_type, fee_value, status').eq('manager_id', req.user.id).eq('status', 'active').then((x) => x, () => ({ data: [] as any[] })),
  ]);
  const tids = (ts ?? []).map((t: any) => t.id);
  const { from } = { from: `${month}-01` };
  const [{ data: due }, { data: paid }, { data: pendingExp }, { data: fees }] = await Promise.all([
    tids.length ? db.from('rent_payments').select('amount_kobo, due_date, status').in('tenancy_id', tids).neq('status', 'paid').lte('due_date', new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10)) : Promise.resolve({ data: [] as any[] }),
    tids.length ? db.from('rent_payments').select('amount_kobo').in('tenancy_id', tids).eq('status', 'paid').gte('paid_at', from) : Promise.resolve({ data: [] as any[] }),
    w.owned.length ? db.from('property_expenses').select('id').in('property_id', w.owned).eq('status', 'pending_approval').then((x) => x, () => ({ data: [] as any[] })) : Promise.resolve({ data: [] as any[] }),
    db.from('wallet_transactions').select('amount_kobo').eq('user_id', req.user.id).eq('kind', 'management_fee').gte('created_at', from).then((x: any) => x, () => ({ data: [] as any[] })),
  ]);
  const sum = (rows: any[] | null) => (rows ?? []).reduce((s, r) => s + Number(r.amount_kobo), 0);
  res.json({
    properties: ids.length, owned: w.owned.length, managed: w.managed.length, pendingVerification: (props ?? []).filter((p: any) => p.status === 'pending' || p.authority_status === 'submitted').length,
    units: (units ?? []).length, occupied: (units ?? []).filter((u: any) => u.status === 'occupied').length, vacant: (units ?? []).filter((u: any) => u.status === 'vacant').length,
    underMaintenance: (units ?? []).filter((u: any) => u.status === 'under_maintenance').length, tenants: (ts ?? []).length,
    rentDueSoonKobo: sum((due ?? []).filter((x: any) => x.due_date >= t0)), overdueKobo: sum((due ?? []).filter((x: any) => x.due_date < t0)), collectedThisMonthKobo: sum(paid),
    leaseExpiring90: (ts ?? []).filter((t: any) => t.lease_end && t.lease_end >= t0 && t.lease_end <= in90).length, openMaintenance: (maint ?? []).length,
    tasksOpen: tasks.length, tasksOverdue: tasks.filter((t: any) => t.due_on && t.due_on < t0).length,
    pendingApprovals: (pendingAuth ?? []).length + (pendingExp ?? []).length, owners: new Set((ags ?? []).map((a: any) => a.owner_id)).size, managementFeesThisMonthKobo: sum(fees),
    note: 'Collected shows money received. Rent due and overdue are not income until paid.',
  });
});

export default r;
