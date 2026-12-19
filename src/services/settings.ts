import { env } from '../config/env';
import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import type { AppRelease, Features, Website } from './controls';

/**
 * Runtime switches stored in app_settings (migration 013), editable from the admin dashboard.
 * Cached for 30 s so the maintenance check costs nothing per request. Missing table → env defaults.
 */
export type Banner = { message: string; tone: 'info' | 'warning' | 'success'; until?: string | null } | null;
export type Settings = {
  maintenanceMode: boolean; maintenanceMessage: string; banner: Banner; listingAutoApprove: boolean;
  /** Control centre (services/controls.ts): feature switches, app update rules, website settings. */
  features: Features; appRelease: AppRelease; website: Website;
};
export type SettingKey = 'maintenance_mode' | 'maintenance_message' | 'banner' | 'listing_auto_approve' | 'features' | 'app_release' | 'website' | 'careers' | 'verification_pricing' | 'fees';
const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : {});

const DEFAULTS = (): Settings => ({
  maintenanceMode: env.MAINTENANCE_MODE,
  maintenanceMessage: 'RentCreeb is under maintenance. Please try again shortly.',
  banner: null,
  listingAutoApprove: env.LISTING_AUTO_APPROVE,
  features: {},
  appRelease: { minVersion: null, latestVersion: null, updateMessage: null, iosUrl: null, androidUrl: null },
  website: { announcement: null, waitlistPopup: true, hiddenPages: [], contact: { email: null, phone: null, address: null }, socials: {} },
});

let cache: { at: number; value: Settings } | null = null;

export async function getSettings(fresh = false): Promise<Settings> {
  if (!fresh && cache && Date.now() - cache.at < 30_000) return cache.value;
  const value = DEFAULTS();
  const { data, error } = await db.from('app_settings').select('key, value');
  if (error) { if (!cache) logger.debug({ err: error }, 'app_settings unavailable (apply migration 013)'); }
  else for (const row of data ?? []) {
    if (row.key === 'maintenance_mode') value.maintenanceMode = env.MAINTENANCE_MODE || row.value === true;
    if (row.key === 'maintenance_message' && typeof row.value === 'string' && row.value.trim()) value.maintenanceMessage = row.value;
    if (row.key === 'listing_auto_approve') value.listingAutoApprove = row.value === true;
    if (row.key === 'features') value.features = obj(row.value) as Features;
    if (row.key === 'app_release') value.appRelease = { ...value.appRelease, ...obj(row.value) };
    if (row.key === 'website') { const w = obj(row.value); value.website = { ...value.website, ...w, contact: { ...value.website.contact, ...obj(w.contact) }, socials: obj(w.socials), hiddenPages: Array.isArray(w.hiddenPages) ? w.hiddenPages : [] }; }
    if (row.key === 'banner') value.banner = row.value && typeof row.value === 'object' && (row.value as any).message ? row.value as Banner : null;
  }
  if (value.banner?.until && Date.parse(value.banner.until) < Date.now()) value.banner = null;
  const ann = value.website.announcement;
  if (ann?.until && Date.parse(ann.until) < Date.now()) value.website = { ...value.website, announcement: null };
  cache = { at: Date.now(), value };
  return value;
}

export async function setSetting(key: SettingKey, value: unknown, adminId: string) {
  // `value` is NOT NULL in the table: clearing a setting (e.g. removing the banner) deletes its row instead.
  const { error } = value == null
    ? await db.from('app_settings').delete().eq('key', key)
    : await db.from('app_settings').upsert({ key, value, updated_by: adminId, updated_at: new Date().toISOString() });
  if (error) throw error;
  cache = null;
}
