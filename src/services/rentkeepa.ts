/**
 * RentKeepa calculations (product definition §5.1–5.5). One place for the maths so the app, website, reminders
 * and admin all agree. Amounts are kobo. Nothing here promises financing: readiness only describes savings.
 */

export type SavingsFrequency = 'daily' | 'weekly' | 'monthly' | 'custom' | 'flexible';
export type ReadinessStatus = 'completed' | 'ahead' | 'on_track' | 'behind' | 'overdue' | 'no_deadline';

const DAY = 86_400_000;
const PERIOD_DAYS: Record<Exclude<SavingsFrequency, 'custom' | 'flexible'>, number> = { daily: 1, weekly: 7, monthly: 30.4375 };

export const periodDays = (frequency: SavingsFrequency, intervalDays?: number | null) =>
  frequency === 'custom' ? Math.max(2, Number(intervalDays) || 14) : frequency === 'flexible' ? PERIOD_DAYS.monthly : PERIOD_DAYS[frequency];

/** Start of a calendar day (UTC) so countdowns don't flicker during the day. */
const dayStart = (d: Date | string) => { const x = new Date(d); return Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate()); };

export type PlanInput = {
  target_kobo: number | string;
  saved_kobo: number | string;
  external_saved_kobo?: number | string | null;
  frequency: SavingsFrequency;
  interval_days?: number | null;
  target_date?: string | null; // rent due / renewal date
  created_at: string;
  contribution_kobo?: number | string | null;
};

/** What a user needs to see without digging through transactions (§5.3), plus the readiness view (§5.5). */
export function rentKeepaInsights(plan: PlanInput, depositDates: (string | Date)[] = [], now = new Date()) {
  const target = Number(plan.target_kobo);
  const held = Number(plan.saved_kobo);
  const external = Number(plan.external_saved_kobo ?? 0);
  const saved = held + external;
  const remaining = Math.max(0, target - saved);
  const progressPercent = target > 0 ? Math.min(100, Math.floor((saved / target) * 100)) : 0;
  const period = periodDays(plan.frequency, plan.interval_days);
  const today = dayStart(now);
  const start = dayStart(plan.created_at);
  const due = plan.target_date ? dayStart(plan.target_date) : null;

  const daysRemaining = due === null ? null : Math.max(0, Math.round((due - today) / DAY));
  const monthsRemaining = daysRemaining === null ? null : Math.round((daysRemaining / 30.4375) * 10) / 10;
  const periodsRemaining = daysRemaining === null ? null : Math.max(1, Math.ceil(daysRemaining / period));
  /** Amount per savings interval that reaches the target by the due date from today. */
  const recommendedKobo = remaining === 0 ? 0 : periodsRemaining === null ? Number(plan.contribution_kobo ?? 0) : Math.ceil(remaining / periodsRemaining);

  // Where the user "should" be by now on a straight line from the start to the due date.
  let expectedKobo: number | null = null;
  if (due !== null && due > start) {
    const fraction = Math.min(1, Math.max(0, (today - start) / (due - start)));
    expectedKobo = Math.round(external + (target - external) * fraction); // money saved elsewhere counts from day one
  }

  // Consistency (§5.5): share of the elapsed savings intervals that had at least one successful deposit.
  const elapsedPeriods = Math.max(0, Math.floor((today - start) / (period * DAY)));
  let consistencyPercent: number | null = null;
  if (plan.frequency !== 'flexible' && elapsedPeriods >= 1) {
    const hit = new Set<number>();
    for (const d of depositDates) {
      const i = Math.floor((dayStart(d) - start) / (period * DAY));
      if (i >= 0 && i < elapsedPeriods) hit.add(i);
    }
    consistencyPercent = Math.round((hit.size / elapsedPeriods) * 100);
  }

  let status: ReadinessStatus;
  if (remaining === 0) status = 'completed';
  else if (due === null) status = 'no_deadline';
  else if (daysRemaining === 0) status = 'overdue';
  else if (expectedKobo === null) status = 'on_track';
  else if (saved >= expectedKobo * 1.1 && saved > 0) status = 'ahead';
  else if (saved >= expectedKobo * 0.9 - 1) status = 'on_track';
  else status = 'behind';

  // Behind: how much more per interval is needed compared with the plan the user chose (§10 scenario C).
  const planned = Number(plan.contribution_kobo ?? 0);
  const catchUpExtraKobo = status === 'behind' && planned > 0 ? Math.max(0, recommendedKobo - planned) : 0;

  return {
    targetKobo: target,
    heldKobo: held,
    externalSavedKobo: external,
    savedKobo: saved,
    remainingKobo: remaining,
    progressPercent,
    dueDate: plan.target_date ?? null,
    daysRemaining,
    monthsRemaining,
    recommendedKobo,
    recommendedPer: plan.frequency === 'flexible' ? 'monthly' : plan.frequency,
    expectedByNowKobo: expectedKobo,
    consistencyPercent,
    status,
    catchUpExtraKobo,
    /** Plain-language summary; honest when the numbers show a shortfall (§10 C) and never mentions loans. */
    message: statusMessage(status, { remaining, recommendedKobo, daysRemaining, freq: plan.frequency }),
  };
}

const naira = (k: number) => `₦${Math.round(k / 100).toLocaleString('en-NG')}`;
const PER: Record<string, string> = { daily: 'a day', weekly: 'a week', monthly: 'a month', custom: 'each time', flexible: 'a month' };

function statusMessage(s: ReadinessStatus, x: { remaining: number; recommendedKobo: number; daysRemaining: number | null; freq: SavingsFrequency }) {
  switch (s) {
    case 'completed': return 'You have reached your rent target. Well done!';
    case 'ahead': return `You are ahead of plan. Keep going and you will be ready before rent is due.`;
    case 'on_track': return `You are on track. Save about ${naira(x.recommendedKobo)} ${PER[x.freq]} to stay there.`;
    case 'behind': return `You are behind plan. Saving about ${naira(x.recommendedKobo)} ${PER[x.freq]} from now would close the ${naira(x.remaining)} gap by your due date.`;
    case 'overdue': return `Your rent date has arrived with ${naira(x.remaining)} still to go. You can still add to your savings or update your plan.`;
    default: return 'Add your next rent date to see whether you are on track.';
  }
}

/** Suggested contribution for a new goal (used by the setup preview). */
export function planFor(input: { rentKobo: number; extrasKobo?: number; alreadySavedKobo?: number; dueDate?: string | null; frequency: SavingsFrequency; intervalDays?: number | null }, now = new Date()) {
  const target = input.rentKobo + (input.extrasKobo ?? 0);
  const insight = rentKeepaInsights({
    target_kobo: target, saved_kobo: 0, external_saved_kobo: input.alreadySavedKobo ?? 0, frequency: input.frequency,
    interval_days: input.intervalDays, target_date: input.dueDate ?? null, created_at: now.toISOString(),
  }, [], now);
  return { ...insight, status: insight.remainingKobo === 0 ? 'completed' : insight.dueDate ? 'on_track' : 'no_deadline', message: undefined };
}

export const MILESTONES = [25, 50, 75, 100] as const;
