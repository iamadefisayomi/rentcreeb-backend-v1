import { Router } from 'express';
import { authenticate, requireRole } from '../middleware/auth';
import { mountPlatform } from './admin/platform';
import { mountPeople } from './admin/people';
import { mountContent } from './admin/content';
import { mountMoney } from './admin/money';
import { mountPaymentActions } from './admin/paymentActions';
import { mountKpis } from './admin/kpis';
import { mountArtisanMarket } from './admin/artisanMarket';
import { mountAgentOS } from './admin/agentOS';
import { mountTenantOS } from './admin/tenantOS';
import { mountPropertyOS } from './admin/propertyOS';
import { mountCoTenancy } from './admin/coTenancy';
import { mountOversight } from './admin/oversight';
import { mountBusinessTools } from './admin/businessTools';
import { mountWebAnalytics } from './admin/webAnalytics';
import { mountMailing } from './admin/mailing';
import { mountAssistant } from './admin/assistant';
import { mountWaitlist } from './admin/waitlist';
import { mountScam } from './admin/scam';
import { mountMedia } from './admin/media';
import { mountControls } from './admin/controls';
import { mountCareers } from './admin/careers';
import { mountCareerApplications } from './admin/careerApplications';
import { mountMonitoring } from './admin/monitoring';
import { mountSeo } from './admin/seo';
import { mountFees } from './admin/fees';
import { mountIntegrations } from './admin/integrations';
import { mountMessages } from './admin/messages';
import { mountMessageTools } from './admin/messageTools';
import { mountFlows } from './admin/flows';
import { ADMIN_ROLES, limitManagers } from './admin/access';
import { requireAdminConsole, requireAdminTwoFactor } from '../middleware/adminProxy';

/**
 * Admin API, used by the web dashboard served at /admin (backend/admin).
 * Every route needs a signed-in profile with role 'admin' or 'admin_manager' (a manager reaches only the routes
 * allow-listed in admin/access.ts). Every change is written to admin_actions.
 *
 *   platform: overview, search, system health, runtime settings, announcements, audit log
 *   people:   users, ID verification review, artisan applications, internal notes
 *   content:  listings, reviews, reports, conversations (audited), support tickets, app feedback
 *   mailing:  contacts, lists, templates, campaigns, automations (see services/mailing.ts)
 *   waitlist: website waitlist sign-ups (mailing contacts tagged "waitlist")
 *   scam:     scam alerts raised in chats (services/scamGuard.ts)
 *   controls: Control centre — switch app/website features on, paused or off; app update rules; website settings
 *   media:    uploaded images and files with public links (Files & images)
 *   money:    finance, payments, bookings, escrow, withdrawals, subscriptions & plans, tenancies, RentKeepa, jobs
 */
const r = Router();
r.use(requireAdminConsole, authenticate, requireRole(...ADMIN_ROLES), requireAdminTwoFactor, limitManagers);
r.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

mountPlatform(r);
mountPeople(r);
mountContent(r);
mountMoney(r);
mountPaymentActions(r);
mountFees(r); // Fees & commissions: RentCreeb's rates for every income source
mountKpis(r); // KPI dashboard (master plan §23)
mountArtisanMarket(r); // artisan marketplace (migration 051)
mountAgentOS(r); // Agent OS (migration 052)
mountTenantOS(r); // Tenant OS (migration 053)
mountPropertyOS(r); // Property OS + Developer OS (migration 054)
mountCoTenancy(r); // Co-Tenancy (migration 058)
mountOversight(r); // All issues inbox + maintenance tickets
mountBusinessTools(r); // campaigns, imports, assistant, accounting usage (migration 055)
mountWebAnalytics(r); // website analytics (migration 056)
mountSeo(r); // SEO settings, redirects, guides, health, search performance (migration 067)
mountMailing(r);
mountAssistant(r);
mountWaitlist(r);
mountScam(r);
mountMedia(r);
mountControls(r); // Control centre: feature switches, app updates, website settings (full admins)
mountCareers(r); // Careers: open roles on rentcreeb.com/careers (full admins)
mountIntegrations(r); // Zoho Meeting for interviews (migration 070)
mountMessageTools(r); // bulk, delete/restore, customise as a flow, history/undo, export/import (075)
mountMessages(r); // Automatic messages: every alert / email / staff alert under admin control (migration 073)
mountFlows(r); // Custom messages and flows (migration 074)
mountCareerApplications(r); // Hiring: applications → interviews → offer → onboarding (migration 061, full admins)
mountMonitoring(r); // Monitoring: request metrics, business events, jobs, alerts (full admins)

export default r;
