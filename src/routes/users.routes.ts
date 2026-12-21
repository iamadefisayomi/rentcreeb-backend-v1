import { Router } from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { closeAccount } from '../services/accounts';
import { emailDataExport, exportUserData } from '../services/dataRights';
import { responseTime } from '../services/responseTime';
import { db, dbError, unwrap } from '../lib/supabase';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { authenticate } from '../middleware/auth';
import { phoneSchema } from '../lib/common';
import { assertNotRecentlyClosed } from '../services/closedIdentities';
import { NOTIFICATION_DEFAULTS, resolvePrefs, type NotificationPrefKey } from '../services/notify';
import { heldRoles } from '../services/teams';

const r = Router();
const PUBLIC_COLS = 'id, role, roles, first_name, last_name, avatar_url, bio, rating_avg, rating_count, nin_verified, created_at, agency_name, license_number, location, professional';
const LISTERS = ['agent', 'estate_manager', 'landlord'] as const;
/** Only the public parts of website "professional details" (never an address or anything else stored there). */
const publicProfile = (p: any) => {
  if (!p) return p;
  const pro = p.professional ?? {};
  return { ...p, professional: { experience: pro.experience ?? null, specializations: Array.isArray(pro.specializations) ? pro.specializations : pro.specialization ? [pro.specialization] : [] } };
};

r.get('/me', authenticate, async (req, res) => {
  const wallet = (await db.from('wallets').select('available_kobo').eq('user_id', req.user.id).maybeSingle()).data;
  res.json({ profile: { ...req.user, roles: heldRoles(req.user as any) }, wallet });
});

/** Settings & profile management. Role can only be (re)chosen during onboarding (e.g. after Google/Apple sign-in). */
const webUrl = z.string().trim().max(500).url().refine((u) => /^https?:\/\//i.test(u), 'Use a web address starting with https://');
r.patch('/me', authenticate, async (req, res) => {
  const optText = (max: number) => z.string().trim().max(max).nullable().optional();
  const b = z.object({
    firstName: z.string().min(2).optional(), lastName: z.string().min(2).optional(),
    // Web addresses only (no javascript: / data: links that could run in someone's browser).
    avatarUrl: webUrl.nullable().optional(), bio: z.string().max(300).optional(),
    role: z.enum(['tenant', 'landlord', 'estate_manager', 'artisan', 'agent', 'developer', 'investor']).optional(),
    onboardingCompleted: z.boolean().optional(),
    username: z.string().trim().toLowerCase().regex(/^[a-z0-9._-]{3,30}$/, '3–30 characters: letters, numbers, dots, dashes or underscores').nullable().optional(),
    /** Website: WhatsApp number, social links, professional details, and a phone number that is not verified yet. */
    whatsapp: optText(20), phone: optText(20),
    socials: z.record(z.union([webUrl, z.literal('')])).optional(), professional: z.record(z.unknown()).optional(),
    gender: z.enum(['male', 'female', 'other', 'prefer_not_to_say']).nullable().optional(),
    dateOfBirth: z.string().date().nullable().optional(),
    agencyName: optText(120), licenseNumber: optText(60), location: optText(80),
    /** Investors: what they're looking for (used to rank projects). */
    investmentPrefs: z.object({ cities: z.array(z.string().trim().max(60)).max(10).default([]), budgetMinKobo: z.number().int().nonnegative().nullable().optional(),
      budgetMaxKobo: z.number().int().positive().nullable().optional(), goal: z.enum(['capital_growth', 'rental_income', 'own_home', 'land_banking']).nullable().optional() }).nullable().optional(),
  }).parse(req.body);
  if (b.role && req.user.onboarding_completed && b.role !== req.user.role) throw forbidden('Role cannot be changed after onboarding');
  if (b.dateOfBirth && b.dateOfBirth > new Date().toISOString().slice(0, 10)) throw badRequest('Date of birth cannot be in the future');
  if (b.username) {
    const { data: taken } = await db.from('profiles').select('id').ilike('username', b.username).neq('id', req.user.id).maybeSingle();
    if (taken) throw conflict('That username is taken', 'USERNAME_TAKEN');
  }
  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (b.firstName) patch.first_name = b.firstName;
  if (b.lastName) patch.last_name = b.lastName;
  if (b.avatarUrl !== undefined) patch.avatar_url = b.avatarUrl;
  if (b.bio !== undefined) patch.bio = b.bio;
  if (b.role) patch.role = b.role;
  if (b.onboardingCompleted) patch.onboarding_completed = true;
  if (b.username !== undefined) patch.username = b.username || null;
  if (b.gender !== undefined) patch.gender = b.gender;
  if (b.dateOfBirth !== undefined) patch.date_of_birth = b.dateOfBirth;
  if (b.agencyName !== undefined) patch.agency_name = b.agencyName || null;
  if (b.licenseNumber !== undefined) patch.license_number = b.licenseNumber || null;
  if (b.investmentPrefs !== undefined) patch.investment_prefs = b.investmentPrefs;
  if (b.location !== undefined) patch.location = b.location || null;
  if (b.whatsapp !== undefined) patch.whatsapp = b.whatsapp || null;
  if (b.socials) patch.socials = b.socials;
  if (b.professional) patch.professional = b.professional;
  // A verified phone is the sign-in number and only changes through the OTP flow.
  if (b.phone !== undefined && b.phone !== req.user.phone) {
    if (req.user.phone_verified) throw badRequest('Your phone number is verified. Change it in the RentCreeb app.', 'PHONE_LOCKED');
    const phone = b.phone ? phoneSchema.safeParse(b.phone) : null;
    if (phone && !phone.success) throw badRequest('Enter a valid Nigerian phone number', 'INVALID_PHONE');
    if (phone?.success) {
      const { data: used } = await db.from('profiles').select('id').eq('phone', phone.data).neq('id', req.user.id).maybeSingle();
      if (used) throw conflict('This phone number is already linked to another account.', 'PHONE_IN_USE');
      await assertNotRecentlyClosed({ phone: phone.data });
    }
    patch.phone = phone?.success ? phone.data : null; patch.phone_verified = false;
  }
  res.json({ profile: unwrap(await db.from('profiles').update(patch).eq('id', req.user.id).select().single()) });
});

/**
 * Settings → Delete Account. Deactivates and anonymises rather than hard-deleting, so payments, tenancies,
 * bookings and reviews that other users depend on stay intact. Sign-in is blocked by banning the auth user.
 */
r.delete('/me', authenticate, async (req, res) => {
  z.object({ confirm: z.literal('DELETE') }).parse(req.body ?? {});
  await closeAccount(req.user.id, { by: 'user', ip: req.ip, userAgent: req.get('user-agent') });
  await db.auth.admin.signOut(req.headers.authorization!.slice(7), 'global');
  res.status(204).end();
});

/** A data export reads every table about the person: a few per hour is plenty. */
const exportLimit = rateLimit({
  windowMs: 60 * 60_000, limit: 5, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req: any) => `export:${req.user?.id ?? req.ip}`,
  message: { error: { code: 'TOO_MANY_REQUESTS', message: 'You have asked for your data several times already. Please try again in an hour.' } },
});

/**
 * Right of access and data portability (NDPA 2023 s.34, s.38): a copy of everything we hold about the signed-in
 * person, as a JSON file. GET downloads it (website); POST emails it to the account address (app).
 */
r.get('/me/export', authenticate, exportLimit, async (req, res) => {
  const data = await exportUserData(req.user.id);
  res.setHeader('Content-Disposition', `attachment; filename="rentcreeb-my-data-${new Date().toISOString().slice(0, 10)}.json"`);
  res.setHeader('Cache-Control', 'no-store');
  res.type('application/json').send(JSON.stringify(data, null, 2));
});
r.post('/me/export', authenticate, exportLimit, async (req, res) => {
  if (!req.user.email) throw badRequest('Add an email address to your account first, or download your data on rentcreeb.com.', 'NO_EMAIL');
  const sent = await emailDataExport(req.user);
  if (!sent) throw badRequest('We could not email your data just now. Please try again shortly.', 'EMAIL_FAILED');
  res.json({ sent: true });
});

/** Settings → Notification Settings. Returns the full resolved map (defaults + saved overrides). */
r.get('/me/notification-prefs', authenticate, async (req, res) => {
  // `web`: the website's own toggles (kept as they were set; the matching ones also set the real preferences).
  res.json({ prefs: resolvePrefs((req.user as any).notification_prefs), web: (req.user as any).notification_prefs?.web ?? {} });
});

r.put('/me/notification-prefs', authenticate, async (req, res) => {
  const keys = Object.keys(NOTIFICATION_DEFAULTS) as [NotificationPrefKey, ...NotificationPrefKey[]];
  const b = z.record(z.enum(keys), z.boolean()).parse(req.body?.prefs ?? {});
  const web = req.body?.web !== undefined ? z.record(z.string().max(40), z.boolean()).parse(req.body.web) : undefined;
  const merged = { ...((req.user as any).notification_prefs ?? {}), ...b, ...(web ? { web } : {}) };
  await db.from('profiles').update({ notification_prefs: merged, updated_at: new Date().toISOString() }).eq('id', req.user.id);
  res.json({ prefs: resolvePrefs(merged) });
});

r.put('/me/push-token', authenticate, async (req, res) => {
  const { token } = z.object({ token: z.string().nullable() }).parse(req.body);
  await db.from('profiles').update({ expo_push_token: token }).eq('id', req.user.id);
  res.status(204).end();
});

/**
 * Public: agent directory for the website's "Find an agent" (and the app). Agents and estate managers by default;
 * suspended, closed and unfinished accounts are never listed. Verified first, then by rating.
 * ?q= name / agency  ?location=  ?role=agent|estate_manager|landlord  ?verified=true  ?page= ?limit=
 */
r.get('/agents', async (req, res) => {
  const f = z.object({
    q: z.string().trim().max(60).optional(), location: z.string().trim().max(60).optional(),
    role: z.enum(LISTERS).optional(), verified: z.enum(['true', 'false']).optional(),
    page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(48).default(24),
  }).parse(req.query);
  const clean = (v?: string) => (v ?? '').replace(/[%_,()]/g, ' ').trim();
  let q = db.from('profiles').select(PUBLIC_COLS, { count: 'exact' })
    .in('role', f.role ? [f.role] : ['agent', 'estate_manager']).eq('onboarding_completed', true).eq('is_suspended', false).is('deleted_at', null)
    .order('nin_verified', { ascending: false }).order('rating_avg', { ascending: false, nullsFirst: false }).order('rating_count', { ascending: false })
    .range((f.page - 1) * f.limit, f.page * f.limit - 1);
  if (f.verified === 'true') q = q.eq('nin_verified', true);
  const term = clean(f.q);
  if (term) q = q.or(`first_name.ilike.%${term}%,last_name.ilike.%${term}%,agency_name.ilike.%${term}%`);
  const where = clean(f.location);
  if (where) q = q.ilike('location', `%${where}%`);
  const { data, count } = await q;
  const ids = (data ?? []).map((p: any) => p.id);
  const { data: live } = ids.length
    ? await db.from('properties').select('owner_id').in('owner_id', ids).eq('status', 'approved')
    : { data: [] as { owner_id: string }[] };
  const listings = new Map<string, number>();
  for (const p of live ?? []) listings.set(p.owner_id, (listings.get(p.owner_id) ?? 0) + 1);
  res.set('Cache-Control', 'public, max-age=60');
  res.json({ agents: (data ?? []).map((p: any) => ({ ...publicProfile(p), listingsCount: listings.get(p.id) ?? 0 })), total: count ?? 0, page: f.page, limit: f.limit });
});

r.get('/:id', async (req, res) => {
  const { data } = await db.from('profiles').select(PUBLIC_COLS).eq('id', req.params.id).maybeSingle();
  if (!data) throw notFound('User not found');
  // Chat reply speed for people tenants message about listings.
  const rt = ['agent', 'landlord', 'estate_manager'].includes((data as any).role) ? await responseTime((data as any).id).catch(() => null) : null;
  res.json({ profile: { ...publicProfile(data), responseTime: rt } });
});

export default r;
