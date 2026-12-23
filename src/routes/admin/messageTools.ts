import type { Router } from 'express';
import { z } from 'zod';
import { db } from '../../lib/supabase';
import { badRequest, notFound } from '../../lib/errors';
import { CATALOGUE, messageDef, refreshSettings, settings, type Channel, type MessageSetting } from '../../lib/messageControl';
import { builtInChannels } from '../../services/notify';
import { flowBodySchema, activationProblems, type FlowBody } from '../../services/flows/schema';
import { refreshFlows } from '../../services/flows/engine';
import { getVersion, listVersions, saveVersion } from '../../services/messageVersions';
import { assertFullAdmin } from './access';
import { audit } from './shared';

/**
 * Console → Messages & alerts, the "full control" tools on top of routes/admin/messages.ts:
 *   POST /automatic-messages/bulk                 { keys, action: on|off|delete|restore|reset|channels, channels? }
 *   POST /automatic-messages/:key/remove          delete a built-in message (it stops; restorable)
 *   POST /automatic-messages/:key/restore         bring a deleted one back
 *   POST /automatic-messages/:key/customize       hand an app alert to a new flow (draft) that replaces it when on
 *   GET  /automatic-messages/:key/history         every change, newest first
 *   POST /message-history/:id/restore             put the state before that change back (messages and flows)
 *   GET  /automatic-messages/export               all message settings + flows as JSON
 *   POST /automatic-messages/import               { data } settings are applied, flows are added as drafts
 * Full admins only. Sign-in / security messages can never be switched off or deleted.
 */
const KEY = z.string().regex(/^(alert|email|ops)\.[a-z0-9_]{1,60}$/);
const CHANNELS: Channel[] = ['inApp', 'push', 'email', 'sms', 'whatsapp'];
const now = () => new Date().toISOString();
const snapSetting = (row?: MessageSetting) => (row ? { key: row.key, enabled: row.enabled, channels: row.channels ?? {}, subject: row.subject, body: row.body, meta: row.meta ?? {} } : null);
const snapFlow = (row: any) => ({ name: row.name, description: row.description, status: row.status, trigger: row.trigger, audience: row.audience, steps: row.steps, options: row.options });
const toEvent = (t: string | null | undefined) => (t ?? '').replace(/\{\{\s*title\s*\}\}/gi, '{{event.title}}').replace(/\{\{\s*body\s*\}\}/gi, '{{event.body}}');

/** Writes one message's setting (null = back to built-in) and records the state it replaced. */
async function writeSetting(key: string, next: Omit<MessageSetting, 'key' | 'updated_at'> | null, action: string, by: string) {
  const cur = (await settings()).rows.get(key);
  await saveVersion(`setting:${key}`, action, snapSetting(cur), by);
  if (next === null) await db.from('message_settings').delete().eq('key', key);
  else {
    const { error } = await db.from('message_settings').upsert({ key, ...next, updated_by: by, updated_at: now() });
    if (error) throw /message_settings/.test(error.message) ? badRequest('Run migration 073_message_controls.sql first') : error;
  }
}

function bulkChange(key: string, action: string, cur: MessageSetting | undefined, channels?: Partial<Record<Channel, boolean>>): Omit<MessageSetting, 'key' | 'updated_at'> | null | string {
  const def = messageDef(key);
  if (!def) return 'unknown message';
  const base = { enabled: cur?.enabled ?? true, channels: cur?.channels ?? {}, subject: cur?.subject ?? null, body: cur?.body ?? null, meta: { ...(cur?.meta ?? {}) } };
  switch (action) {
    case 'on': return { ...base, enabled: true, meta: { ...base.meta, deleted: false } };
    case 'off': return def.required ? 'can’t be switched off' : { ...base, enabled: false };
    case 'delete': return def.required ? 'can’t be deleted' : { ...base, enabled: false, meta: { ...base.meta, deleted: true } };
    case 'restore': return { ...base, enabled: true, meta: { ...base.meta, deleted: false } };
    case 'reset': return null;
    case 'channels':
      if (def.kind !== 'alert') return 'only app alerts have channels';
      if (def.required) return 'security alerts use every channel';
      return { ...base, channels: { ...base.channels, ...channels } };
    default: return 'unknown action';
  }
}

export function mountMessageTools(r: Router) {
  r.get('/automatic-messages/export', async (req, res) => {
    assertFullAdmin(req, 'manage automatic messages');
    const s = await settings();
    const { data: flows } = await db.from('message_flows').select('*').neq('status', 'archived').order('created_at');
    await audit(req, 'messages.export', 'message_setting', null, { settings: s.rows.size, flows: flows?.length ?? 0 });
    res.json({
      format: 'rentcreeb-messages', version: 1, exportedAt: now(),
      settings: [...s.rows.values()].map(snapSetting),
      flows: (flows ?? []).map((f: any) => ({ ...snapFlow(f), status: 'draft' })),
    });
  });

  r.post('/automatic-messages/import', async (req, res) => {
    assertFullAdmin(req, 'manage automatic messages');
    const { data } = z.object({
      data: z.object({
        format: z.literal('rentcreeb-messages'),
        settings: z.array(z.object({ key: z.string(), enabled: z.boolean(), channels: z.record(z.string(), z.boolean()).default({}), subject: z.string().max(200).nullable(), body: z.string().max(2000).nullable(), meta: z.record(z.string(), z.unknown()).default({}) }).nullable()).max(500).default([]),
        flows: z.array(z.unknown()).max(200).default([]),
      }),
    }).parse(req.body);
    let applied = 0, created = 0;
    const skipped: string[] = [];
    for (const s of data.settings) {
      if (!s) continue;
      if (s.key !== '_global' && !(KEY.safeParse(s.key).success && messageDef(s.key))) { skipped.push(`${s.key}: unknown message`); continue; }
      const def = messageDef(s.key);
      const channels = Object.fromEntries(Object.entries(s.channels).filter(([c]) => CHANNELS.includes(c as Channel)));
      const enabled = def?.required ? true : s.enabled;
      const meta = def?.required ? { ...s.meta, deleted: false } : s.meta;
      await writeSetting(s.key, { enabled, channels: def?.required && def.kind === 'alert' ? {} : channels, subject: s.subject, body: s.body, meta }, 'imported', req.user.id);
      applied++;
    }
    for (const raw of data.flows) {
      const p = flowBodySchema.safeParse(raw);
      if (!p.success) { skipped.push(`flow “${(raw as any)?.name ?? '?'}”: ${p.error.issues[0]?.message ?? 'invalid'}`); continue; }
      const { data: row, error } = await db.from('message_flows').insert({ ...p.data, status: 'draft', created_by: req.user.id, updated_by: req.user.id }).select('id').single();
      if (error) { skipped.push(`flow “${p.data.name}”: ${/message_flows/.test(error.message) ? 'run migration 074 first' : 'not saved'}`); continue; }
      await saveVersion(`flow:${row.id}`, 'imported', null, req.user.id);
      created++;
    }
    await refreshSettings();
    await refreshFlows();
    await audit(req, 'messages.import', 'message_setting', null, { applied, created, skipped: skipped.length });
    res.json({ applied, created, skipped });
  });

  r.post('/automatic-messages/bulk', async (req, res) => {
    assertFullAdmin(req, 'manage automatic messages');
    const b = z.object({
      keys: z.array(KEY).min(1).max(300),
      action: z.enum(['on', 'off', 'delete', 'restore', 'reset', 'channels']),
      channels: z.record(z.enum(CHANNELS as [Channel, ...Channel[]]), z.boolean()).optional(),
    }).parse(req.body);
    if (b.action === 'channels' && !b.channels) throw badRequest('Choose the channels');
    const rows = (await settings()).rows;
    let changed = 0;
    const skipped: { key: string; reason: string }[] = [];
    for (const key of [...new Set(b.keys)]) {
      const next = bulkChange(key, b.action, rows.get(key), b.channels);
      if (typeof next === 'string') { skipped.push({ key, reason: next }); continue; }
      if (next === null && !rows.get(key)) continue;
      await writeSetting(key, next, `bulk ${b.action}`, req.user.id);
      changed++;
    }
    await refreshSettings();
    await audit(req, `messages.bulk_${b.action}`, 'message_setting', null, { keys: b.keys.length, changed, skipped: skipped.length, channels: b.channels });
    res.json({ changed, skipped });
  });

  for (const [path, action] of [['remove', 'delete'], ['restore', 'restore']] as const)
    r.post(`/automatic-messages/:key/${path}`, async (req, res) => {
      assertFullAdmin(req, 'manage automatic messages');
      const key = KEY.parse(req.params.key);
      const next = bulkChange(key, action, (await settings()).rows.get(key));
      if (typeof next === 'string') throw badRequest(`This message ${next}`);
      await writeSetting(key, next, action === 'delete' ? 'deleted' : 'restored', req.user.id);
      await refreshSettings();
      await audit(req, `messages.${action}`, 'message_setting', null, { key });
      res.json({ ok: true });
    });

  r.post('/automatic-messages/:key/customize', async (req, res) => {
    assertFullAdmin(req, 'manage automatic messages');
    const key = KEY.parse(req.params.key);
    const def = messageDef(key);
    if (!def || def.kind !== 'alert') throw badRequest('Only app alerts can be turned into a flow');
    if (def.required) throw badRequest('Security alerts can’t be replaced');
    const type = key.slice(6);
    const cur = (await settings()).rows.get(key);
    const base = builtInChannels(type);
    const channels = Object.fromEntries(CHANNELS.map((c) => [c, cur?.channels?.[c] ?? base[c]])) as Record<Channel, boolean>;
    const html = cur?.meta?.emailHtml ? toEvent(cur.meta.emailHtml) : '';
    const body: FlowBody = flowBodySchema.parse({
      name: `${def.label} (custom)`.slice(0, 120),
      description: `Replaces the built-in “${def.label}” alert while switched on. Turn it off to go back to the built-in one.`,
      trigger: { type: 'event', event: key },
      audience: { match: 'all', conditions: [] },
      steps: [{
        id: 'send_1', type: 'send', kind: 'service', asTrigger: true, channels,
        title: toEvent(cur?.subject) || '{{event.title}}', body: toEvent(cur?.body) || '{{event.body}}',
        ...(html ? { email: { subject: toEvent(cur?.subject) || '{{event.title}}', html } } : {}),
      }],
      options: { reentry: 'always', quietHours: null, replacesBuiltIn: true },
    });
    const { data: row, error } = await db.from('message_flows').insert({ ...body, status: 'draft', created_by: req.user.id, updated_by: req.user.id }).select('id').single();
    if (error) throw /message_flows/.test(error.message) ? badRequest('Run migration 074_message_flows.sql first') : error;
    await saveVersion(`flow:${row.id}`, `created from ${key}`, null, req.user.id);
    await refreshFlows();
    await audit(req, 'messages.customize', 'message_flow', row.id, { key });
    res.status(201).json({ id: row.id });
  });

  r.get('/automatic-messages/:key/history', async (req, res) => {
    assertFullAdmin(req, 'manage automatic messages');
    res.json(await listVersions(`setting:${KEY.or(z.literal('_global')).parse(req.params.key)}`));
  });

  r.post('/message-history/:id/restore', async (req, res) => {
    assertFullAdmin(req, 'manage automatic messages');
    const v = await getVersion(z.coerce.number().int().positive().parse(req.params.id));
    if (!v) throw notFound('That change is no longer in the history');
    if (v.target.startsWith('setting:')) {
      const key = v.target.slice(8);
      const def = messageDef(key);
      const snap = v.snapshot as MessageSetting | null;
      const next = snap ? { enabled: def?.required ? true : snap.enabled, channels: snap.channels ?? {}, subject: snap.subject ?? null, body: snap.body ?? null, meta: snap.meta ?? {} } : null;
      await writeSetting(key, next, `undo #${v.id}`, req.user.id);
      await refreshSettings();
      await audit(req, 'messages.undo', 'message_setting', null, { key, version: v.id });
      return res.json({ ok: true, target: v.target });
    }
    const id = v.target.slice(5);
    const { data: cur } = await db.from('message_flows').select('*').eq('id', id).maybeSingle();
    if (!v.snapshot) {
      // The change created the flow: undoing it removes the flow (only when it is not on).
      if (!cur) return res.json({ ok: true, target: v.target });
      if (cur.status === 'active') throw badRequest('Turn the flow off before undoing its creation');
      await saveVersion(`flow:${id}`, `undo #${v.id} (removed)`, { ...snapFlow(cur), status: 'draft' }, req.user.id);
      await db.from('message_flows').delete().eq('id', id);
    } else {
      const body = flowBodySchema.parse(v.snapshot);
      if (cur) {
        if (cur.status === 'active' && activationProblems(body).length) throw badRequest('That version is incomplete. Turn the flow off first, then undo.');
        await saveVersion(`flow:${id}`, `undo #${v.id}`, snapFlow(cur), req.user.id);
        await db.from('message_flows').update({ ...body, updated_by: req.user.id, updated_at: now() }).eq('id', id);
      } else {
        await db.from('message_flows').insert({ id, ...body, status: 'draft', created_by: req.user.id, updated_by: req.user.id });
        await saveVersion(`flow:${id}`, `undo #${v.id} (brought back)`, null, req.user.id);
      }
    }
    await refreshFlows();
    await audit(req, 'messages.undo', 'message_flow', id, { version: v.id });
    res.json({ ok: true, target: v.target, flowId: id });
  });

  // Which flows are started by / replace each built-in alert (for the Automatic messages list).
  r.get('/automatic-messages/flow-links', async (req, res) => {
    assertFullAdmin(req, 'manage automatic messages');
    const { data, error } = await db.from('message_flows').select('id, name, status, trigger, options').neq('status', 'archived');
    const links: Record<string, { id: string; name: string; status: string; replaces: boolean }[]> = {};
    for (const f of error ? [] : data ?? []) {
      const ev = (f as any).trigger?.type === 'event' ? String((f as any).trigger.event) : '';
      if (!ev.startsWith('alert.') || !CATALOGUE.some((m) => m.key === ev)) continue;
      (links[ev] ??= []).push({ id: f.id, name: f.name, status: f.status, replaces: !!(f as any).options?.replacesBuiltIn });
    }
    res.json({ links });
  });
}
