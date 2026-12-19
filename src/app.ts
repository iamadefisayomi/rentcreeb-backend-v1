import { metricsMiddleware, requestId } from './lib/monitor';
import { db } from './lib/supabase';
import path from 'path';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { generalLimit, rateKey } from './middleware/webRateKey';
import { packedStatic } from './middleware/packedStatic';
import pinoHttp from 'pino-http';
import { env } from './config/env';
import { logger } from './lib/logger';
import { errorHandler, notFoundHandler } from './middleware/error';
import shortletsRoutes from './routes/shortlets.routes';
import promotionsRoutes from './routes/promotions.routes';
import trustRoutes from './routes/trust.routes';
import teamsRoutes from './routes/teams.routes';
import { partnersRouter, referralsRouter } from './routes/growth.routes';

import authRoutes from './routes/auth.routes';
import usersRoutes from './routes/users.routes';
import verificationRoutes from './routes/verification.routes';
import uploadsRoutes from './routes/uploads.routes';
import notificationsRoutes from './routes/notifications.routes';
import propertiesRoutes from './routes/properties.routes';
import bookingsRoutes from './routes/bookings.routes';
import reviewsRoutes from './routes/reviews.routes';
import reportsRoutes from './routes/reports.routes';
import chatRoutes from './routes/chat.routes';
import callsRoutes from './routes/calls.routes';
import paymentsRoutes, { webhookRouter } from './routes/payments.routes';
import ninjaWebhook from './routes/ninjaWebhook.routes';
import subscriptionsRoutes from './routes/subscriptions.routes';
import walletRoutes from './routes/wallet.routes';
import tenanciesRoutes from './routes/tenancies.routes';
import rentsaveRoutes from './routes/rentsave.routes';
import maintenanceRoutes from './routes/maintenance.routes';
import { getSettings } from './services/settings';
import { publicRates } from './services/fees';
import { FEATURES, featureGate, featureState, hiddenSitePages } from './services/controls';
import jobsRoutes from './routes/jobs.routes';
import jobMarketRoutes from './routes/jobMarket.routes';
import artisanRoutes from './routes/artisan.routes';
import artisanBizRoutes from './routes/artisanBiz.routes';
import agentOSRoutes from './routes/agentOS.routes';
import agentDealsRoutes from './routes/agentDeals.routes';
import tenantRoutes from './routes/tenant.routes';
import tenantLifeRoutes from './routes/tenantLife.routes';
import propertyOSRoutes from './routes/propertyOS.routes';
import devOSRoutes from './routes/devOS.routes';
import campaignsRoutes from './routes/campaigns.routes';
import accountingRoutes from './routes/accounting.routes';
import importsRoutes from './routes/imports.routes';
import copilotRoutes from './routes/copilot.routes';
import bizDocsRoutes from './routes/bizDocs.routes';
import agreementsRoutes from './routes/agreements.routes';
import seoRoutes from './routes/seo.routes';
import agreementDocsRoutes from './routes/agreementDocs.routes';
import dashboardRoutes from './routes/dashboard.routes';
import adminRoutes from './routes/admin.routes';
import webRoutes from './routes/web.routes';
import supportRoutes from './routes/support.routes';
import documentsRoutes from './routes/documents.routes';
import keepAliveRoutes from './routes/keep-alive.routes';
import mailRoutes from './routes/mail.routes';
import assistantRoutes from './routes/assistant.routes';
import tenancyExtrasRoutes from './routes/tenancyExtras.routes';
import savedSearchesRoutes from './routes/savedSearches.routes';
import { listingTools, sharePages } from './routes/listingTools.routes';
import { rentRules, verifyPages } from './routes/rentRules.routes';
import screeningRoutes from './routes/screening.routes';
import roommatesRoutes from './routes/roommates.routes';
import cotenancyRoutes from './routes/cotenancy.routes';
import cotenancyHomeRoutes from './routes/cotenancyHome.routes';
import billsRoutes from './routes/bills.routes';
import utilitiesRoutes from './routes/utilities.routes';
import locationsRoutes from './routes/locations.routes';
import { developmentsRouter, developerRouter, investorRouter } from './routes/developments.routes';

export function createApp() {
  const app = express();
  // Render puts more than one private (10.x) proxy in front of the app, so "trust 1 hop" gave Render's own address as
  // req.ip (measured 12-19): every app user shared one rate-limit bucket and payer IPs were useless. Trust only private
  // network hops: req.ip is then the first public address, the one Render's edge saw connect. A client-sent
  // X-Forwarded-For can't spoof it, because Render appends the real address after anything the client sent.
  app.set('trust proxy', ['loopback', 'linklocal', 'uniquelocal']);
  app.use(helmet());
  app.use(cors({ origin: env.CORS_ORIGINS === '*' ? true : env.CORS_ORIGINS.split(',') }));
  // Every request gets a correlation id (X-Request-Id, reused from the caller when sane): it is on each log line as reqId.
  app.use(pinoHttp({ logger, genReqId: (req, res) => requestId(req as any, res as any),
    autoLogging: { ignore: (req) => req.url === '/health' || !!req.url?.startsWith('/api/v1/cron/keep-alive') } }));
  app.use(metricsMiddleware); // request counts, error rates and latency for admin → Monitoring and alerts (lib/monitor.ts)
  // Keep the raw body: Paystack webhook signatures are computed over it.
  app.use(express.json({ limit: '1mb', verify: (req: any, _res, buf) => { req.rawBody = buf; } }));

  app.get('/health', (_req, res) => res.json({ ok: true })); // liveness: Render's health check (never touches the database)
  // Readiness for uptime monitors: is the database answering? 503 when it isn't, so an outside monitor can page.
  app.get('/health/ready', async (_req, res) => {
    const t = Date.now();
    const result = await Promise.race([
      Promise.resolve(db.from('app_settings').select('key', { head: true, count: 'exact' }).limit(1)).then(({ error }) => (error ? 'error' : 'ok')).catch(() => 'error'),
      new Promise<string>((r) => setTimeout(() => r('timeout'), 3000)),
    ]);
    res.set('Cache-Control', 'no-store').status(result === 'ok' ? 200 : 503).json({ ok: result === 'ok', database: result, latencyMs: Date.now() - t });
  });

  // Logo in the header of mailing emails (services/mailing.ts). Served before the admin's helmet so webmail on other
  // origins may load it (helmet's default Cross-Origin-Resource-Policy is same-origin).
  app.get('/admin/logo-email.png', (_req, res) => {
    res.set({ 'Cross-Origin-Resource-Policy': 'cross-origin', 'Cache-Control': 'public, max-age=604800' });
    res.sendFile(path.resolve(__dirname, '..', 'admin', 'logo-email.png'));
  });
  // Admin dashboard (static files in backend/admin). It calls /api/v1/admin/* on this same origin, so no CORS.
  // Own CSP: scripts/styles only from here; images from https (listing photos, avatars, evidence on the CDN).
  app.use('/admin', helmet({
    contentSecurityPolicy: { directives: {
      defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:', 'blob:', 'https:'], // blob: = preview of a photo before it is sent
      connectSrc: ["'self'"], frameAncestors: ["'none'"], formAction: ["'self'"], objectSrc: ["'none'"], baseUri: ["'self'"],
    } },
    referrerPolicy: { policy: 'no-referrer' },
  }), packedStatic(path.resolve(__dirname, '..', 'admin'), ['admin.js', 'admin.css']), // compressed (Brotli/gzip), about 5× smaller
  express.static(path.resolve(__dirname, '..', 'admin'), {
    index: 'index.html', maxAge: '5m',
    // The page and its script are re-checked on every load (cheap 304s via ETag), so a deploy reaches admins at once
    // instead of an old admin.js running for up to 5 minutes. Images and fonts keep the 5-minute cache.
    setHeaders: (res, file) => { if (/\.(html|js|css)$/.test(file)) res.setHeader('Cache-Control', 'no-cache'); },
  }));

  // Website requests are counted per visitor, not per web-server IP (see middleware/webRateKey.ts).
  const general = rateLimit({ windowMs: 60_000, limit: generalLimit, keyGenerator: rateKey, standardHeaders: true, legacyHeaders: false });
  const strict = rateLimit({ windowMs: 15 * 60_000, limit: 60, keyGenerator: rateKey, standardHeaders: true, legacyHeaders: false });

  app.use('/webhooks/ninja', ninjaWebhook); // NIN check results (ninja.ng Hosted KYC)
  app.use('/webhooks', webhookRouter);
  // Links inside emails (unsubscribe, tracking), the sign-up form and the Resend webhook. Own limits inside.
  app.use('/mail', mailRoutes);
  // Before the rate limiter, so a scheduler's pings never get throttled.
  app.use('/api/v1/cron', keepAliveRoutes);
  app.use(general);
  // Public pages: shared listing links (with QR) and rental-certificate checks.
  app.use('/p', sharePages);
  app.use('/verify', verifyPages);

  const v1 = express.Router();
  /**
   * Public client config. The Supabase URL + anon key are public by design (Row Level Security protects data);
   * the app uses them for Realtime with the user's own access token.
   */
  v1.get('/config', async (_req, res) => {
    const s = await getSettings();
    res.set('Cache-Control', 'public, max-age=60');
    const features = Object.fromEntries(FEATURES.map((f) => [f.key, featureState(s.features, f.key)]));
    const w = s.website;
    res.json({
      realtime: { url: env.SUPABASE_URL, anonKey: env.SUPABASE_ANON_KEY }, vatPct: env.VAT_PCT, banner: s.banner, maintenance: s.maintenanceMode,
      // Control centre (admin → Control centre): what the app and website should show.
      features,
      app: s.appRelease,
      // RentCreeb's current rates (Admin → Money → Fees & commissions), shown next to prices.
      fees: await publicRates().catch(() => null),
      site: { announcement: w.announcement, waitlistPopup: w.waitlistPopup, hiddenPages: hiddenSitePages(s.features, w), contact: w.contact, socials: w.socials,
        iosUrl: s.appRelease.iosUrl, androidUrl: s.appRelease.androidUrl },
    });
  });
  v1.use('/auth', strict, authRoutes);
  v1.use('/users', usersRoutes);
  v1.use('/verification', verificationRoutes);
  v1.use('/uploads', uploadsRoutes);
  v1.use('/notifications', notificationsRoutes);
  v1.use('/locations', locationsRoutes); // Nigeria states → LGAs → wards (public)
  v1.use('/properties', propertiesRoutes);
  v1.use('/listings', listingTools);
  v1.use('/rent-rules', rentRules);
  v1.use('/bookings', bookingsRoutes);
  v1.use('/reviews', reviewsRoutes);
  v1.use('/reports', reportsRoutes);
  v1.use('/conversations', chatRoutes);
  v1.use('/calls', callsRoutes);
  v1.use('/payments', paymentsRoutes);
  v1.use('/subscriptions', subscriptionsRoutes);
  v1.use('/wallet', walletRoutes);
  v1.use('/tenancies', tenancyExtrasRoutes); // instalments, receipts, history, condition reports, agreements (before /:id)
  v1.use('/tenancies', tenanciesRoutes);
  v1.use('/saved-searches', savedSearchesRoutes);
  v1.use('/screening', screeningRoutes);
  v1.use('/roommates', roommatesRoutes);
  v1.use('/cotenancy', cotenancyRoutes); // Co-Tenancy (058): discovery, listings, applications, viewings, approvals
  v1.use('/cotenancy', cotenancyHomeRoutes); // households: agreements, obligations, expenses, exits, replacements, renewal
  v1.use('/bills', billsRoutes);
v1.use('/developments', developmentsRouter); // property development projects (developers & investors)
v1.use('/developer', developerRouter);
v1.use('/investor', investorRouter);
v1.use('/utilities', utilitiesRoutes); // airtime, data, electricity, TV, internet, exam PINs (VTpass)
  v1.use('/rentsave', rentsaveRoutes);
  v1.use('/shortlets', shortletsRoutes);
  v1.use('/promotions', promotionsRoutes); // Paid promotions (migration 047)
  v1.use('/trust', trustRoutes); // Trust levels and Trust Centre (migration 048)
  v1.use('/teams', teamsRoutes); // Team seats (migration 049)
  v1.use('/referrals', referralsRouter); // Referral credits (migration 050)
  v1.use('/partners', partnersRouter); // Partner services (migration 050) // Shortlet marketplace (migration 045)
  v1.use('/rentkeepa', rentsaveRoutes); // same API under the product name
  v1.use('/maintenance', maintenanceRoutes);
  v1.use('/jobs', jobMarketRoutes); // artisan marketplace (migration 051), before /jobs/:id
  v1.use('/jobs', jobsRoutes);
  v1.use('/agent', agentOSRoutes); // Agent OS (migration 052): profile, inventory, leads, inspections
  v1.use('/agent', agentDealsRoutes); // offers, deals, commissions, collaboration, agency, analytics
  v1.use('/tenant', tenantRoutes); // Tenant OS (migration 053): profile, dashboard, discovery, applications, inspections, leases, AI
  v1.use('/tenant', tenantLifeRoutes); // move-out, deposits, households, estate, utility accounts, cases, checklists
  v1.use('/pm', propertyOSRoutes); // Property OS (054): landlords and managers on one property model + authorisations
  v1.use('/campaigns', campaignsRoutes); // Business tools (055): email/SMS campaigns to people with a relationship, opt-outs, SMS from wallet
  v1.use('/accounting', accountingRoutes); // journal, P&L, exports, QuickBooks/Xero sync (off until keys)
  v1.use('/imports', importsRoutes); // bulk CSV/xlsx import with preview and undo
  v1.use('/seo', seoRoutes); // public search data for the website: settings, redirects, inventory, guides (067)
  v1.use('/agreements/docs', agreementDocsRoutes); // signed agreements on other flows' records; signing link /s/<token> (065)
  v1.use('/agreements', agreementsRoutes); // templates by role, guarantor undertakings (signing link /g/<token>), tenancy notices (065)
  v1.use('/docs', bizDocsRoutes); // quotes and invoices for business roles (057); client view by token
  v1.use('/copilot', copilotRoutes); // role work assistant: answers, drafts, confirm-to-run actions
  v1.use('/devos', devOSRoutes); // Developer OS (054): inventory, reservations, sales, instalments, construction, handover
  v1.use('/artisan', artisanBizRoutes); // business tools + public search (migration 051), before /artisan/:id
  v1.use('/artisan', artisanRoutes);
  v1.use('/dashboard', dashboardRoutes);
  v1.use('/support', supportRoutes);
  v1.use('/assistant', assistantRoutes);
  v1.use('/documents', documentsRoutes);
  v1.use('/web', strict, webRoutes); // rentcreeb.com website: email sign-up, reset links, waitlist
  v1.use('/admin', adminRoutes);
  // Maintenance mode (env MAINTENANCE_MODE or the admin dashboard switch). Admins can still sign in and work.
  const MAINTENANCE_OPEN = /^\/(admin|auth\/(login|refresh|logout)|users\/me$|config$)/;
  app.use('/api/v1', async (req, res, next) => {
    if (MAINTENANCE_OPEN.test(req.path)) return next();
    const s = await getSettings().catch(() => null);
    if (!s?.maintenanceMode) return next();
    res.status(503).json({ error: { code: 'MAINTENANCE', message: s.maintenanceMessage } });
  }, featureGate, v1); // feature switches from the admin Control centre (services/controls.ts)

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
