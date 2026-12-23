import type { Router } from 'express';
import { z } from 'zod';
import { db } from '../../lib/supabase';
import { badRequest, notFound } from '../../lib/errors';
import { uuid } from '../../lib/common';
import { LIFECYCLE_EVENTS } from '../../lib/events';
import { ALERTS, GROUPS } from '../../lib/messageControl';
import { loadPerson } from '../../services/flows/audience';
import { deliver, enrollAudience, parseFlow, refreshFlows } from '../../services/flows/engine';
import { PRESETS } from '../../services/flows/presets';
import { CONDITION_FIELDS, ROLES, activationProblems, flowBodySchema, groupSchema, type FlowBody } from '../../services/flows/schema';
import { assertFullAdmin } from './access';
import { listVersions, saveVersion } from '../../services/messageVersions';
import { audit } from './shared';

/**
 * Console → Messages & alerts → Flows (migration 074). Full admins only.
 *   GET    /message-flows/meta               triggers, condition fields, variables, starters
 *   GET    /message-flows                    list with counts
 *   POST   /message-flows                    { preset?, name? } → new draft
 *   GET    /message-flows/:id                flow, counts, recent activity
 *   PUT    /message-flows/:id                save (any status; switched-on flows are checked first)
 *   POST   /message-flows/:id/status         { status: active | paused | draft | archived }
 *   POST   /message-flows/:id/duplicate
 *   DELETE /message-flows/:id
 *   POST   /message-flows/:id/audience       { audience?, enroll? } → who matches now (and enrol them)
 *   POST   /message-flows/:id/test           { stepId } → that step to the signed-in admin
 *   GET    /message-flows/:id/runs           ?status=
 *   POST   /message-flows/runs/:runId/cancel
 */
const missing = (e: any) => e && /message_flow/.test(e.message ?? '');
const snap = (row: any) => ({ name: row.name, description: row.description, status: row.status, trigger: row.trigger, audience: row.audience, steps: row.steps, options: row.options });
/** Another switched-on flow already replacing the same built-in alert? */
async function takeoverClash(id: string, f: FlowBody) {
  if (!f.options.replacesBuiltIn || f.trigger.type !== 'event') return null;
  const { data } = await db.from('message_flows').select('id, name, trigger, options').eq('status', 'active').neq('id', id);
  return (data ?? []).find((o: any) => o.options?.replacesBuiltIn && o.trigger?.type === 'event' && o.trigger?.event === (f.trigger as any).event) ?? null;
}
const need074 = () => badRequest('Run migration 074_message_flows.sql first');

async function counts(ids: string[]) {
  const out = new Map<string, Record<string, number>>();
  if (!ids.length) return out;
  const { data } = await db.from('message_flow_runs').select('flow_id, status').in('flow_id', ids).limit(100_000);
  for (const r of data ?? []) {
    const c = out.get(r.flow_id) ?? { active: 0, done: 0, exited: 0, failed: 0, cancelled: 0, total: 0 };
    c[r.status] = (c[r.status] ?? 0) + 1;
    c.total++;
    out.set(r.flow_id, c);
  }
  return out;
}
async function load(id: string) {
  const { data, error } = await db.from('message_flows').select('*').eq('id', id).maybeSingle();
  if (missing(error)) throw need074();
  if (!data) throw notFound('Flow not found');
  return data;
}

export function mountFlows(r: Router) {
  r.get('/message-flows/meta', async (req, res) => {
    assertFullAdmin(req, 'manage flows');
    res.json({
      events: [
        { group: 'Account', items: LIFECYCLE_EVENTS.map((e) => ({ key: e.key, label: e.label, about: e.about })) },
        ...GROUPS.filter(([g]) => ALERTS.some((a) => a.group === g)).map(([g, name]) => ({
          group: name,
          items: ALERTS.filter((a) => a.group === g).map((a) => ({ key: a.key, label: a.label, about: a.examples?.slice(0, 3).join(' · ') ?? '' })),
        })),
      ],
      fields: Object.entries(CONDITION_FIELDS).map(([key, f]) => ({ key, ...f })),
      roles: ROLES,
      variables: [
        ['{{first_name}}', 'First name'], ['{{last_name}}', 'Last name'], ['{{full_name}}', 'Full name'], ['{{email}}', 'Email'], ['{{role}}', 'Role'],
        ['{{app_url}}', 'Website / app link'], ['{{event.title}}', 'The triggering alert’s title'], ['{{event.body}}', 'The triggering alert’s text'],
        ['{{event.<detail>}}', 'Any detail of the trigger (e.g. {{event.amountKobo}})'], ['{{first_name|there}}', 'With a fallback when empty'],
      ],
      presets: PRESETS.map((p) => ({ key: p.key, name: p.name, about: p.about })),
    });
  });

  r.get('/message-flows', async (req, res) => {
    assertFullAdmin(req, 'manage flows');
    const { data, error } = await db.from('message_flows').select('id, name, description, status, trigger, steps, updated_at, activated_at, last_enrolled_at').neq('status', 'archived').order('updated_at', { ascending: false });
    if (missing(error)) return res.json({ migrated: false, flows: [] });
    if (error) throw error;
    const { data: archived } = await db.from('message_flows').select('id, name, status, trigger, steps, updated_at').eq('status', 'archived').order('updated_at', { ascending: false }).limit(50);
    const all = [...(data ?? []), ...(archived ?? [])];
    const c = await counts(all.map((f) => f.id));
    res.json({ migrated: true, flows: all.map((f) => ({ ...f, steps: (f.steps ?? []).length, stepTypes: (f.steps ?? []).map((s: any) => s.type), runs: c.get(f.id) ?? { total: 0 } })) });
  });

  r.post('/message-flows', async (req, res) => {
    assertFullAdmin(req, 'manage flows');
    const b = z.object({ preset: z.string().max(40).optional(), name: z.string().trim().max(120).optional() }).parse(req.body);
    const preset = PRESETS.find((p) => p.key === (b.preset ?? 'blank_message'));
    if (!preset) throw badRequest('Unknown starter');
    const flow: FlowBody = { ...preset.flow, name: b.name || preset.flow.name };
    const { data, error } = await db.from('message_flows').insert({ ...flow, status: 'draft', created_by: req.user.id, updated_by: req.user.id }).select('id').single();
    if (missing(error)) throw need074();
    if (error) throw error;
    await audit(req, 'flows.create', 'message_flow', data.id, { name: flow.name, preset: preset.key });
    res.status(201).json({ id: data.id });
  });

  r.get('/message-flows/:id', async (req, res) => {
    assertFullAdmin(req, 'manage flows');
    const row = await load(uuid.parse(req.params.id));
    const [c, ev] = await Promise.all([
      counts([row.id]),
      db.from('message_flow_events').select('id, run_id, user_id, step_id, action, status, detail, created_at').eq('flow_id', row.id).order('id', { ascending: false }).limit(60),
    ]);
    const perStep: Record<string, Record<string, number>> = {};
    const { data: stepRows } = await db.from('message_flow_events').select('step_id, status').eq('flow_id', row.id).not('step_id', 'is', null).gte('created_at', new Date(Date.now() - 30 * 864e5).toISOString()).limit(50_000);
    for (const e of stepRows ?? []) {
      const s = (perStep[e.step_id] ??= {});
      s[e.status] = (s[e.status] ?? 0) + 1;
    }
    const { data: waiting } = await db.from('message_flow_runs').select('step_id').eq('flow_id', row.id).eq('status', 'active').limit(50_000);
    for (const w of waiting ?? []) if (w.step_id) { const s = (perStep[w.step_id] ??= {}); s.waiting = (s.waiting ?? 0) + 1; }
    const parsed = parseFlow(row);
    res.json({ flow: row, runs: c.get(row.id) ?? { total: 0 }, perStep, events: ev.data ?? [], problems: parsed ? activationProblems(parsed) : ['The saved flow is not valid; open and save it again'] });
  });

  r.put('/message-flows/:id', async (req, res) => {
    assertFullAdmin(req, 'manage flows');
    const row = await load(uuid.parse(req.params.id));
    const body = flowBodySchema.parse(req.body);
    if (row.status === 'active') {
      const problems = activationProblems(body);
      if (problems.length) throw badRequest(`This flow is on, so it must stay complete: ${problems[0]}`);
    }
    if (row.status === 'active') {
      const clash = await takeoverClash(row.id, body);
      if (clash) throw badRequest(`“${clash.name}” already replaces this alert. Turn that one off first.`);
    }
    const { error } = await db.from('message_flows').update({ ...body, updated_by: req.user.id, updated_at: new Date().toISOString() }).eq('id', row.id);
    if (error) throw error;
    await saveVersion(`flow:${row.id}`, 'edited', snap(row), req.user.id);
    await refreshFlows();
    await audit(req, 'flows.update', 'message_flow', row.id, { name: body.name, status: row.status, steps: body.steps.length });
    res.json({ ok: true, problems: activationProblems(body) });
  });

  r.post('/message-flows/:id/status', async (req, res) => {
    assertFullAdmin(req, 'manage flows');
    const row = await load(uuid.parse(req.params.id));
    const { status } = z.object({ status: z.enum(['active', 'paused', 'draft', 'archived']) }).parse(req.body);
    if (status === 'active') {
      const f = parseFlow(row);
      const problems = f ? activationProblems(f) : ['The saved flow is not valid'];
      if (problems.length) throw badRequest(problems.join(' · '));
      const clash = await takeoverClash(row.id, f!);
      if (clash) throw badRequest(`“${clash.name}” already replaces this alert. Turn that one off first.`);
    }
    await saveVersion(`flow:${row.id}`, `status: ${row.status} → ${status}`, snap(row), req.user.id);
    const now = new Date().toISOString();
    await db.from('message_flows').update({ status, updated_by: req.user.id, updated_at: now, ...(status === 'active' && !row.activated_at ? { activated_at: now } : {}) }).eq('id', row.id);
    // Off / archived: people part-way through stop here. Paused: they wait and carry on when it's back on.
    if (status === 'draft' || status === 'archived')
      await db.from('message_flow_runs').update({ status: 'cancelled', exit_reason: `flow ${status === 'draft' ? 'switched off' : 'archived'}`, finished_at: now, updated_at: now }).eq('flow_id', row.id).eq('status', 'active');
    await refreshFlows();
    await audit(req, `flows.${status}`, 'message_flow', row.id, { name: row.name });
    res.json({ status });
  });

  r.post('/message-flows/:id/duplicate', async (req, res) => {
    assertFullAdmin(req, 'manage flows');
    const row = await load(uuid.parse(req.params.id));
    const { data, error } = await db.from('message_flows').insert({
      name: `${row.name} (copy)`.slice(0, 120), description: row.description, trigger: row.trigger, audience: row.audience, steps: row.steps, options: row.options,
      status: 'draft', created_by: req.user.id, updated_by: req.user.id,
    }).select('id').single();
    if (error) throw error;
    await audit(req, 'flows.duplicate', 'message_flow', data.id, { from: row.id });
    res.status(201).json({ id: data.id });
  });

  r.delete('/message-flows/:id', async (req, res) => {
    assertFullAdmin(req, 'manage flows');
    const row = await load(uuid.parse(req.params.id));
    if (row.status === 'active') throw badRequest('Switch the flow off before deleting it');
    await saveVersion(`flow:${row.id}`, 'deleted', { ...snap(row), status: 'draft' }, req.user.id);
    await db.from('message_flows').delete().eq('id', row.id);
    await refreshFlows();
    await audit(req, 'flows.delete', 'message_flow', row.id, { name: row.name });
    res.status(204).end();
  });

  r.post('/message-flows/:id/audience', async (req, res) => {
    assertFullAdmin(req, 'manage flows');
    const row = await load(uuid.parse(req.params.id));
    const b = z.object({ audience: groupSchema.optional(), enroll: z.boolean().default(false) }).parse(req.body);
    const f = parseFlow(row);
    if (!f) throw badRequest('Save the flow first');
    if (b.enroll) {
      if (row.status !== 'active') throw badRequest('Switch the flow on first');
      const out = await enrollAudience(f);
      await audit(req, 'flows.enroll', 'message_flow', row.id, { enrolled: out.enrolled });
      return res.json(out);
    }
    res.json(await enrollAudience({ ...f, audience: b.audience ?? f.audience, options: { ...f.options, maxPerRun: Math.min(f.options.maxPerRun, 20_000) } }, { dryRun: true }));
  });

  r.post('/message-flows/:id/test', async (req, res) => {
    assertFullAdmin(req, 'manage flows');
    const row = await load(uuid.parse(req.params.id));
    const b = z.object({ stepId: z.string().max(24), step: z.unknown().optional() }).parse(req.body);
    const f = parseFlow({ ...row, ...(b.step ? { steps: [b.step] } : {}) });
    const step = f?.steps.find((s) => s.id === b.stepId);
    if (!f || !step || step.type !== 'send') throw badRequest('Pick a send step to test');
    const me = await loadPerson(req.user.id);
    if (!me) throw badRequest('Your profile could not be loaded');
    const sent = await deliver(f, step, me, { event: { title: 'Sample alert title', body: 'Sample alert text', amountKobo: 15_000_000 }, eventName: 'test', startedAt: new Date().toISOString() }, true);
    res.json({ sent });
  });

  r.get('/message-flows/:id/history', async (req, res) => {
    assertFullAdmin(req, 'manage flows');
    res.json(await listVersions(`flow:${uuid.parse(req.params.id)}`));
  });

  r.get('/message-flows/:id/runs', async (req, res) => {
    assertFullAdmin(req, 'manage flows');
    const id = uuid.parse(req.params.id);
    const { status } = z.object({ status: z.enum(['active', 'done', 'exited', 'failed', 'cancelled']).optional() }).parse(req.query);
    let q = db.from('message_flow_runs').select('id, user_id, step_id, status, next_at, exit_reason, started_at, finished_at, user:profiles!message_flow_runs_user_id_fkey(first_name, last_name, email, role)').eq('flow_id', id).order('started_at', { ascending: false }).limit(200);
    if (status) q = q.eq('status', status);
    const { data, error } = await q;
    if (error) throw error;
    res.json({ runs: data ?? [] });
  });

  r.post('/message-flows/runs/:runId/cancel', async (req, res) => {
    assertFullAdmin(req, 'manage flows');
    const id = uuid.parse(req.params.runId);
    const now = new Date().toISOString();
    await db.from('message_flow_runs').update({ status: 'cancelled', exit_reason: 'stopped by staff', finished_at: now, updated_at: now }).eq('id', id).eq('status', 'active');
    await audit(req, 'flows.run_cancel', 'message_flow_run', id, {});
    res.status(204).end();
  });
}
