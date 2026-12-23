import type { Router } from 'express';
import { z } from 'zod';
import { db } from '../../lib/supabase';
import { badRequest, notFound } from '../../lib/errors';
import { emailEnabled, escapeHtml, sendEmail } from '../../lib/email';
import { whatsappReady } from '../../lib/whatsapp';
import { CATALOGUE, GROUPS, fill, globalSetting, messageDef, refreshSettings, settings, type Channel } from '../../lib/messageControl';
import { cleanDesign, layout, merge, render, textToHtml } from '../../services/mailing';
import { assertFullAdmin } from './access';
import { audit } from './shared';
import { saveVersion } from '../../services/messageVersions';

/**
 * Console → Automatic messages (migration 073): every alert, email and staff alert the platform sends on its own,
 * with on/off, wording, channels, a test send and the delivery log. Full admins only (not in the manager allow-list).
 *   GET    /automatic-messages                 catalogue + settings + 7-day counts
 *   PUT    /automatic-messages/_global         { emailPaused, smsPaused, alertEmails, opsCooldownMin }
 *   PUT    /automatic-messages/:key            { enabled?, channels?, subject?, body? }
 *   DELETE /automatic-messages/:key            back to the built-in behaviour
 *   POST   /automatic-messages/:key/test       sends a sample to the signed-in admin
 *   GET    /automatic-messages/log             ?key=&channel=&status=&q=&before=
 */
const KEY = z.string().regex(/^(alert|email|ops)\.[a-z0-9_]{1,60}$/);
const CHANNELS: Channel[] = ['inApp', 'push', 'email', 'sms', 'whatsapp'];
const notMigrated = (e: any) => e && /message_(settings|log)/.test(e.message ?? '');

export function mountMessages(r: Router) {
  r.get('/automatic-messages', async (req, res) => {
    assertFullAdmin(req, 'manage automatic messages');
    await refreshSettings();
    const s = await settings();
    const since = new Date(Date.now() - 7 * 864e5).toISOString();
    const { data: log } = await db.from('message_log').select('key, status').gte('created_at', since).limit(50000);
    const stats = new Map<string, { sent: number; failed: number; skipped: number }>();
    for (const l of log ?? []) {
      const t = stats.get(l.key) ?? { sent: 0, failed: 0, skipped: 0 };
      t[l.status as 'sent']++;
      stats.set(l.key, t);
    }
    res.json({
      migrated: s.ok,
      ready: { email: emailEnabled(), whatsapp: whatsappReady() },
      global: await globalSetting(),
      groups: GROUPS.map(([key, name]) => ({ key, name })),
      messages: CATALOGUE.map((m) => {
        const row = s.rows.get(m.key);
        return { ...m, setting: row ? { enabled: row.enabled, channels: row.channels ?? {}, subject: row.subject, body: row.body, emailHtml: row.meta?.emailHtml ?? null, intro: row.meta?.intro ?? null, outro: row.meta?.outro ?? null, deleted: row.meta?.deleted === true, updatedAt: row.updated_at } : null,
          stats: stats.get(m.key) ?? { sent: 0, failed: 0, skipped: 0 } };
      }),
      otherStats: stats.get('email.other') ?? { sent: 0, failed: 0, skipped: 0 },
    });
  });

  // ── House email design: under every automatic email (and campaigns, unless they set their own) ──
  r.get('/automatic-messages/design', async (req, res) => {
    assertFullAdmin(req, 'manage automatic messages');
    res.json({ design: cleanDesign((await settings()).rows.get('_global')?.meta?.design ?? {}) });
  });
  r.put('/automatic-messages/design', async (req, res) => {
    assertFullAdmin(req, 'manage automatic messages');
    const design = cleanDesign(z.object({ design: z.record(z.string(), z.unknown()) }).parse(req.body).design);
    delete (design as any).kind;
    const prevRow = (await settings()).rows.get('_global');
    const prev = prevRow?.meta ?? {};
    await saveVersion('setting:_global', 'email design', prevRow ?? null, req.user.id);
    const { error } = await db.from('message_settings').upsert({ key: '_global', enabled: true, meta: { ...prev, design }, updated_by: req.user.id, updated_at: new Date().toISOString() });
    if (notMigrated(error)) throw badRequest('Run migration 073_message_controls.sql first');
    if (error) throw error;
    await refreshSettings();
    await audit(req, 'messages.design', 'message_setting', null, design);
    res.json({ design });
  });
  /** Preview: a sample alert email, or the given HTML, with a design (unsaved) or the saved one. */
  r.post('/automatic-messages/preview', async (req, res) => {
    assertFullAdmin(req, 'manage automatic messages');
    const b = z.object({ design: z.record(z.string(), z.unknown()).optional(), html: z.string().max(100_000).optional(), title: z.string().max(200).optional(), body: z.string().max(2000).optional(), intro: z.string().max(4000).optional(), outro: z.string().max(4000).optional() }).parse(req.body);
    const house = b.design ? cleanDesign(b.design) : undefined;
    const title = b.title || 'Payment received';
    const body = b.body || '₦250,000 rent for Flat 3, 12 Admiralty Way was paid. Your receipt is in the app.';
    const sample = { email: 'ada@example.com', first_name: 'Ada', last_name: 'Okafor', attributes: {}, token: 'preview' };
    if (b.html?.trim()) {
      const html = b.html.replace(/\{\{\s*title\s*\}\}/gi, escapeHtml(title)).replace(/\{\{\s*body\s*\}\}/gi, escapeHtml(body).replace(/\n/g, '<br>'));
      return res.json(render({ subject: title, kind: 'service', track: false, html }, sample));
    }
    const part = (t?: string) => (t?.trim() ? merge(textToHtml(t), { subject: title }) : '');
    const inner = `${part(b.intro)}<p style="margin:0 0 12px">Hi Ada,</p><p style="margin:0 0 8px;font-size:17px;font-weight:bold">${escapeHtml(title)}</p><p style="margin:0 0 16px">${escapeHtml(body)}</p><p style="margin:0;font-size:12px;color:#6b7280">You get these emails because Email alerts are on in Settings → Notifications in the RentCreeb app.</p>${part(b.outro)}`;
    res.json({ subject: title, html: layout(inner, { kind: 'service', preheader: body.slice(0, 90), ...(house ? { house } : {}) }) });
  });

  r.put('/automatic-messages/_global', async (req, res) => {
    assertFullAdmin(req, 'manage automatic messages');
    const b = z.object({
      emailPaused: z.boolean(), smsPaused: z.boolean(),
      alertEmails: z.array(z.string().trim().toLowerCase().email().max(200)).max(10),
      opsCooldownMin: z.number().int().min(5).max(1440),
    }).parse(req.body);
    const prevRow = (await settings()).rows.get('_global');
    const prev = prevRow?.meta ?? {};
    await saveVersion('setting:_global', 'global settings', prevRow ?? null, req.user.id);
    const { error } = await db.from('message_settings').upsert({ key: '_global', enabled: true, meta: { ...prev, ...b }, updated_by: req.user.id, updated_at: new Date().toISOString() });
    if (notMigrated(error)) throw badRequest('Run migration 073_message_controls.sql first');
    if (error) throw error;
    await refreshSettings();
    await audit(req, 'messages.global', 'message_setting', null, b);
    res.json({ global: await globalSetting() });
  });

  r.put('/automatic-messages/:key', async (req, res) => {
    assertFullAdmin(req, 'manage automatic messages');
    const key = KEY.parse(req.params.key);
    const def = messageDef(key);
    if (!def) throw notFound('Unknown message');
    const b = z.object({
      enabled: z.boolean().optional(),
      channels: z.record(z.enum(CHANNELS as [Channel, ...Channel[]]), z.boolean()).optional(),
      subject: z.string().trim().max(200).nullable().optional(),
      body: z.string().trim().max(2000).nullable().optional(),
      /** App alerts: the whole email, with {{title}} / {{body}} for the real details. */
      emailHtml: z.string().max(100_000).nullable().optional(),
      /** Emails: text above and below the built-in content. */
      intro: z.string().max(4000).nullable().optional(),
      outro: z.string().max(4000).nullable().optional(),
    }).parse(req.body);
    if (def.kind !== 'alert' && b.emailHtml) throw badRequest('Only app alerts take a full email template');
    if (def.kind !== 'email' && (b.intro || b.outro)) throw badRequest('Only emails take text above and below');
    if (def.required && b.enabled === false) throw badRequest('This message keeps accounts safe and can’t be switched off. You can change its wording.');
    if (def.required && def.kind === 'alert' && b.channels) throw badRequest('Security alerts always use every channel the person has.');
    if (def.kind !== 'alert' && (b.channels || b.body)) throw badRequest('Only app alerts have channels and body text');
    if (def.kind === 'ops' && b.subject) throw badRequest('Staff alerts can only be switched on or off');
    const cur = (await settings()).rows.get(key);
    const row = {
      key, updated_by: req.user.id, updated_at: new Date().toISOString(),
      enabled: b.enabled ?? cur?.enabled ?? true,
      channels: b.channels ?? cur?.channels ?? {},
      subject: b.subject === undefined ? cur?.subject ?? null : b.subject || null,
      body: b.body === undefined ? cur?.body ?? null : b.body || null,
      meta: {
        ...(cur?.meta ?? {}),
        ...(b.emailHtml !== undefined ? { emailHtml: b.emailHtml?.trim() || null } : {}),
        ...(b.intro !== undefined ? { intro: b.intro?.trim() || null } : {}),
        ...(b.outro !== undefined ? { outro: b.outro?.trim() || null } : {}),
        ...(b.enabled === true ? { deleted: false } : {}),
      },
    };
    await saveVersion(`setting:${key}`, 'edited', cur ?? null, req.user.id);
    const { error } = await db.from('message_settings').upsert(row);
    if (notMigrated(error)) throw badRequest('Run migration 073_message_controls.sql first');
    if (error) throw error;
    await refreshSettings();
    await audit(req, 'messages.update', 'message_setting', null, { key, enabled: row.enabled, channels: row.channels, subject: row.subject, body: row.body ? `${row.body.slice(0, 80)}…` : null });
    res.json({ setting: row });
  });

  r.delete('/automatic-messages/:key', async (req, res) => {
    assertFullAdmin(req, 'manage automatic messages');
    const key = KEY.parse(req.params.key);
    await saveVersion(`setting:${key}`, 'reset to built-in', (await settings()).rows.get(key) ?? null, req.user.id);
    await db.from('message_settings').delete().eq('key', key);
    await refreshSettings();
    await audit(req, 'messages.reset', 'message_setting', null, { key });
    res.status(204).end();
  });

  /** A sample to the admin's own inbox, with the current wording. Bypasses the on/off switch on purpose. */
  r.post('/automatic-messages/:key/test', async (req, res) => {
    assertFullAdmin(req, 'manage automatic messages');
    const key = KEY.parse(req.params.key);
    const def = messageDef(key);
    if (!def) throw notFound('Unknown message');
    if (!req.user.email) throw badRequest('Your admin account has no email address');
    if (!emailEnabled()) throw badRequest('Email isn’t set up on the server (RESEND_API_KEY)');
    const row = (await settings()).rows.get(key);
    let title = def.examples?.[0]?.replace(/…/g, 'Sample') || def.label;
    let body = `This is a test of “${def.label}”. Real messages fill in the details. Sent when: ${def.trigger}.`;
    if (def.kind === 'alert') {
      if (row?.subject) title = fill(row.subject, { title, body }) || title;
      if (row?.body) body = fill(row.body, { title, body }) || body;
    } else if (def.kind === 'email' && row?.subject) title = fill(row.subject, { subject: def.label }) || title;
    const inner = `<p style="margin:0 0 8px;font-size:17px;font-weight:bold">${escapeHtml(title)}</p><p style="margin:0">${escapeHtml(body).replace(/\n/g, '<br>')}</p>`;
    const html = def.kind === 'alert' && row?.meta?.emailHtml
      ? render({ subject: title, kind: 'service', track: false, html: row.meta.emailHtml.replace(/\{\{\s*title\s*\}\}/gi, escapeHtml(title)).replace(/\{\{\s*body\s*\}\}/gi, escapeHtml(body)) },
        { email: req.user.email, first_name: req.user.first_name ?? null, last_name: null, attributes: {}, token: 'service' }).html
      : layout(inner, { kind: 'service', preheader: body.slice(0, 90) });
    // The key routes it through the same intro / sign-off as the real email (the on/off switch is bypassed: email.* test).
    const ok = await sendEmail(req.user.email, `[Test] ${title}`, html, def.kind === 'email' ? { key: def.key } : {});
    if (!ok) throw badRequest('The email provider didn’t accept the test');
    res.json({ sentTo: req.user.email });
  });

  r.get('/automatic-messages/log', async (req, res) => {
    assertFullAdmin(req, 'manage automatic messages');
    const q = z.object({
      key: z.string().max(80).optional(), channel: z.enum(['email', 'sms', 'whatsapp']).optional(), status: z.enum(['sent', 'failed', 'skipped']).optional(),
      q: z.string().trim().max(100).optional(), before: z.coerce.number().int().positive().optional(),
    }).parse(req.query);
    let sel = db.from('message_log').select('id, key, channel, recipient, subject, status, reason, created_at').order('id', { ascending: false }).limit(100);
    if (q.key) sel = sel.eq('key', q.key);
    if (q.channel) sel = sel.eq('channel', q.channel);
    if (q.status) sel = sel.eq('status', q.status);
    if (q.before) sel = sel.lt('id', q.before);
    if (q.q) sel = sel.or(`recipient.ilike.%${q.q.replace(/[%,()*]/g, '')}%,subject.ilike.%${q.q.replace(/[%,()*]/g, '')}%`);
    const { data, error } = await sel;
    if (notMigrated(error)) return res.json({ rows: [], migrated: false });
    if (error) throw error;
    res.json({ rows: (data ?? []).map((r: any) => ({ ...r, label: messageDef(r.key)?.label ?? r.key })), migrated: true });
  });
}
