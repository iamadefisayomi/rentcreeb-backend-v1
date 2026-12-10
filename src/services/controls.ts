import type { NextFunction, Request, Response } from 'express';
import { HttpError } from '../lib/errors';
import { getSettings } from './settings';

/**
 * Control centre (admin dashboard → Platform → Control centre): switch whole parts of RentCreeb on or off
 * without a deploy. Stored in app_settings under `features`, `app_release` and `website` (no migration needed).
 *
 *   on      normal
 *   paused  people can still open what they already have (reads), but nothing new can be started (writes refused)
 *   off     the whole area is closed, in the API, the app and the website
 *
 * Kill switches (sign-ups, payments, withdrawals, new listings) only have on / off.
 * The API enforces every switch (featureGate below, plus checks inside createPayment and social sign-up), so an
 * old app build that still shows a button gets a clear "switched off" message instead of doing the thing.
 */
export type FeatureState = 'on' | 'paused' | 'off';
type Gate = { path: RegExp; methods?: string[] };
export type FeatureDef = {
  key: string; label: string; group: 'Safety switches' | 'Renting' | 'Money' | 'Professionals' | 'Tools';
  about: string; killSwitch?: boolean; gates: Gate[];
  /** Website pages that disappear (redirect home) while the feature is off. */
  sitePages?: string[];
};
const W = ['POST', 'PUT', 'PATCH', 'DELETE'];

export const FEATURES: FeatureDef[] = [
  // Safety switches: one click to stop something going wrong.
  { key: 'signups', label: 'New sign-ups', group: 'Safety switches', killSwitch: true, about: 'Creating new accounts in the app and on the website, including first-time Google / Apple sign-in. Existing users can still sign in.',
    gates: [{ path: /^\/auth\/register\/?$/, methods: ['POST'] }, { path: /^\/web\/auth\/register\/?$/, methods: ['POST'] }] },
  { key: 'payments', label: 'Card & bank payments', group: 'Safety switches', killSwitch: true, about: 'Starting any new Paystack payment (rent, inspections, plans, RentKeepa top-ups, stays, jobs, bills…). Payments already started still complete.', gates: [] },
  { key: 'withdrawals', label: 'Withdrawals', group: 'Safety switches', killSwitch: true, about: 'Requesting a wallet withdrawal to a bank account. Withdrawals already in progress are not affected.',
    gates: [{ path: /^\/wallet\/withdraw\/?$/, methods: ['POST'] }] },
  { key: 'new_listings', label: 'New listings', group: 'Safety switches', killSwitch: true, about: 'Adding new properties. Existing listings stay live and can still be edited.',
    gates: [{ path: /^\/properties\/?$/, methods: ['POST'] }] },
  { key: 'chat', label: 'Chat & calls', group: 'Safety switches', about: 'Messages between users and in-app calls. Paused: conversations can be read but no new messages or calls.',
    gates: [{ path: /^\/conversations(\/|$)/, methods: W }, { path: /^\/calls(\/|$)/ }] },
  { key: 'uploads', label: 'Photo & file uploads', group: 'Safety switches', killSwitch: true, about: 'Uploading photos, documents and videos (listings, chats, ID evidence, avatars).',
    gates: [{ path: /^\/uploads(\/|$)/, methods: W }] },

  // Renting
  { key: 'inspections', label: 'Inspections & viewings', group: 'Renting', about: 'Booking and paying for property inspections.', gates: [{ path: /^\/bookings(\/|$)/ }] },
  { key: 'tenancies', label: 'Rent & tenancies', group: 'Renting', about: 'Tenancy records, rent payments, instalments, receipts and renewals.', gates: [{ path: /^\/tenancies(\/|$)/ }] },
  { key: 'shortlets', label: 'Short stays', group: 'Renting', about: 'Short-let search, bookings and hosting.', gates: [{ path: /^\/shortlets(\/|$)/ }], sitePages: ['/stays'] },
  { key: 'cotenancy', label: 'Co-Tenancy', group: 'Renting', about: 'Shared homes: co-tenant listings, applications, households and shared bills.', gates: [{ path: /^\/cotenancy(\/|$)/ }], sitePages: ['/co-tenancy'] },
  { key: 'roommates', label: 'Roommate matching', group: 'Renting', about: 'Roommate profiles and matches.', gates: [{ path: /^\/roommates(\/|$)/ }] },
  { key: 'screening', label: 'Tenant screening', group: 'Renting', about: 'Screening requests and reports.', gates: [{ path: /^\/screening(\/|$)/ }] },
  { key: 'maintenance', label: 'Repairs & maintenance', group: 'Renting', about: 'Tenants reporting repairs and landlords handling them.', gates: [{ path: /^\/maintenance(\/|$)/ }] },
  { key: 'saved_searches', label: 'Saved searches & alerts', group: 'Renting', about: 'Saving searches and new-home alerts.', gates: [{ path: /^\/saved-searches(\/|$)/ }] },
  { key: 'reviews', label: 'Writing reviews', group: 'Renting', about: 'Leaving reviews. Existing reviews stay visible.', gates: [{ path: /^\/reviews(\/|$)/, methods: W }] },

  // Money
  { key: 'rentkeepa', label: 'RentKeepa', group: 'Money', about: 'Rent savings plans and goals. Paused: savers can see their balance but cannot start plans or top up.', gates: [{ path: /^\/(rentsave|rentkeepa)(\/|$)/ }], sitePages: ['/rentkeepa'] },
  { key: 'utilities', label: 'Airtime, data & utilities', group: 'Money', about: 'Airtime, data, electricity, TV and exam PIN purchases (VTpass).', gates: [{ path: /^\/utilities(\/|$)/ }] },
  { key: 'bills', label: 'Bills', group: 'Money', about: 'Estate and property bills.', gates: [{ path: /^\/bills(\/|$)/ }] },
  { key: 'promotions', label: 'Paid promotions', group: 'Money', about: 'Boosting listings and profiles.', gates: [{ path: /^\/promotions(\/|$)/ }] },
  { key: 'referrals', label: 'Referrals & partner offers', group: 'Money', about: 'Referral credits and partner services.', gates: [{ path: /^\/(referrals|partners)(\/|$)/ }], sitePages: ['/partners'] },

  // Professionals
  { key: 'artisans', label: 'Artisan marketplace', group: 'Professionals', about: 'Hiring artisans, quotes, jobs and protected job payments.', gates: [{ path: /^\/(jobs|artisan)(\/|$)/ }], sitePages: ['/artisans'] },
  { key: 'agent_tools', label: 'Agent OS', group: 'Professionals', about: 'Agent leads, inventory, offers, deals and commissions.', gates: [{ path: /^\/agent(\/|$)/ }] },
  { key: 'property_os', label: 'Property OS', group: 'Professionals', about: 'Landlord and property-manager tools.', gates: [{ path: /^\/pm(\/|$)/ }] },
  { key: 'developments', label: 'Developments & investing', group: 'Professionals', about: 'Developer projects, reservations, instalments and investor portfolios.', gates: [{ path: /^\/(developments|developer|investor|devos)(\/|$)/ }], sitePages: ['/developments'] },
  { key: 'teams', label: 'Team seats', group: 'Professionals', about: 'Adding team members to business accounts.', gates: [{ path: /^\/teams(\/|$)/ }] },

  // Tools
  { key: 'business_tools', label: 'Business tools', group: 'Tools', about: 'Email/SMS campaigns, accounting, bulk import, quotes and invoices.', gates: [{ path: /^\/(campaigns|accounting|imports|docs)(\/|$)/ }] },
  { key: 'ai', label: 'AI assistant', group: 'Tools', about: 'The in-app assistant, work copilot and AI listing descriptions. (Automatic AI listing review has its own switch in System & settings.)',
    gates: [{ path: /^\/(assistant|copilot)(\/|$)/ }, { path: /^\/web\/ai(\/|$)/ }] },
];
const BY_KEY = new Map(FEATURES.map((f) => [f.key, f]));
export const isFeatureKey = (k: string) => BY_KEY.has(k);

export type FeatureSetting = { state: FeatureState; message?: string | null };
export type Features = Record<string, FeatureSetting>;
export type AppRelease = { minVersion: string | null; latestVersion: string | null; updateMessage: string | null; iosUrl: string | null; androidUrl: string | null };
export type Website = {
  announcement: { message: string; tone: 'info' | 'warning' | 'success'; linkUrl?: string | null; linkLabel?: string | null; until?: string | null } | null;
  waitlistPopup: boolean;
  hiddenPages: string[];
  contact: { email: string | null; phone: string | null; address: string | null };
  socials: Partial<Record<'instagram' | 'x' | 'facebook' | 'linkedin' | 'tiktok' | 'youtube', string>>;
};

/** Website pages an admin may hide by hand (the homepage and sign-in pages can't be hidden). */
export const HIDEABLE_PAGES = ['/home', '/about', '/agents', '/managers', '/artisans', '/services', '/stays', '/co-tenancy', '/rentkeepa', '/developments',
  '/map', '/compare', '/tools', '/gallery', '/partners', '/careers', '/faq', '/app-demo', '/mobile-app', '/waitlist'];

export const featureState = (features: Features, key: string): FeatureState => features[key]?.state ?? 'on';

/** Default refusal text, used when the admin didn't write one. */
export function offMessage(key: string, state: FeatureState, custom?: string | null) {
  if (custom?.trim()) return custom.trim();
  const label = BY_KEY.get(key)?.label ?? 'This feature';
  return state === 'paused'
    ? `${label} is paused for now. You can still see what you already have, but nothing new can be started. Please try again later.`
    : `${label} is switched off for now. Please try again later.`;
}

/** Throws the standard FEATURE_OFF error when `key` is not fully on (used inside handlers, e.g. createPayment). */
export async function assertFeatureOn(key: string) {
  const s = await getSettings();
  const st = featureState(s.features, key);
  if (st !== 'on') throw new HttpError(403, offMessage(key, st, s.features[key]?.message), 'FEATURE_OFF', { feature: key, state: st });
}

/** Website pages to hide: picked by hand, plus the pages of every feature that is switched off. */
export function hiddenSitePages(features: Features, site: Website) {
  const out = new Set(site.hiddenPages);
  for (const f of FEATURES) if (f.sitePages && featureState(features, f.key) === 'off') f.sitePages.forEach((p) => out.add(p));
  return [...out];
}

/**
 * Express middleware for /api/v1 (mounted before the routers; admin routes are never gated).
 * Paused features refuse writes only; switched-off features refuse everything.
 */
/** Which switched-off feature (if any) refuses this request. Pure, so it can be tested offline. */
export function gateFor(features: Features, method: string, path: string): { key: string; state: FeatureState } | null {
  if (/^\/(admin|config$|cron)/.test(path)) return null;
  const write = W.includes(method);
  for (const f of FEATURES) {
    const st = featureState(features, f.key);
    if (st === 'on') continue;
    for (const g of f.gates) {
      if (!g.path.test(path)) continue;
      if (g.methods && !g.methods.includes(method)) continue;
      // A paused feature still answers reads (kill switches are all-or-nothing).
      if (st === 'paused' && !write && !f.killSwitch) continue;
      return { key: f.key, state: st };
    }
  }
  return null;
}

export async function featureGate(req: Request, res: Response, next: NextFunction) {
  const s = await getSettings().catch(() => null);
  const hit = s ? gateFor(s.features, req.method, req.path) : null;
  if (!hit) return next();
  res.status(403).json({ error: { code: 'FEATURE_OFF', message: offMessage(hit.key, hit.state, s!.features[hit.key]?.message), details: { feature: hit.key, state: hit.state } } });
}
