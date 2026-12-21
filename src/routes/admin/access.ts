import type { NextFunction, Request, Response } from 'express';
import { forbidden } from '../../lib/errors';

/**
 * Two dashboard roles:
 *   admin          — everything.
 *   admin_manager  — day-to-day moderation and support only. No money movement, finance, plans, mailing,
 *                    platform settings, announcements, the audit log, AI assistant setup, private chats,
 *                    role changes, wallet changes, closing accounts or bulk exports.
 *
 * Managers get an ALLOW-list: a route added later stays admin-only until it is listed here on purpose.
 * Paths are relative to /api/v1/admin.
 */
export const ADMIN_ROLES = ['admin', 'admin_manager'] as const;

type Rule = [methods: string, path: RegExp];
const ID = '[^/]+';
const MANAGER_ALLOW: Rule[] = [
  // Hiring (12-16, the owner's request): open roles and the whole application pipeline. Deleting an application stays full-admin.
  ['GET POST PUT DELETE', /^\/careers(\/[^/]+)?$/],
  ['GET PUT POST', /^\/career-applications(\/.*)?$/],
  // platform
  ['GET', /^\/overview$/],
  ['GET', /^\/search$/],
  // people: users (no export, no wallet, no close), ID verification, artisans, notes
  ['GET', /^\/users$/],
  ['GET', /^\/users\/(?!export$)[^/]+$/], // not /users/export (bulk CSV)
  ['PATCH', new RegExp(`^/users/${ID}$`)], // role changes are refused in the handler
  ['POST', new RegExp(`^/users/${ID}/(suspend|verify|revoke-verification|reset-attempts|notify|password-reset)$`)],
  ['GET', /^\/verifications(\/[^/]+)?$/],
  ['POST', new RegExp(`^/verifications/${ID}/(approve|reject)$`)],
  ['GET', /^\/artisans(\/pending)?$/],
  ['GET', new RegExp(`^/artisan-documents/${ID}/url$`)],
  ['POST', new RegExp(`^/artisans/${ID}/(decision|revoke)$`)],
  // artisan marketplace (migration 051): credentials, disputes, flagged reviews (no money outcomes, no categories, no awards)
  ['GET', /^\/artisan-credentials$/],
  ['GET', new RegExp(`^/artisan-credentials/${ID}/url$`)],
  ['POST', new RegExp(`^/artisan-credentials/${ID}/decision$`)],
  ['GET', /^\/disputes$/],
  ['GET', /^\/reviews\/flagged$/],
  ['POST', new RegExp(`^/job-reviews/${ID}/moderate$`)],
  // Agent OS (migration 052): verification, status, duplicates, offer proofs, collaboration view (no commission money outcomes)
  ['GET', /^\/agents$/],
  ['POST', new RegExp(`^/agents/${ID}/(professional|status)$`)],
  ['GET', /^\/agent-credentials$/],
  ['GET', new RegExp(`^/agent-credentials/${ID}/url$`)],
  ['POST', new RegExp(`^/agent-credentials/${ID}/decision$`)],
  ['GET', /^\/property-duplicates$/],
  ['POST', new RegExp(`^/property-duplicates/${ID}/(dismiss|confirm)$`)],
  ['GET', /^\/offer-proofs$/],
  ['GET', new RegExp(`^/offer-proofs/${ID}/url$`)],
  ['POST', new RegExp(`^/offer-proofs/${ID}/(reviewed|rejected)$`)],
  ['GET', /^\/collaborations$/],
  // Tenant OS (migration 053): complaint cases and record challenges (evidence and deposit decisions stay full-admin)
  ['GET', /^\/cases$/],
  ['GET', new RegExp(`^/cases/${ID}$`)],
  ['POST', new RegExp(`^/cases/${ID}/update$`)],
  ['GET', /^\/record-challenges$/],
  // Property OS (migration 054): review queues (evidence, verification and money decisions stay full-admin)
  ['GET', /^\/property-authorizations$/],
  ['GET', /^\/manager-profiles$/],
  ['POST', new RegExp(`^/manager-profiles/${ID}/decide$`)],
  ['GET', /^\/dev-projects$/],
  // Business tools (migration 055): campaign and usage oversight (stopping a campaign refunds money, so full-admin)
  ['GET', /^\/user-campaigns$/],
  ['GET', /^\/business-tools\/usage$/],
  // Co-Tenancy (migration 058): listing moderation and oversight (consent documents, evidence, permission and dispute outcomes stay full-admin)
  ['GET', /^\/cotenancy\/(listings|applications|disputes|replacements)$/],
  ['GET', /^\/issues$/],
  ['GET', /^\/maintenance$/],
  ['GET', /^\/activity$/],
  ['GET', new RegExp(`^/maintenance/${ID}$`)],
  ['POST', new RegExp(`^/maintenance/${ID}/action$`)],
  ['GET', new RegExp(`^/cotenancy/listings/${ID}$`)],
  ['POST', new RegExp(`^/cotenancy/listings/${ID}/status$`)],
  // Website analytics (migration 056): read-only reports
  ['GET', /^\/web-analytics\/[a-z]+$/],
  ['GET POST', /^\/notes$/],
  // trust reviews (migration 048): business verification, listing authority, inspections
  ['GET', /^\/trust\/queue$/],
  ['POST', new RegExp(`^/trust/(business/${ID}|listings/${ID}/(authority|inspection))$`)],
  // content: listings, reviews, reports, support tickets, feedback (not private conversations)
  ['GET', /^\/properties(\/pending|\/[^/]+)?$/],
  ['GET', /^\/ai-reviews\/live$/],
  ['POST', /^\/properties\/bulk-decision$/],
  ['POST', new RegExp(`^/properties/${ID}/(decision|ai-review|takedown)$`)],
  ['PATCH', new RegExp(`^/properties/${ID}$`)],
  ['GET', /^\/reviews$/],
  ['POST', new RegExp(`^/reviews/${ID}/(hide|clear-flags)$`)],
  ['GET', /^\/reports$/],
  ['PATCH', new RegExp(`^/reports/${ID}$`)],
  ['GET', /^\/tickets(\/[^/]+)?$/],
  ['GET', /^\/live$/],
  ['POST', new RegExp(`^/tickets/${ID}/(typing|messages)$`)],
  ['PATCH', new RegExp(`^/tickets/${ID}$`)],
  ['GET', /^\/feedback$/],
  ['GET PATCH', /^\/scam-alerts(\/[^/]+)?$/],
  // support desk presence (live chat handover)
  ['GET', /^\/support\/agents$/],
  ['PUT', /^\/support\/me$/],
  ['POST', /^\/support\/heartbeat$/],
  // operations: read only
  ['GET', /^\/(bookings|tenancies|jobs)(\/[^/]+)?$/],
  ['GET', /^\/rentsave(\/(?!export$)[^/]+)?$/], // the bulk export stays full-admin only
  ['POST', new RegExp(`^/rentsave/${ID}/message$`)],
  ['GET', /^\/waitlist$/],
  ['GET', /^\/integrations\/zoho-meeting$/], // whether interviews can get a Zoho Meeting link
];

export const isAdminRole = (role: string | undefined) => role === 'admin' || role === 'admin_manager';

export function managerMay(method: string, path: string) {
  const m = method === 'HEAD' ? 'GET' : method;
  return MANAGER_ALLOW.some(([ms, re]) => ms.split(' ').includes(m) && re.test(path));
}

/** Mount after requireRole(...ADMIN_ROLES). Full admins pass; managers only reach allow-listed routes. */
export function limitManagers(req: Request, _res: Response, next: NextFunction) {
  if (req.user.role === 'admin_manager' && !managerMay(req.method, req.path)) throw forbidden('Your manager account cannot do this. Ask a full admin.', 'ADMIN_ONLY');
  next();
}

/** Full admins only, for checks inside a handler a manager may otherwise reach. */
export function assertFullAdmin(req: Request, what = 'do this') {
  if (req.user.role !== 'admin') throw forbidden(`Only a full admin can ${what}`, 'ADMIN_ONLY');
}
