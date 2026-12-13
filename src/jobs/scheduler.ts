import cron from 'node-cron';
import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import { notify } from '../services/notify';
import { purgeVerificationEvidence } from '../services/verificationEvidence';
import { reviewPendingListings } from '../services/listingReview';
import { processMailQueue } from '../services/mailing';
import { runSavedSearchAlerts } from '../routes/savedSearches.routes';
import { markOverdueBills } from '../routes/bills.routes';
import { requeryProcessing } from '../services/utilities';
import { requeryPendingPayments } from '../services/paymentProcessor';
import { runRentReminders } from '../services/rentRules';
import { runRentKeepaReminders } from '../services/rentkeepaNotify';
import { runPlanExpiryReminders } from '../services/plans';
import { runShortletExpiry, runShortletReminders, runShortletSettlement } from '../services/shortlets';
import { runPromotionExpiry } from '../services/promotions';
import { runArtisanDaily, runArtisanHourly } from '../services/artisanCron';
import { runAgentDaily, runAgentHourly } from '../services/agentCron';
import { runTenantDaily } from '../services/tenantCron';
import { runPropertyDaily, runPropertyHourly } from '../services/propertyCron';
import { runCampaigns } from '../services/campaigns';
import { runCoTenancyDaily } from '../services/coTenancyCron';

/**
 * Housekeeping. If you run multiple API instances, run this on ONE instance
 * (or move to Supabase pg_cron / a worker) so jobs don't fire twice.
 */
export function startScheduler() {
  // Every minute: AI + rule review of listings waiting for approval (auto-approves the ones that fully pass).
  cron.schedule('* * * * *', () => { void reviewPendingListings(); });

  // Every minute: mailing list queue (scheduled campaigns, automations, rate-limited delivery).
  cron.schedule('* * * * *', () => { void processMailQueue(); });

  // Every 2 min: airtime / electricity / TV purchases VTpass hasn't confirmed yet (deliver or refund to wallet).
cron.schedule('*/2 * * * *', () => { void requeryProcessing(); });

  // Every 5 min: Paystack payments still pending after 10 minutes (webhook lost, app closed before it checked).
  cron.schedule('*/5 * * * *', () => { void requeryPendingPayments(); });

// Every 10 min: saved-search alerts for newly approved listings.
  cron.schedule('*/10 * * * *', () => { void runSavedSearchAlerts(); });

  // Every 10 min: expire unpaid bookings and stale OTPs. An unpaid booking can be paid later from My Bookings or the
  // property page for up to 24 hours, but never closer than 2 hours to the inspection (same rule as booking it).
  cron.schedule('*/10 * * * *', async () => {
    try {
      const cutoff = new Date(Date.now() - 24 * 3600000).toISOString();
      const tooLate = new Date(Date.now() + 2 * 3600000).toISOString();
      await db.from('bookings').update({ status: 'expired' }).eq('status', 'pending_payment').or(`created_at.lt.${cutoff},scheduled_at.lt.${tooLate}`);
      await db.from('otp_codes').delete().lt('expires_at', new Date(Date.now() - 86400000).toISOString());
    } catch (err) { logger.error({ err }, 'cron: bookings/otp cleanup failed'); }
  });

  // Shortlet (services/shortlets.ts): every 5 min expire unpaid holds / unanswered requests (frees the dates);
  // every 15 min start stays, release host payouts 24h after check-in, complete stays, return deposits;
  // 08:00 UTC (9am Lagos) arrival and check-out reminders.
  cron.schedule('*/5 * * * *', () => { void runShortletExpiry(); });
  cron.schedule('*/10 * * * *', () => { void runPromotionExpiry(); });
  cron.schedule('*/15 * * * *', () => { void runShortletSettlement(); });
  cron.schedule('0 8 * * *', () => { void runShortletReminders(); });

  // Artisan marketplace (services/artisanCron.ts, migration 051): hourly reminders/expiry/follow-ups, daily 06:00 UTC
  // credentials, warranties, satisfaction requests, contract visits and performance levels.
  cron.schedule('20 * * * *', () => { void runArtisanHourly(); });
  cron.schedule('0 6 * * *', () => { void runArtisanDaily(); });
  // Agent OS (services/agentCron.ts, migration 052): hourly leads, viewings, offers, publishing, matches; daily 06:30 UTC availability, authority, collaborations, contacts, levels.
  cron.schedule('40 * * * *', () => { void runAgentHourly(); });
  cron.schedule('30 6 * * *', () => { void runAgentDaily(); });
  cron.schedule('0 7 * * *', () => { void runTenantDaily(); }); // lease reminders, application + visitor pass expiry (053)
  cron.schedule('40 3 * * *', () => { void Promise.resolve(db.rpc('web_events_purge', { p_days: 400 })).catch(() => null); }); // website analytics retention (056)
  cron.schedule('* * * * *', () => { void runCampaigns(); }); // user email/SMS campaigns, 100 recipients a minute each (055)
  cron.schedule('15 * * * *', () => { void runPropertyHourly(); }); // reservation expiry (054)
  cron.schedule('30 7 * * *', () => { void runPropertyDaily(); }); // authorisations, auto tasks, instalments, statements (054)
  cron.schedule('45 7 * * *', () => { void runCoTenancyDaily(); }); // co-tenancy reminders, next periods, expiry, departures (058)

  // Hourly: expire subscriptions (listings get hidden by the search query) and flag overdue rent.
  cron.schedule('0 * * * *', async () => {
    try {
      const { data: expired } = await db.from('subscriptions').update({ status: 'expired' }).eq('status', 'active').lt('expires_at', new Date().toISOString()).select('agent_id');
      for (const s of expired ?? []) await notify(s.agent_id, 'subscription_expired', 'Subscription expired', 'Renew your plan to make your listings visible again.');
      await db.from('rent_payments').update({ status: 'overdue' }).eq('status', 'due').lt('due_date', new Date().toISOString().slice(0, 10));
      await markOverdueBills();
    } catch (err) { logger.error({ err }, 'cron: subscriptions/rent failed'); }
  });

  // Daily 8am (Lagos = UTC+1 → 07:00 UTC): rent reminders and late fees.
  cron.schedule('0 7 * * *', async () => {
    // Each landlord's reminder schedule and late-fee rule (services/rentRules.ts, migration 034).
    try { await runRentReminders(); } catch (err) { logger.error({ err }, 'cron: rent reminders failed'); }
    // RentKeepa: savings reminders, rent countdown and weekly "behind plan" nudges (services/rentkeepaNotify.ts).
    try { await runRentKeepaReminders(); } catch (err) { logger.error({ err }, 'cron: rentkeepa reminders failed'); }
    // Agent plans: reminders 7, 3 and 1 days before the plan ends (services/plans.ts).
    try { await runPlanExpiryReminders(); } catch (err) { logger.error({ err }, 'cron: plan reminders failed'); }

    // Leases whose termination notice has run out end today; their unit becomes vacant.
    try {
      const today = new Date().toISOString().slice(0, 10);
      const { data: ending } = await db.from('tenancies').update({ status: 'ended' }).eq('status', 'active').lte('terminates_on', today).select('id, unit_id, tenant_id, landlord_id');
      for (const t of ending ?? []) {
        if (t.unit_id) await db.from('units').update({ status: 'vacant' }).eq('id', t.unit_id);
        await db.from('rent_payments').delete().eq('tenancy_id', t.id).eq('status', 'due');
        await notify(t.landlord_id, 'tenancy_update', 'Lease ended', 'A notice period finished today and the unit is now vacant.', { tenancyId: t.id });
        if (t.tenant_id) await notify(t.tenant_id, 'tenancy_update', 'Your lease has ended', 'Your notice period finished today.', { tenancyId: t.id });
      }
    } catch (err) { logger.error({ err }, 'cron: lease terminations failed'); }

    // Uploaded ID documents (and selfies sent with a manual review request) are deleted 30 days after the check, unless
    // still being reviewed. NIN checks (Bytid response, NIMC photo and the selfie sent with it) are kept (see purgeVerificationEvidence).
    try {
      const cutoff = new Date(Date.now() - 30 * 86400000).toISOString();
      await purgeVerificationEvidence((q) => q.neq('status', 'manual_review').lt('created_at', cutoff));
    } catch (err) { logger.error({ err }, 'cron: verification evidence purge failed'); }
  });
}
