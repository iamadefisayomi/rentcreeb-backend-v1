import cron from 'node-cron';
import { pollEsign } from '../services/esign';
import { syncBooks } from '../services/booksSync';
import { pruneMessageLog } from '../lib/messageControl';
import { initFlows, pollSignups, processDueRuns, pruneFlowEvents, runScheduledFlows } from '../services/flows/engine';
import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import { recordEvent, runJob } from '../lib/monitor';
import { notify } from '../services/notify';
import { purgeVerificationEvidence } from '../services/verificationEvidence';
import { purgeEndedBlocks } from '../services/closedIdentities';
import { sweepPendingChecks } from '../services/ninVerification';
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
/** A step inside a job failed but the job carried on: log it and count it for admin → Monitoring alerts. */
function jobFailed(what: string, err: unknown) { logger.error({ err }, what); recordEvent('job_failed', { job: what }); }

export function startScheduler() {
  // Every minute: AI + rule review of listings waiting for approval (auto-approves the ones that fully pass).
  cron.schedule('* * * * *', () => { void runJob('reviewPendingListings', reviewPendingListings); });

  // Every minute: mailing list queue (scheduled campaigns, automations, rate-limited delivery).
  cron.schedule('* * * * *', () => { void runJob('processMailQueue', processMailQueue); });

  // Every 2 min: airtime / electricity / TV purchases VTpass hasn't confirmed yet (deliver or refund to wallet).
cron.schedule('*/2 * * * *', () => { void runJob('requeryProcessing', requeryProcessing); });

  // Every 5 min: Paystack payments still pending after 10 minutes (webhook lost, app closed before it checked).
  cron.schedule('*/5 * * * *', () => { void runJob('requeryPendingPayments', requeryPendingPayments); });

// Every 10 min: saved-search alerts for newly approved listings.
  cron.schedule('*/10 * * * *', () => { void runJob('runSavedSearchAlerts', runSavedSearchAlerts); });
  // Zoho Sign: check agreements out for e-signature (migration 072).
  cron.schedule('*/15 * * * *', () => { void runJob('pollEsign', pollEsign); });
  // Zoho Books: yesterday's income as a journal, 03:10 Lagos (02:10 UTC).
  cron.schedule('10 2 * * *', () => { void runJob('syncBooks', syncBooks); });
  // Automatic messages: delivery log kept 90 days (migration 073).
  cron.schedule('40 2 * * *', () => { void runJob('pruneMessageLog', pruneMessageLog); });
  // Message flows (migration 074): due steps every minute, new sign-ups every 3, daily audiences on the hour.
  initFlows();
  cron.schedule('* * * * *', () => { void runJob('processFlowRuns', processDueRuns); });
  cron.schedule('*/3 * * * *', () => { void runJob('pollSignups', pollSignups); });
  cron.schedule('2 * * * *', () => { void runJob('runScheduledFlows', runScheduledFlows); });
  cron.schedule('45 2 * * *', () => { void runJob('pruneFlowEvents', pruneFlowEvents); });

  // Every 10 min: expire unpaid bookings and stale OTPs. An unpaid booking can be paid later from My Bookings or the
  // property page for up to 24 hours, but never closer than 2 hours to the inspection (same rule as booking it).
  cron.schedule('*/10 * * * *', () => runJob('bookingsOtpCleanup', async () => {
    try {
      const cutoff = new Date(Date.now() - 24 * 3600000).toISOString();
      const tooLate = new Date(Date.now() + 2 * 3600000).toISOString();
      await db.from('bookings').update({ status: 'expired' }).eq('status', 'pending_payment').or(`created_at.lt.${cutoff},scheduled_at.lt.${tooLate}`);
      await db.from('otp_codes').delete().lt('expires_at', new Date(Date.now() - 86400000).toISOString());
    } catch (err) { jobFailed('cron: bookings/otp cleanup failed', err); }
  }));

  // Shortlet (services/shortlets.ts): every 5 min expire unpaid holds / unanswered requests (frees the dates);
  // every 15 min start stays, release host payouts 24h after check-in, complete stays, return deposits;
  // 08:00 UTC (9am Lagos) arrival and check-out reminders.
  cron.schedule('*/5 * * * *', () => { void runJob('runShortletExpiry', runShortletExpiry); });
  // NIN checks on ninja.ng (062): settle checks whose webhook was missed, close links that expired unused.
  cron.schedule('*/10 * * * *', () => { void runJob('sweepPendingChecks', () => sweepPendingChecks()); });
  cron.schedule('*/10 * * * *', () => { void runJob('runPromotionExpiry', runPromotionExpiry); });
  cron.schedule('*/15 * * * *', () => { void runJob('runShortletSettlement', runShortletSettlement); });
  cron.schedule('0 8 * * *', () => { void runJob('runShortletReminders', runShortletReminders); });

  // Artisan marketplace (services/artisanCron.ts, migration 051): hourly reminders/expiry/follow-ups, daily 06:00 UTC
  // credentials, warranties, satisfaction requests, contract visits and performance levels.
  cron.schedule('20 * * * *', () => { void runJob('runArtisanHourly', runArtisanHourly); });
  cron.schedule('0 6 * * *', () => { void runJob('runArtisanDaily', runArtisanDaily); });
  // Agent OS (services/agentCron.ts, migration 052): hourly leads, viewings, offers, publishing, matches; daily 06:30 UTC availability, authority, collaborations, contacts, levels.
  cron.schedule('40 * * * *', () => { void runJob('runAgentHourly', runAgentHourly); });
  cron.schedule('30 6 * * *', () => { void runJob('runAgentDaily', runAgentDaily); });
  cron.schedule('0 7 * * *', () => { void runJob('runTenantDaily', runTenantDaily); }); // lease reminders, application + visitor pass expiry (053)
  cron.schedule('40 3 * * *', () => { void runJob('webEventsPurge', async () => { const { error } = await db.rpc('web_events_purge', { p_days: 400 }); if (error) throw new Error(error.message); }); }); // website analytics retention (056)
  cron.schedule('* * * * *', () => { void runJob('runCampaigns', runCampaigns); }); // user email/SMS campaigns, 100 recipients a minute each (055)
  cron.schedule('15 * * * *', () => { void runJob('runPropertyHourly', runPropertyHourly); }); // reservation expiry (054)
  cron.schedule('30 7 * * *', () => { void runJob('runPropertyDaily', runPropertyDaily); }); // authorisations, auto tasks, instalments, statements (054)
  cron.schedule('45 7 * * *', () => { void runJob('runCoTenancyDaily', runCoTenancyDaily); }); // co-tenancy reminders, next periods, expiry, departures (058)

  // Hourly: expire subscriptions (listings get hidden by the search query) and flag overdue rent.
  cron.schedule('0 * * * *', () => runJob('hourlyExpiry', async () => {
    try {
      const { data: expired } = await db.from('subscriptions').update({ status: 'expired' }).eq('status', 'active').lt('expires_at', new Date().toISOString()).select('agent_id');
      for (const s of expired ?? []) await notify(s.agent_id, 'subscription_expired', 'Subscription expired', 'Renew your plan to make your listings visible again.');
      await db.from('rent_payments').update({ status: 'overdue' }).eq('status', 'due').lt('due_date', new Date().toISOString().slice(0, 10));
      await markOverdueBills();
    } catch (err) { jobFailed('cron: subscriptions/rent failed', err); }
  }));

  // Daily 8am (Lagos = UTC+1 → 07:00 UTC): rent reminders and late fees.
  cron.schedule('0 7 * * *', () => runJob('dailyRentAndLeases', async () => {
    // Each landlord's reminder schedule and late-fee rule (services/rentRules.ts, migration 034).
    try { await runRentReminders(); } catch (err) { jobFailed('cron: rent reminders failed', err); }
    // RentKeepa: savings reminders, rent countdown and weekly "behind plan" nudges (services/rentkeepaNotify.ts).
    try { await runRentKeepaReminders(); } catch (err) { jobFailed('cron: rentkeepa reminders failed', err); }
    // Agent plans: reminders 7, 3 and 1 days before the plan ends (services/plans.ts).
    try { await runPlanExpiryReminders(); } catch (err) { jobFailed('cron: plan reminders failed', err); }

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
    } catch (err) { jobFailed('cron: lease terminations failed', err); }

    // Uploaded ID documents (and selfies sent with a manual review request) are deleted 30 days after the check, unless
    // still being reviewed. NIN check results (and any review selfie) are kept (see purgeVerificationEvidence).
    try {
      const cutoff = new Date(Date.now() - 30 * 86400000).toISOString();
      await purgeVerificationEvidence((q) => q.neq('status', 'manual_review').lt('created_at', cutoff));
    } catch (err) { jobFailed('cron: verification evidence purge failed', err); }
    // Rejoin blocks on deleted accounts' email / phone / NIN fingerprints are deleted once they end.
    try { await purgeEndedBlocks(); } catch (err) { jobFailed('cron: closed account block purge failed', err); }
  }));
}
