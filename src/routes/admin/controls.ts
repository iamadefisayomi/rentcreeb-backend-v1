import type { Router } from 'express';
import { ninProvider } from '../../lib/bytid';
import { z } from 'zod';
import { badRequest } from '../../lib/errors';
import { getSettings, setSetting, type SettingKey } from '../../services/settings';
import { FEATURES, HIDEABLE_PAGES, featureState, hiddenSitePages, isFeatureKey } from '../../services/controls';
import { audit } from './shared';
import { CHECK_KINDS, forgetPricing, getPricing, isCheckKind } from '../../services/verificationPricing';

/**
 * Control centre (dashboard → Platform → Control centre). Full admins only: not on the manager allow-list (access.ts).
 *   GET /controls                 everything, with the feature catalogue
 *   PUT /controls/features        { key, state, message? }   switch one feature
 *   PUT /controls/app             app update rules and store links
 *   PUT /controls/website         website announcement, pages, popup, contact details, social links
 *   GET/PUT /controls/verification-pricing   ninja.ng's price per check + RentCreeb's fee (users pay the sum)
 */
const VERSION = z.string().trim().regex(/^\d+(\.\d+){0,2}$/, 'Use a version like 1.2.0').nullable();
const URL_ = z.string().trim().url().refine((u) => /^https:\/\//.test(u), 'Links must start with https://').nullable();
const optUrl = URL_.optional().or(z.literal('').transform(() => null));

const cmpVersion = (a: string, b: string) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return d; }
  return 0;
};

async function save(key: SettingKey, value: unknown, adminId: string) {
  try { await setSetting(key, value, adminId); }
  catch (err: any) {
    if (/app_settings|relation|schema cache/i.test(err?.message ?? '')) throw badRequest('Apply migration 013_admin_tools.sql in Supabase to enable runtime settings', 'MIGRATION_REQUIRED');
    throw badRequest(err?.message ?? 'Could not save');
  }
}

export function mountControls(r: Router) {
  r.get('/controls', async (_req, res) => {
    const s = await getSettings(true);
    res.json({
      features: FEATURES.map((f) => ({
        key: f.key, label: f.label, group: f.group, about: f.about, killSwitch: !!f.killSwitch, sitePages: f.sitePages ?? [],
        state: featureState(s.features, f.key), message: s.features[f.key]?.message ?? null,
        changedAt: (s.features[f.key] as any)?.changedAt ?? null,
      })),
      app: s.appRelease,
      website: s.website,
      hideablePages: HIDEABLE_PAGES,
      hiddenNow: hiddenSitePages(s.features, s.website),
      maintenance: s.maintenanceMode,
    });
  });

  r.get('/controls/verification-pricing', async (_req, res) => {
    const p = await getPricing(true);
    const provider = ninProvider();
    res.json({
      markupKobo: p.markupKobo, provider: provider === 'bytid' ? 'Bytid' : 'ninja.ng',
      // With Bytid, an unsaved NIN price follows Bytid's own price list automatically.
      automatic: provider === 'bytid' && !p.saved?.nin,
      checks: (Object.keys(CHECK_KINDS) as (keyof typeof CHECK_KINDS)[]).map((k) => ({
        kind: k, label: CHECK_KINDS[k].label, providerKobo: p.costs[k], totalKobo: p.costs[k] == null ? null : p.costs[k]! + p.markupKobo,
        live: k === 'nin', // only NIN checks run through ninja.ng today; BVN and CAC use the same pricing when added
      })),
    });
  });

  // Naira in, kobo stored. A ninja.ng price of null = that check is not offered.
  r.put('/controls/verification-pricing', async (req, res) => {
    const naira = z.coerce.number().min(0).max(1_000_000);
    const b = z.object({ markup: naira.optional(), costs: z.record(z.string(), naira.nullable()).optional() }).parse(req.body ?? {});
    const cur = await getPricing(true);
    const next = { markupKobo: b.markup != null ? Math.round(b.markup * 100) : cur.markupKobo, costs: { ...cur.costs } };
    for (const [k, v] of Object.entries(b.costs ?? {})) {
      if (!isCheckKind(k)) throw badRequest(`Unknown check: ${k}`);
      next.costs[k] = v == null ? null : Math.round(v * 100);
    }
    await save('verification_pricing', next, req.user.id);
    forgetPricing();
    await audit(req, 'controls.verification_pricing', 'app_settings', 'verification_pricing', { before: cur, after: next });
    res.json({ ok: true });
  });

  r.put('/controls/features', async (req, res) => {
    const b = z.object({
      key: z.string().refine(isFeatureKey, 'Unknown feature'),
      state: z.enum(['on', 'paused', 'off']),
      message: z.string().trim().max(300).nullable().optional(),
    }).parse(req.body);
    const def = FEATURES.find((f) => f.key === b.key)!;
    if (def.killSwitch && b.state === 'paused') throw badRequest(`${def.label} can only be on or off`);
    const s = await getSettings(true);
    const before = featureState(s.features, b.key);
    const next = { ...s.features, [b.key]: { state: b.state, message: b.message ?? s.features[b.key]?.message ?? null, changedAt: new Date().toISOString() } };
    await save('features', next, req.user.id);
    await audit(req, 'controls.feature', 'feature', null, { feature: b.key, from: before, to: b.state, message: b.message ?? undefined });
    res.json({ ok: true });
  });

  r.put('/controls/app', async (req, res) => {
    const b = z.object({
      minVersion: VERSION.optional().or(z.literal('').transform(() => null)),
      latestVersion: VERSION.optional().or(z.literal('').transform(() => null)),
      updateMessage: z.string().trim().max(300).nullable().optional(),
      iosUrl: optUrl, androidUrl: optUrl,
    }).parse(req.body);
    const s = await getSettings(true);
    const next = { ...s.appRelease, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) };
    if (next.minVersion && next.latestVersion && cmpVersion(next.minVersion, next.latestVersion) > 0) throw badRequest('The minimum version cannot be newer than the latest version');
    await save('app_release', next, req.user.id);
    await audit(req, 'controls.app', 'settings', null, { before: s.appRelease, after: next });
    res.json({ app: next });
  });

  r.put('/controls/website', async (req, res) => {
    const social = z.record(z.enum(['instagram', 'x', 'facebook', 'linkedin', 'tiktok', 'youtube']), z.string().trim().url().or(z.literal('')));
    const b = z.object({
      announcement: z.object({
        message: z.string().trim().min(3).max(200), tone: z.enum(['info', 'warning', 'success']).default('info'),
        linkUrl: z.string().trim().max(300).refine((u) => !u || /^(https:\/\/|\/)/.test(u), 'Use a full https:// link or a site path like /rentkeepa').nullable().optional(),
        linkLabel: z.string().trim().max(40).nullable().optional(),
        until: z.string().datetime().nullable().optional(),
      }).nullable().optional(),
      waitlistPopup: z.boolean().optional(),
      hiddenPages: z.array(z.enum(HIDEABLE_PAGES as [string, ...string[]])).max(HIDEABLE_PAGES.length).optional(),
      contact: z.object({
        email: z.string().trim().email().nullable().or(z.literal('').transform(() => null)),
        phone: z.string().trim().max(30).nullable(),
        address: z.string().trim().max(200).nullable(),
      }).partial().optional(),
      socials: social.optional(),
    }).parse(req.body);
    const s = await getSettings(true);
    const w = s.website;
    const next = {
      ...w,
      ...(b.announcement !== undefined ? { announcement: b.announcement } : {}),
      ...(b.waitlistPopup !== undefined ? { waitlistPopup: b.waitlistPopup } : {}),
      ...(b.hiddenPages ? { hiddenPages: [...new Set(b.hiddenPages)] } : {}),
      contact: { ...w.contact, ...(b.contact ?? {}) },
      socials: b.socials ? Object.fromEntries(Object.entries(b.socials).filter(([, v]) => v)) : w.socials,
    };
    await save('website', next, req.user.id);
    await audit(req, 'controls.website', 'settings', null, { changed: Object.keys(b) });
    res.json({ website: next });
  });
}
