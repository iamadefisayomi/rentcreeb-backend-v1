import { Expo } from 'expo-server-sdk';
import { env } from '../../config/env';
import { db } from '../../lib/supabase';
import { logger } from '../../lib/logger';
import { escapeHtml, sendEmail } from '../../lib/email';
import { sendSms } from '../../lib/sms';
import { sendWhatsappAlert, whatsappReady } from '../../lib/whatsapp';
import { onAppEvent, type AppEvent } from '../../lib/events';
import { globalSetting, logMessage, setReplacedAlerts } from '../../lib/messageControl';
import { layout, render, type Content } from '../mailing';
import { resolvePrefs, takeTextQuota, typeAllowed } from '../notify';
import { audienceNow, loadPerson, matches, reachable, type Person, type RunCtx } from './audience';
import { flowBodySchema, type Flow, type SendStep, type Step } from './schema';

/**
 * Runs automatic message flows (migration 074).
 *   enter   an event (alert.* / user.*), the daily audience check, a date, or "enrol now" puts a person in a run
 *   run     steps execute in order; `wait` parks the run until next_at; the minute job picks up due runs
 *   send    in-app, push, email, SMS, WhatsApp, honouring the person's own settings and the admin pauses
 * Single API instance: a run is claimed by moving its next_at forward before it is worked on.
 */
const expo = new Expo();
const MAX_HOPS = 25;
const lagosHour = (t = Date.now()) => new Date(t + 3600_000).getUTCHours();
const lagosDay = (t = Date.now()) => new Date(t + 3600_000).getUTCDay();

// ───────── flows cache ─────────
let cache: { at: number; flows: Flow[] } = { at: 0, flows: [] };
export function parseFlow(row: any): Flow | null {
  const p = flowBodySchema.safeParse({ name: row.name, description: row.description, trigger: row.trigger, audience: row.audience, steps: row.steps, options: row.options });
  if (!p.success) { logger.warn({ flow: row.id, issues: p.error.issues.slice(0, 3) }, 'flow definition invalid'); return null; }
  return { ...p.data, id: row.id, status: row.status, last_enrolled_at: row.last_enrolled_at, activated_at: row.activated_at };
}
export async function liveFlows(force = false) {
  if (force || Date.now() - cache.at > 20_000) {
    const { data, error } = await db.from('message_flows').select('*').in('status', ['active', 'paused']);
    if (!error) {
      cache = { at: Date.now(), flows: (data ?? []).map(parseFlow).filter(Boolean) as Flow[] };
      // Built-in alerts handed over to a switched-on flow (services/notify then skips them).
      setReplacedAlerts(new Set(cache.flows.filter((f) => f.status === 'active' && f.options.replacesBuiltIn && f.trigger.type === 'event' && f.trigger.event.startsWith('alert.'))
        .map((f) => (f.trigger as { event: string }).event.slice(6)).filter((t) => t !== 'security_alert')));
    } else cache = { at: Date.now(), flows: cache.flows };
  }
  return cache.flows;
}
export const refreshFlows = () => liveFlows(true);
async function flowById(id: string) {
  const hit = (await liveFlows()).find((f) => f.id === id);
  if (hit) return hit;
  const { data } = await db.from('message_flows').select('*').eq('id', id).maybeSingle();
  return data ? parseFlow(data) : null;
}

async function log(flowId: string, runId: string | null, userId: string | null, stepId: string | null, action: string, status: string, detail?: string) {
  await db.from('message_flow_events').insert({ flow_id: flowId, run_id: runId, user_id: userId, step_id: stepId, action, status, detail: detail?.slice(0, 300) ?? null }).then(() => undefined, () => undefined);
}

// ───────── entering a flow ─────────
export async function enroll(flow: Flow, userId: string, ctx: RunCtx, opts: { person?: Person; skipAudience?: boolean; runNow?: boolean } = {}) {
  const person = opts.person ?? (await loadPerson(userId));
  if (!reachable(person)) return 'skipped: not reachable';
  const { data: last } = await db.from('message_flow_runs').select('status, started_at').eq('flow_id', flow.id).eq('user_id', userId).order('started_at', { ascending: false }).limit(1).maybeSingle();
  if (last?.status === 'active') return 'skipped: already in this flow';
  if (last && flow.options.reentry === 'once') return 'skipped: already went through it';
  if (last && flow.options.reentry === 'cooldown' && Date.parse(last.started_at) > Date.now() - flow.options.cooldownDays * 864e5) return 'skipped: cooling down';
  if (!opts.skipAudience && !(await matches(flow.audience, person, ctx))) return 'skipped: not in the audience';
  const startedAt = new Date().toISOString();
  const { data: run, error } = await db.from('message_flow_runs').insert({
    flow_id: flow.id, user_id: userId, step_id: flow.steps[0]?.id ?? null, next_at: startedAt, started_at: startedAt,
    context: { ...ctx, startedAt },
  }).select('*').single();
  if (error) return error.code === '23505' ? 'skipped: already in this flow' : `failed: ${error.message}`;
  void log(flow.id, run.id, userId, null, 'entered', 'ok', ctx.eventName ?? 'scheduled');
  if (opts.runNow !== false) void processRun(run).catch((err) => logger.warn({ err, run: run.id }, 'flow run failed'));
  return 'enrolled';
}

async function onEvent(e: AppEvent) {
  const flows = (await liveFlows()).filter((f) => f.status === 'active' && f.trigger.type === 'event' && f.trigger.event === e.name);
  for (const f of flows) await enroll(f, e.userId, { event: e.data, eventName: e.name });
}
let started = false;
/** Called once at start-up (scheduler). */
export function initFlows() {
  if (started) return;
  started = true;
  onAppEvent(onEvent);
  void liveFlows(true).catch(() => undefined);
}

/** Segment / date / manual: everyone matching now. dryRun only counts. */
export async function enrollAudience(flow: Flow, opts: { dryRun?: boolean } = {}) {
  const { people, scanned } = await audienceNow(flow.audience, flow.options.maxPerRun);
  if (opts.dryRun) return { matched: people.length, scanned, enrolled: 0, sample: people.slice(0, 10).map((p) => ({ id: p.id, name: [p.first_name, p.last_name].filter(Boolean).join(' '), role: p.role })) };
  let enrolled = 0;
  for (const p of people) if ((await enroll(flow, p.id, { eventName: flow.trigger.type }, { person: p, skipAudience: true, runNow: false })) === 'enrolled') enrolled++;
  await db.from('message_flows').update({ last_enrolled_at: new Date().toISOString() }).eq('id', flow.id);
  return { matched: people.length, scanned, enrolled, sample: [] };
}

// ───────── running ─────────
const nextId = (flow: Flow, id: string | null) => {
  const i = flow.steps.findIndex((s) => s.id === id);
  return i >= 0 && i + 1 < flow.steps.length ? flow.steps[i + 1].id : null;
};
async function finish(run: any, status: 'done' | 'exited' | 'failed' | 'cancelled', reason?: string) {
  const now = new Date().toISOString();
  await db.from('message_flow_runs').update({ status, exit_reason: reason ?? null, finished_at: now, updated_at: now, step_id: null }).eq('id', run.id);
  void log(run.flow_id, run.id, run.user_id, null, status, 'ok', reason);
}
export function waitUntil(step: Extract<Step, { type: 'wait' }>) {
  const ms = step.amount * (step.unit === 'minutes' ? 60_000 : step.unit === 'hours' ? 3600_000 : 864e5);
  let t = Date.now() + ms;
  if (step.atHour != null) {
    // Then the next time the Lagos clock shows atHour:00.
    const l = new Date(t + 3600_000);
    const at = Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate(), step.atHour) - 3600_000;
    t = at >= t ? at : at + 864e5;
  }
  return new Date(t).toISOString();
}
export function quietUntil(flow: Flow): string | null {
  const q = flow.options.quietHours;
  if (!q || q.start === q.end) return null;
  const h = lagosHour();
  const inside = q.start < q.end ? h >= q.start && h < q.end : h >= q.start || h < q.end;
  if (!inside) return null;
  const now = Date.now(), l = new Date(now + 3600_000);
  const at = Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate(), q.end) - 3600_000;
  return new Date(at > now ? at : at + 864e5).toISOString();
}

export async function processRun(run: any) {
  const flow = await flowById(run.flow_id);
  if (!flow || (flow.status as string) === 'archived' || (flow.status as string) === 'draft') return finish(run, 'cancelled', 'flow switched off');
  if (flow.status === 'paused') {
    await db.from('message_flow_runs').update({ next_at: new Date(Date.now() + 15 * 60_000).toISOString() }).eq('id', run.id).eq('status', 'active');
    return;
  }
  // Claim: nobody else works on it for 10 minutes.
  const { data: claimed } = await db.from('message_flow_runs').update({ next_at: new Date(Date.now() + 10 * 60_000).toISOString(), updated_at: new Date().toISOString() })
    .eq('id', run.id).eq('status', 'active').eq('next_at', run.next_at).select('id');
  if (!claimed?.length) return;
  const person = await loadPerson(run.user_id);
  if (!reachable(person)) return finish(run, 'exited', 'account closed or suspended');
  const ctx: RunCtx = { ...(run.context ?? {}), startedAt: run.context?.startedAt ?? run.started_at };
  let stepId: string | null = run.step_id;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    if (flow.options.goal?.conditions.length && (await matches(flow.options.goal, person, ctx))) return finish(run, 'done', 'goal reached');
    if (!stepId) return finish(run, 'done');
    const step = flow.steps.find((s) => s.id === stepId);
    if (!step) return finish(run, 'exited', 'its step was removed');
    const park = async (next: string | null, at: string) => {
      await db.from('message_flow_runs').update({ step_id: next, next_at: at, updated_at: new Date().toISOString() }).eq('id', run.id);
    };
    try {
      if (step.type === 'wait') {
        const at = waitUntil(step);
        void log(flow.id, run.id, run.user_id, step.id, 'wait', 'ok', `until ${at}`);
        return park(nextId(flow, step.id), at);
      }
      if (step.type === 'send') {
        const q = quietUntil(flow);
        if (q) return park(step.id, q);
        const sent = await deliver(flow, step, person, ctx);
        void log(flow.id, run.id, run.user_id, step.id, 'send', sent.length ? 'ok' : 'skipped', sent.length ? sent.join(', ') : 'no channel reached them (their settings)');
        stepId = nextId(flow, step.id);
        continue;
      }
      if (step.type === 'staff') {
        await staffEmail(flow, step, person, ctx);
        void log(flow.id, run.id, run.user_id, step.id, 'staff', 'ok');
        stepId = nextId(flow, step.id);
        continue;
      }
      if (step.type === 'condition') {
        const ok = await matches(step.check, person, ctx);
        const to = ok ? step.onTrue : step.onFalse;
        void log(flow.id, run.id, run.user_id, step.id, 'condition', ok ? 'yes' : 'no');
        if (to === 'exit') return finish(run, 'exited', `condition “${step.name ?? step.id}” was ${ok ? 'met' : 'not met'}`);
        stepId = to === 'next' ? nextId(flow, step.id) : to;
        continue;
      }
      if (step.type === 'end') return finish(run, 'done');
    } catch (err: any) {
      logger.warn({ err, run: run.id, step: step.id }, 'flow step failed');
      void log(flow.id, run.id, run.user_id, step.id, step.type, 'failed', err?.message);
      return finish(run, 'failed', err?.message);
    }
  }
  return finish(run, 'failed', 'too many jumps (a loop between steps?)');
}

/** Minute job: runs whose wait is over. */
export async function processDueRuns() {
  await liveFlows().catch(() => undefined); // also keeps the taken-over alert list fresh
  const { data, error } = await db.from('message_flow_runs').select('*').eq('status', 'active').lte('next_at', new Date().toISOString()).order('next_at').limit(300);
  if (error) return;
  for (const run of data ?? []) await processRun(run).catch((err) => logger.warn({ err, run: run.id }, 'flow run failed'));
}

/** Hourly job: daily audience checks and dated sends. */
export async function runScheduledFlows() {
  const flows = (await liveFlows(true)).filter((f) => f.status === 'active');
  for (const f of flows) {
    const t = f.trigger;
    const recently = f.last_enrolled_at && Date.parse(f.last_enrolled_at) > Date.now() - 50 * 60_000;
    if (t.type === 'segment' && t.hour === lagosHour() && (!t.weekdays.length || t.weekdays.includes(lagosDay())) && !recently)
      await enrollAudience(f).catch((err) => logger.warn({ err, flow: f.id }, 'segment enrolment failed'));
    if (t.type === 'date' && Date.parse(t.at) <= Date.now() && !f.last_enrolled_at)
      await enrollAudience(f).catch((err) => logger.warn({ err, flow: f.id }, 'dated enrolment failed'));
  }
}

/** Accounts are created by a database trigger, so sign-ups are picked up here (every few minutes). */
let signupMark: string | null = null;
export async function pollSignups() {
  const since = signupMark ?? new Date(Date.now() - 10 * 60_000).toISOString();
  const wanted = (await liveFlows()).some((f) => f.status === 'active' && f.trigger.type === 'event' && f.trigger.event === 'user.signed_up');
  const { data } = await db.from('profiles').select('id, role, created_at').gt('created_at', since).order('created_at').limit(500);
  if (data?.length) signupMark = data[data.length - 1].created_at;
  else if (!signupMark) signupMark = since;
  if (!wanted) return;
  for (const p of data ?? []) {
    const flows = (await liveFlows()).filter((f) => f.status === 'active' && f.trigger.type === 'event' && f.trigger.event === 'user.signed_up');
    for (const f of flows) await enroll(f, p.id, { event: { role: p.role }, eventName: 'user.signed_up' });
  }
}

export async function pruneFlowEvents() {
  await db.from('message_flow_events').delete().lt('created_at', new Date(Date.now() - 90 * 864e5).toISOString());
}

// ───────── delivery ─────────
const get = (o: any, path: string) => path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), o);
function vars(p: Person, ctx: RunCtx, flow: Pick<Flow, 'name'>) {
  return {
    first_name: p.first_name ?? '', last_name: p.last_name ?? '', full_name: [p.first_name, p.last_name].filter(Boolean).join(' '),
    email: p.email ?? '', role: p.role.replace(/_/g, ' '), app_url: env.APP_BASE_URL, flow_name: flow.name, event: ctx.event ?? {},
  };
}
/** Plain-text placeholders: {{first_name}}, {{event.title}}, with {{x|fallback}}. */
export function fillText(tpl: string, v: Record<string, unknown>) {
  return tpl.replace(/\{\{\s*([a-z0-9_.]+)\s*(?:\|([^}]*))?\}\}/gi, (_m, k: string, fb?: string) => {
    const x = get(v, k);
    return x == null || x === '' || typeof x === 'object' ? fb ?? '' : String(x);
  });
}
/** For email HTML: fill only what the mailing renderer doesn't know ({{event.*}}, {{role}}, {{flow_name}}), escaped. */
const fillExtra = (html: string, v: Record<string, unknown>) =>
  html.replace(/\{\{\s*((?:event\.[a-z0-9_.]+)|role|flow_name)\s*(?:\|([^}]*))?\}\}/gi, (_m, k: string, fb?: string) => {
    const x = get(v, k);
    return escapeHtml(x == null || x === '' || typeof x === 'object' ? fb ?? '' : String(x));
  });

function absoluteLink(link?: string) {
  if (!link?.trim()) return null;
  return /^https?:\/\//i.test(link) ? link : `${env.APP_BASE_URL.replace(/\/+$/, '')}/${link.replace(/^\/+/, '')}`;
}

/** Sends one step to one person. Returns the channels that went out. `test` ignores their settings (admin preview). */
export async function deliver(flow: Pick<Flow, 'id' | 'name'>, step: SendStep, p: Person, ctx: RunCtx, test = false): Promise<string[]> {
  const v = vars(p, ctx, flow);
  const title = (test ? '[Test] ' : '') + fillText(step.title, v).slice(0, 200);
  const body = fillText(step.body, v).slice(0, 2000);
  const prefs = resolvePrefs(p.notification_prefs);
  const marketing = step.kind === 'marketing';
  if (marketing && !test && p.privacy_prefs?.marketing !== true) return [];
  const g = await globalSetting().catch(() => ({ emailPaused: false, smsPaused: false }));
  // "As the original alert": same notification type and details, and the person's per-type switch applies.
  const asType = step.asTrigger && ctx.eventName?.startsWith('alert.') ? ctx.eventName.slice(6) : null;
  const { title: _t, body: _b, ...eventData } = (ctx.event ?? {}) as Record<string, unknown>;
  const wants = (on: boolean) => test || ((asType ? typeAllowed(prefs, asType) : prefs.all !== false) && on);
  const key = `flow.${flow.id}`;
  const link = absoluteLink(step.link ? fillText(step.link, v) : undefined);
  const sent: string[] = [];

  if (step.channels.inApp) {
    const { error } = await db.from('notifications').insert({ user_id: p.id, type: asType ?? 'announcement', title, body, data: { ...(asType ? eventData : {}), flowId: flow.id, ...(link ? { url: link } : {}) } });
    if (!error) sent.push('in-app');
  }
  if (step.channels.push && wants(prefs.channel_push) && p.expo_push_token && Expo.isExpoPushToken(p.expo_push_token)) {
    try {
      await expo.sendPushNotificationsAsync([{ to: p.expo_push_token, title, body, data: { ...(asType ? eventData : {}), type: asType ?? 'announcement', flowId: flow.id, ...(link ? { url: link } : {}) }, sound: 'default' }]);
      sent.push('push');
    } catch (err) { logger.warn({ err }, 'flow push failed'); }
  }
  if (step.channels.email && p.email && wants(prefs.channel_email)) {
    let token = 'preview';
    let ok = true;
    if (marketing && !test) {
      const { data: c } = await db.from('mailing_contacts').select('token, status').eq('user_id', p.id).maybeSingle();
      ok = !!c && c.status === 'subscribed';
      token = c?.token ?? token;
    }
    if (ok) {
      const html = step.email?.html?.trim()
        ? fillExtra(step.email.html, v)
        : `<h2>${escapeHtml(title)}</h2><p>${escapeHtml(body).replace(/\n/g, '<br>')}</p>${link ? `<p><a class="btn" href="${escapeHtml(link)}">Open RentCreeb</a></p>` : ''}`;
      const content: Content = {
        subject: (test ? '[Test] ' : '') + fillExtra(step.email?.subject?.trim() || step.title, v), preheader: step.email?.preheader ? fillExtra(step.email.preheader, v) : body.slice(0, 90),
        html, kind: marketing ? 'marketing' : 'service', from_name: step.email?.from_name ?? null, reply_to: step.email?.reply_to || null, track: false,
      };
      const r = render(content, { email: p.email, first_name: p.first_name, last_name: p.last_name, attributes: {}, token });
      const okSent = await sendEmail(p.email, r.subject, r.html, { text: r.text, key, ...(marketing ? { sender: 'news' as const } : {}) });
      if (okSent) sent.push('email');
    }
  }
  const textOk = test || !g.smsPaused;
  const smsText = `RentCreeb: ${title}. ${body}${link ? ` ${link}` : ''}`.replace(/\s+/g, ' ').slice(0, 300);
  let textSent = false;
  if (step.channels.whatsapp && textOk && p.phone && p.phone_verified && (test || prefs.channel_whatsapp) && whatsappReady() && takeTextQuota(p.id, 'whatsapp')) {
    const r = await sendWhatsappAlert(p.phone, title, body);
    logMessage({ key, channel: 'whatsapp', recipient: p.phone, subject: title, status: r.ok ? 'sent' : 'failed' });
    if (r.ok) { sent.push('whatsapp'); textSent = true; }
  }
  if (step.channels.sms && !textSent && textOk && p.phone && p.phone_verified && (test || prefs.channel_sms) && takeTextQuota(p.id, 'sms')) {
    const r = await sendSms(p.phone, smsText);
    logMessage({ key, channel: 'sms', recipient: p.phone, subject: title, status: r.ok ? 'sent' : 'failed', reason: r.ok ? null : String(r.detail ?? r.status ?? '') });
    if (r.ok) sent.push('sms');
  }
  return sent;
}

async function staffEmail(flow: Flow, step: Extract<Step, { type: 'staff' }>, p: Person, ctx: RunCtx) {
  const g = await globalSetting();
  const to = step.to.length ? step.to : g.alertEmails?.length ? g.alertEmails : (env.ALERT_EMAILS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!to.length) throw new Error('No staff email addresses (set them on Staff alerts)');
  const v = vars(p, ctx, flow);
  const who = `${v.full_name || 'Someone'} (${v.role}${p.email ? `, ${p.email}` : ''})`;
  const inner = `<p><b>${escapeHtml(fillText(step.subject, v))}</b></p>${step.body ? `<p>${escapeHtml(fillText(step.body, v)).replace(/\n/g, '<br>')}</p>` : ''}
    <p style="color:#5b6680;font-size:13px">Person: ${escapeHtml(who)}<br>Flow: ${escapeHtml(flow.name)}</p>
    <p><a class="btn" href="https://admin.rentcreeb.com/users/${p.id}">Open in the console</a></p>`;
  for (const addr of to) await sendEmail(addr, fillText(step.subject, v).slice(0, 200), layout(inner, { kind: 'service' }), { key: `flow.${flow.id}` });
}
