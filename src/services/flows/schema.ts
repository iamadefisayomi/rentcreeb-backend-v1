import { z } from 'zod';

/**
 * Flow definitions (migration 074). Stored as JSON on message_flows; every write goes through these schemas, and
 * the engine trusts nothing else. Steps are addressed by their own id, never by position.
 */
export const ROLES = ['tenant', 'landlord', 'estate_manager', 'artisan', 'agent', 'developer', 'investor'] as const;

/** Audience / condition fields. `value` is checked per field in conditionSchema. */
export const CONDITION_FIELDS = {
  role: { label: 'Role', ops: ['in', 'not_in'], value: 'roles' },
  nin_verified: { label: 'Identity verified', ops: ['is'], value: 'boolean' },
  phone_verified: { label: 'Phone verified', ops: ['is'], value: 'boolean' },
  has_email: { label: 'Has an email address', ops: ['is'], value: 'boolean' },
  marketing_consent: { label: 'Agreed to marketing', ops: ['is'], value: 'boolean' },
  push_enabled: { label: 'Can get push notifications', ops: ['is'], value: 'boolean' },
  signed_up_days: { label: 'Days since sign-up', ops: ['gte', 'lte'], value: 'number' },
  inactive_days: { label: 'Days since last active', ops: ['gte', 'lte'], value: 'number' },
  has_listing: { label: 'Has a listing', ops: ['is'], value: 'boolean' },
  has_active_tenancy: { label: 'Has an active tenancy', ops: ['is'], value: 'boolean' },
  has_subscription: { label: 'Has a paid plan', ops: ['is'], value: 'boolean' },
  had_event: { label: 'Had this happen', ops: ['since_start', 'within_days', 'never'], value: 'event' },
  event_field: { label: 'Trigger detail', ops: ['eq', 'neq', 'contains', 'gte', 'lte', 'exists'], value: 'text' },
} as const;
export type ConditionField = keyof typeof CONDITION_FIELDS;

export const conditionSchema = z.object({
  field: z.enum(Object.keys(CONDITION_FIELDS) as [ConditionField, ...ConditionField[]]),
  op: z.string().max(20),
  value: z.union([z.string().max(200), z.number(), z.boolean(), z.array(z.string().max(40)).max(20)]).optional(),
  /** had_event: the event name; event_field: the key inside the trigger's data. */
  key: z.string().max(80).optional(),
}).superRefine((c, ctx) => {
  const f = CONDITION_FIELDS[c.field];
  if (!(f.ops as readonly string[]).includes(c.op)) ctx.addIssue({ code: 'custom', message: `${f.label}: unsupported check “${c.op}”` });
  if (f.value === 'roles' && !(Array.isArray(c.value) && c.value.length && c.value.every((r) => (ROLES as readonly string[]).includes(r)))) ctx.addIssue({ code: 'custom', message: 'Pick at least one role' });
  if (f.value === 'boolean' && typeof c.value !== 'boolean') ctx.addIssue({ code: 'custom', message: `${f.label}: yes or no` });
  if (f.value === 'number' && !(typeof c.value === 'number' && c.value >= 0 && c.value <= 3650)) ctx.addIssue({ code: 'custom', message: `${f.label}: a number of days` });
  if (f.value === 'event' && !c.key) ctx.addIssue({ code: 'custom', message: 'Pick what should have happened' });
  if (c.field === 'had_event' && c.op === 'within_days' && !(typeof c.value === 'number' && c.value > 0)) ctx.addIssue({ code: 'custom', message: 'Within how many days?' });
  if (c.field === 'event_field' && !c.key) ctx.addIssue({ code: 'custom', message: 'Which detail of the trigger?' });
});
export type Condition = z.infer<typeof conditionSchema>;

export const groupSchema = z.object({ match: z.enum(['all', 'any']).default('all'), conditions: z.array(conditionSchema).max(20).default([]) });
export type ConditionGroup = z.infer<typeof groupSchema>;

const stepId = z.string().regex(/^[a-z0-9_-]{1,24}$/i);
const target = z.union([z.enum(['next', 'exit']), stepId]);
const channels = z.object({ inApp: z.boolean().default(false), push: z.boolean().default(false), email: z.boolean().default(false), sms: z.boolean().default(false), whatsapp: z.boolean().default(false) });

export const stepSchema = z.discriminatedUnion('type', [
  z.object({
    id: stepId, type: z.literal('send'), name: z.string().max(80).optional(),
    kind: z.enum(['service', 'marketing']).default('service'),
    channels,
    /** In-app, push, SMS and WhatsApp text (and the email's fallback). {{first_name}}, {{event.title}}… */
    title: z.string().max(120).default(''),
    body: z.string().max(1000).default(''),
    /** Optional link: a URL, or an app path like /wallet. */
    link: z.string().max(300).optional(),
    /** Send as the triggering alert itself (same type and details): app taps open the same screen, and the
     *  person's per-type notification settings apply. Used when a flow takes over a built-in alert. */
    asTrigger: z.boolean().optional(),
    email: z.object({
      subject: z.string().max(200).default(''), preheader: z.string().max(200).nullable().optional(),
      html: z.string().max(100_000).default(''), from_name: z.string().max(80).nullable().optional(), reply_to: z.string().email().max(200).nullable().optional().or(z.literal('')),
    }).optional(),
  }),
  z.object({ id: stepId, type: z.literal('wait'), name: z.string().max(80).optional(), amount: z.number().int().min(0).max(365 * 24 * 60), unit: z.enum(['minutes', 'hours', 'days']), atHour: z.number().int().min(0).max(23).nullable().optional() }),
  z.object({ id: stepId, type: z.literal('condition'), name: z.string().max(80).optional(), check: groupSchema, onTrue: target.default('next'), onFalse: target.default('exit') }),
  z.object({ id: stepId, type: z.literal('staff'), name: z.string().max(80).optional(), to: z.array(z.string().email()).max(10).default([]), subject: z.string().max(200), body: z.string().max(2000).default('') }),
  z.object({ id: stepId, type: z.literal('end'), name: z.string().max(80).optional() }),
]);
export type Step = z.infer<typeof stepSchema>;
export type SendStep = Extract<Step, { type: 'send' }>;

export const triggerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('event'), event: z.string().regex(/^(alert|user)\.[a-z0-9_]+$/) }),
  /** Every day (or the chosen weekdays, 0 = Sunday) at this Lagos hour: everyone matching the audience enters. */
  z.object({ type: z.literal('segment'), hour: z.number().int().min(0).max(23), weekdays: z.array(z.number().int().min(0).max(6)).max(7).default([]) }),
  z.object({ type: z.literal('date'), at: z.string().datetime({ offset: true }) }),
  z.object({ type: z.literal('manual') }),
]);
export type Trigger = z.infer<typeof triggerSchema>;

export const optionsSchema = z.object({
  /** once: a person goes through this flow one time ever; cooldown: again after N days; always: whenever triggered (not while already in it). */
  reentry: z.enum(['once', 'cooldown', 'always']).default('once'),
  cooldownDays: z.number().int().min(1).max(3650).default(30),
  /** Lagos hours: sends that fall inside wait until `end`. */
  quietHours: z.object({ start: z.number().int().min(0).max(23), end: z.number().int().min(0).max(23) }).nullable().default({ start: 21, end: 8 }),
  /** Reaching the goal ends the flow early (e.g. "identity verified"). */
  goal: groupSchema.nullable().default(null),
  /** Most people a segment / manual run enters at once. */
  maxPerRun: z.number().int().min(1).max(50_000).default(5000),
  /** Event flows on an alert: while this flow is on, the built-in alert itself is not sent (the flow sends instead). */
  replacesBuiltIn: z.boolean().default(false),
}).default({});
export type FlowOptions = z.infer<typeof optionsSchema>;

export const flowBodySchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullable().optional(),
  trigger: triggerSchema,
  audience: groupSchema.default({ match: 'all', conditions: [] }),
  steps: z.array(stepSchema).max(40),
  options: optionsSchema,
});
export type FlowBody = z.infer<typeof flowBodySchema>;
export type Flow = FlowBody & { id: string; status: 'draft' | 'active' | 'paused' | 'archived'; last_enrolled_at: string | null; activated_at: string | null };

/** Problems that stop a flow from being switched on (saving a draft is always allowed). */
export function activationProblems(f: FlowBody): string[] {
  const out: string[] = [];
  if (!f.steps.length) out.push('Add at least one step');
  const ids = new Set(f.steps.map((s) => s.id));
  if (ids.size !== f.steps.length) out.push('Two steps share an id');
  if (!f.steps.some((s) => s.type === 'send' || s.type === 'staff')) out.push('Add a step that sends something');
  f.steps.forEach((s, i) => {
    const n = `Step ${i + 1}`;
    if (s.type === 'send') {
      const c = s.channels;
      if (!c.inApp && !c.push && !c.email && !c.sms && !c.whatsapp) out.push(`${n}: pick at least one channel`);
      if ((c.inApp || c.push || c.sms || c.whatsapp) && (!s.title.trim() || !s.body.trim())) out.push(`${n}: write the title and message`);
      if (c.email && !(s.email?.subject.trim() || s.title.trim())) out.push(`${n}: the email needs a subject`);
      if (c.email && !(s.email?.html.trim() || s.body.trim())) out.push(`${n}: the email needs content`);
    }
    if (s.type === 'condition') for (const t of [s.onTrue, s.onFalse]) if (t !== 'next' && t !== 'exit' && !ids.has(t)) out.push(`${n}: goes to a step that no longer exists`);
    if (s.type === 'staff' && !s.subject.trim()) out.push(`${n}: the staff email needs a subject`);
  });
  if (f.trigger.type === 'date' && Date.parse(f.trigger.at) < Date.now() - 60_000) out.push('The send date is in the past');
  if (f.options.replacesBuiltIn && !(f.trigger.type === 'event' && f.trigger.event.startsWith('alert.'))) out.push('Only a flow started by an app alert can replace that alert');
  if (f.options.replacesBuiltIn && f.trigger.type === 'event' && f.trigger.event === 'alert.security_alert') out.push('Security alerts can’t be replaced');
  return out;
}
