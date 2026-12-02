import { db } from '../lib/supabase';

/**
 * Tenant OS (migration 053): pure rules plus a few lookups. Kept separate from the routes so they can be unit-tested.
 * Identity verification and rental performance are deliberately separate indicators: being verified never implies
 * being financially reliable.
 */

// ───────── Total move-in cost (spec §4B): every fee itemised, never folded into the rent ─────────
export type CostLine = { key: string; label: string; amountKobo: number | null; refundable?: boolean };
export function moveInCost(p: any) {
  const period = p.price_period ?? 'year';
  const rentLabel = period === 'month' ? 'First month’s rent' : period === 'outright' ? 'Price' : 'Annual rent';
  const n = (v: any) => (v == null ? null : Number(v));
  const lines: CostLine[] = [
    { key: 'rent', label: rentLabel, amountKobo: n(p.price_kobo) ?? 0 },
    { key: 'agency', label: 'Agency fee', amountKobo: n(p.agency_fee_kobo) },
    { key: 'legal', label: 'Legal fee', amountKobo: n(p.legal_fee_kobo) },
    { key: 'caution', label: 'Caution deposit', amountKobo: n(p.caution_fee_kobo), refundable: true },
    { key: 'service', label: 'Service charge', amountKobo: n(p.service_charge_kobo) },
  ];
  const totalKobo = lines.reduce((s, l) => s + (l.amountKobo ?? 0), 0);
  const unknown = lines.filter((l) => l.amountKobo == null).map((l) => l.label);
  return {
    lines, totalKobo, unknown, period,
    note: unknown.length ? `The lister hasn’t stated: ${unknown.join(', ').toLowerCase()}. Ask before you pay anything.` : 'All fees stated by the lister. Confirm them in writing before paying.',
  };
}

// ───────── Profile completeness and verification levels (spec §2C) ─────────
const PROFILE_FIELDS: [string, string][] = [['occupation', 'Occupation'], ['employment_type', 'Employment status'], ['household_size', 'Household size'], ['move_in_date', 'Move-in date'],
  ['current_address', 'Current address'], ['emergency_name', 'Emergency contact'], ['emergency_phone', 'Emergency contact phone']];
export function profileCompleteness(tp: any, profile: any) {
  const missing: string[] = [];
  if (!profile?.first_name || !profile?.last_name) missing.push('Full name');
  if (!profile?.phone) missing.push('Phone number');
  for (const [k, l] of PROFILE_FIELDS) if (tp?.[k] == null || tp?.[k] === '') missing.push(l);
  const total = PROFILE_FIELDS.length + 2;
  return { percent: Math.round(((total - missing.length) / total) * 100), missing, complete: missing.length === 0 };
}

export const TENANT_LEVELS = ['basic', 'identity', 'profile', 'rental', 'trusted'] as const;
export type TenantLevel = typeof TENANT_LEVELS[number];
export const TENANT_LEVEL_INFO: Record<TenantLevel, { label: string; privileges: string }> = {
  basic: { label: 'Basic', privileges: 'Browse properties and save listings' },
  identity: { label: 'Identity verified', privileges: 'Apply for properties and request inspections' },
  profile: { label: 'Profile complete', privileges: 'Submit complete rental applications' },
  rental: { label: 'Rental verified', privileges: 'Tenant portal and rental records' },
  trusted: { label: 'Trusted tenant', privileges: 'Consistent verified rental and payment history' },
};
/** Trusted needs a real record: ≥ 6 on-time payments over ≥ 1 completed or 12-month tenancy and no unpaid balance. */
export function tenantLevel(x: { phoneOrEmail: boolean; identity: boolean; profileComplete: boolean; verifiedTenancy: boolean; onTimePayments: number; latePayments: number;
  unpaidKobo: number; monthsRented: number; openUpheldIssues: number }): TenantLevel {
  if (!x.identity) return 'basic';
  if (x.verifiedTenancy && x.onTimePayments >= 6 && x.monthsRented >= 12 && x.unpaidKobo === 0 && x.openUpheldIssues === 0 && x.latePayments <= Math.floor(x.onTimePayments / 6)) return 'trusted';
  if (x.verifiedTenancy) return 'rental';
  if (x.profileComplete) return 'profile';
  return 'identity';
}

/** Trust indicators shown to the tenant (and, with consent, to a landlord reviewing an application). */
export async function tenantRecord(userId: string) {
  const safe = async <T>(p: PromiseLike<{ data: T | null }>, fb: T): Promise<T> => { try { return ((await p).data ?? fb) as T; } catch { return fb; } };
  const [prof, tp, tenancies, refs, challenges] = await Promise.all([
    safe(db.from('profiles').select('first_name, last_name, phone, email, phone_verified, nin_verified, created_at').eq('id', userId).maybeSingle(), null as any),
    safe(db.from('tenant_profiles').select('*').eq('user_id', userId).maybeSingle(), null as any),
    safe(db.from('tenancies').select('id, status, lease_start, lease_end, completed_at, rent_kobo, properties(title, area), rent_payments(status, due_date, paid_at, amount_kobo)').eq('tenant_id', userId), [] as any[]),
    safe(db.from('tenant_references').select('kind, status, provided_at').eq('tenant_id', userId), [] as any[]),
    safe(db.from('record_challenges').select('status').eq('user_id', userId), [] as any[]),
  ]);
  const today = new Date().toISOString().slice(0, 10);
  let onTime = 0, late = 0, unpaid = 0, months = 0;
  for (const t of tenancies) {
    const end = t.completed_at?.slice(0, 10) ?? (t.status === 'ended' ? t.lease_end : today) ?? today;
    months += Math.max(0, Math.round((Date.parse(end) - Date.parse(t.lease_start)) / (30.44 * 864e5)));
    for (const rp of t.rent_payments ?? []) {
      if (rp.status === 'paid') { if (rp.paid_at && rp.paid_at.slice(0, 10) > rp.due_date) late++; else onTime++; }
      else if (rp.due_date < today) unpaid += Number(rp.amount_kobo);
    }
  }
  const completeness = profileCompleteness(tp, prof);
  const level = tenantLevel({ phoneOrEmail: !!(prof?.phone_verified || prof?.email), identity: !!prof?.nin_verified, profileComplete: completeness.complete,
    verifiedTenancy: tenancies.length > 0, onTimePayments: onTime, latePayments: late, unpaidKobo: unpaid, monthsRented: months, openUpheldIssues: 0 });
  return {
    level, levelLabel: TENANT_LEVEL_INFO[level].label, privileges: TENANT_LEVEL_INFO[level].privileges, completeness,
    // Two separate indicators: who you are, and how renting has gone. Never merged into one score.
    identity: { phoneVerified: !!prof?.phone_verified, identityVerified: !!prof?.nin_verified },
    rental: { tenancies: tenancies.length, completedTenancies: tenancies.filter((t: any) => t.status === 'ended').length, monthsRented: months,
      onTimePayments: onTime, latePayments: late, unpaidOverdueKobo: unpaid, referencesProvided: refs.filter((r: any) => r.status === 'provided').length,
      openChallenges: challenges.filter((c: any) => c.status === 'open').length },
    explain: 'Identity verification shows who you are. Rental history shows how renting has gone. One is never used as the other. Late payments are listed separately from unpaid balances, and you can challenge any record.',
  };
}

// ───────── Recommendations and affordability ─────────
export function recommendScore(p: any, prefs: any): number {
  if ((prefs?.rejected ?? []).includes(p.id)) return -1;
  let s = 50;
  const budget = Number(prefs?.budgetMaxKobo ?? 0);
  if (budget) { const price = Number(p.price_kobo); if (price > budget * 1.1) return -1; s += price <= budget ? 20 : 5; }
  const areas: string[] = (prefs?.areas ?? []).map((a: string) => a.toLowerCase());
  if (areas.length) s += areas.some((a) => `${p.area ?? ''} ${p.city ?? ''}`.toLowerCase().includes(a)) ? 20 : -15;
  if (prefs?.bedrooms) s += Number(p.bedrooms) === Number(prefs.bedrooms) ? 10 : Number(p.bedrooms) > Number(prefs.bedrooms) ? 3 : -10;
  const am: string[] = prefs?.amenities ?? [];
  if (am.length) { const have = JSON.stringify(p.amenities ?? p.features ?? []).toLowerCase(); s += am.filter((a) => have.includes(a.toLowerCase())).length * 3; }
  if (p.is_verified) s += 5;
  return Math.max(0, Math.min(100, s));
}

/** Plain arithmetic, not financial advice. Uses only what the tenant typed in. */
export function affordability(x: { monthlyIncomeKobo: number; annualRentKobo: number; moveInTotalKobo?: number; savedKobo?: number; monthsUntilDue?: number }) {
  const monthlyRent = x.annualRentKobo / 12;
  const share = x.monthlyIncomeKobo ? Math.round((monthlyRent / x.monthlyIncomeKobo) * 100) : null;
  const need = Math.max(0, (x.moveInTotalKobo ?? x.annualRentKobo) - (x.savedKobo ?? 0));
  const months = Math.max(1, x.monthsUntilDue ?? 12);
  const perMonth = Math.ceil(need / months);
  const comfortableRentKobo = Math.round(x.monthlyIncomeKobo * 12 * 0.3);
  return {
    rentShareOfIncomePct: share, comfortable: share == null ? null : share <= 30, stretch: share == null ? null : share > 30 && share <= 40,
    shortfallKobo: need, monthlySavingNeededKobo: perMonth, weeklySavingNeededKobo: Math.ceil((perMonth * 12) / 52), comfortableAnnualRentKobo: comfortableRentKobo,
    note: 'A guide only, based on the numbers you entered. It isn’t financial advice and doesn’t guarantee you can afford a property.',
  };
}

// ───────── Lease expiry reminders (spec §7) ─────────
export function leaseReminderDue(t: { lease_end: string | null; lease_reminder_days?: number[] | null; lease_reminders_sent?: number[] | null; status?: string }, today = new Date()): number | null {
  if (!t.lease_end || (t.status && t.status !== 'active')) return null;
  const days = Math.ceil((Date.parse(t.lease_end) - Date.parse(today.toISOString().slice(0, 10))) / 864e5);
  if (days < 0) return null;
  const marks = [...(t.lease_reminder_days ?? [90, 60, 30, 14, 7])].sort((a, b) => a - b);
  const sent = new Set(t.lease_reminders_sent ?? []);
  // The smallest mark we've reached and not yet sent (so a late start doesn't send five reminders at once).
  const due = marks.find((m) => days <= m && !sent.has(m));
  return due ?? null;
}

// ───────── Deposit reconciliation ─────────
export type Deduction = { reason: string; amountKobo: number; evidence?: string[] };
export function reconcile(depositKobo: number, deductions: Deduction[]) {
  for (const d of deductions) {
    if (!d.reason || d.reason.trim().length < 4) throw new Error('Every deduction needs a reason');
    if (!(d.amountKobo > 0)) throw new Error('Every deduction needs an amount');
  }
  const deductionsKobo = deductions.reduce((s, d) => s + d.amountKobo, 0);
  if (deductionsKobo > depositKobo) throw new Error('Deductions can’t be more than the deposit');
  return { deductionsKobo, refundKobo: depositKobo - deductionsKobo };
}

// ───────── Moving checklists (spec §17, §18) ─────────
export const CHECKLISTS: Record<'move_in' | 'move_out', [string, string][]> = {
  move_in: [['inspect', 'Confirm the property inspection'], ['agreement', 'Review the tenancy agreement'], ['pay', 'Pay the agreed rent and fees'], ['receipts', 'Confirm payment receipts'],
    ['meter', 'Record meter readings'], ['defects', 'Document existing defects (move-in report)'], ['keys', 'Receive the keys'], ['cleaning', 'Arrange cleaning'], ['moving', 'Arrange a moving service'],
    ['utilities', 'Set up utilities'], ['estate', 'Register for estate access'], ['emergency', 'Confirm emergency contacts'], ['photos', 'Upload move-in photographs']],
  move_out: [['notice', 'Give notice to vacate'], ['inspection', 'Book the move-out inspection'], ['photos', 'Upload the property’s condition'], ['bills', 'Settle utility bills'],
    ['balances', 'Clear outstanding balances'], ['deposit', 'Agree the deposit reconciliation'], ['forwarding', 'Give a forwarding address'], ['keys', 'Return the keys'], ['statement', 'Download your final rental statement']],
};

/** Tenancies a user may act on: their own (as tenant) or as an active household member/joint tenant with the permission. */
export const MEMBER_PERMS = ['view_property', 'announcements', 'maintenance', 'inspections', 'documents', 'pay_bills'] as const;
export async function tenancyAccess(userId: string, tenancyId: string, perm?: typeof MEMBER_PERMS[number]) {
  const { data: t } = await db.from('tenancies').select('*').eq('id', tenancyId).maybeSingle();
  if (!t) return null;
  if (t.tenant_id === userId) return { t, role: 'tenant' as const, canSign: true };
  if (t.landlord_id === userId) return { t, role: 'landlord' as const, canSign: true };
  const { data: m } = await db.from('tenancy_members').select('kind, permissions, can_sign').eq('tenancy_id', tenancyId).eq('user_id', userId).eq('status', 'active').maybeSingle()
    .then((x) => x, () => ({ data: null }));
  if (!m) return null;
  if (perm && !(m.permissions ?? []).includes(perm)) return null;
  return { t, role: (m.kind === 'joint_tenant' ? 'joint_tenant' : 'member') as 'joint_tenant' | 'member', canSign: !!m.can_sign };
}
