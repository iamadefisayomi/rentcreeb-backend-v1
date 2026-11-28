import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import { notify } from './notify';
import { MILESTONES, periodDays, rentKeepaInsights } from './rentkeepa';

/**
 * RentKeepa notifications (product definition §9): supportive, practical, never fear-based, never about loans.
 * All use type 'rentsave' so they follow the user's "RentKeepa" notification setting.
 */
const naira = (k: number) => `₦${Math.round(k / 100).toLocaleString('en-NG')}`;
const COUNTDOWN_DAYS = [60, 30, 14, 7, 1];

/** After a successful deposit: confirmation with progress, and a one-time milestone message (25/50/75/100%). */
export async function rentKeepaDeposited(userId: string, planId: string, amountKobo: number) {
  try {
    const { data: plan } = await db.from('rentsave_plans').select('*').eq('id', planId).maybeSingle();
    if (!plan) return;
    const i = rentKeepaInsights(plan);
    const reached = [...MILESTONES].reverse().find((m) => i.progressPercent >= m && m > Number(plan.last_milestone ?? 0));
    if (reached) {
      await db.from('rentsave_plans').update({ last_milestone: reached }).eq('id', planId);
      const title = reached === 100 ? 'Rent target reached! 🎉' : `${reached}% of your rent target saved`;
      const body = reached === 100
        ? `You have saved ${naira(i.savedKobo)} for rent. You can apply it to rent when it is due.`
        : `${naira(amountKobo)} added. You have ${naira(i.savedKobo)} of ${naira(i.targetKobo)}. Keep it up!`;
      await notify(userId, 'rentsave', title, body, { planId });
      return;
    }
    await notify(userId, 'rentsave', 'Savings added', `${naira(amountKobo)} added to RentKeepa. You are ${i.progressPercent}% of the way to ${naira(i.targetKobo)}.`, { planId });
  } catch (err) {
    logger.error({ err, planId }, 'rentkeepa: deposit notification failed');
  }
}

const sameDay = (a: string | null, b: string) => !!a && a.slice(0, 10) === b;

/**
 * Daily (morning): contribution reminders on the plan's schedule, rent countdown (60/30/14/7/1 days),
 * and at most a weekly "behind plan" nudge with a realistic catch-up amount.
 */
export async function runRentKeepaReminders(now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  const { data: plans } = await db.from('rentsave_plans').select('*').eq('status', 'active').limit(5000);
  for (const plan of plans ?? []) {
    try {
      const i = rentKeepaInsights(plan, [], now);
      const updates: Record<string, unknown> = {};

      // Rent countdown.
      if (i.daysRemaining !== null && COUNTDOWN_DAYS.includes(i.daysRemaining) && plan.last_countdown_days !== i.daysRemaining) {
        updates.last_countdown_days = i.daysRemaining;
        const when = i.daysRemaining === 1 ? 'tomorrow' : `in ${i.daysRemaining} days`;
        const body = i.remainingKobo === 0
          ? `Your rent is due ${when} and your target is fully saved.`
          : `Your rent is due ${when}. You have ${naira(i.savedKobo)} saved and ${naira(i.remainingKobo)} to go.`;
        await notify(plan.tenant_id, 'rentsave', 'Rent countdown', body, { planId: plan.id });
      }

      // Behind schedule: once a week at most, with a supportive suggestion.
      const lastBehind = plan.last_behind_notice_on ? new Date(plan.last_behind_notice_on).getTime() : 0;
      if (i.status === 'behind' && now.getTime() - lastBehind >= 7 * 86_400_000) {
        updates.last_behind_notice_on = today;
        await notify(plan.tenant_id, 'rentsave', 'A small adjustment keeps you on track',
          `Saving about ${naira(i.recommendedKobo)} ${i.recommendedPer === 'daily' ? 'a day' : i.recommendedPer === 'weekly' ? 'a week' : 'a month'} would get you to ${naira(i.targetKobo)} by your rent date. You can update your plan any time.`,
          { planId: plan.id });
      }

      // Scheduled contribution reminder (not for flexible plans; respects the plan's reminder switch).
      if (plan.reminders_enabled && plan.frequency !== 'flexible' && i.remainingKobo > 0 && !sameDay(plan.last_reminder_on, today)) {
        const step = periodDays(plan.frequency, plan.interval_days);
        const daysSinceStart = Math.floor((Date.parse(today) - Date.parse(String(plan.created_at).slice(0, 10))) / 86_400_000);
        const dueToday = plan.frequency === 'monthly'
          ? new Date(plan.created_at).getUTCDate() === now.getUTCDate() || (now.getUTCDate() === 28 && new Date(plan.created_at).getUTCDate() > 28)
          : daysSinceStart > 0 && daysSinceStart % Math.round(step) === 0;
        if (dueToday) {
          updates.last_reminder_on = today;
          await notify(plan.tenant_id, 'rentsave', 'Time to save towards rent',
            `Your planned RentKeepa saving today is ${naira(Number(plan.contribution_kobo))}. Every bit brings rent day closer to stress-free.`, { planId: plan.id });
        }
      }

      if (Object.keys(updates).length) await db.from('rentsave_plans').update(updates).eq('id', plan.id);
    } catch (err) {
      logger.error({ err, planId: plan.id }, 'rentkeepa: reminder failed');
    }
  }
}
