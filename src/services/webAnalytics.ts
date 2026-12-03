import { z } from 'zod';
import { db } from '../lib/supabase';
import { logger } from '../lib/logger';

/**
 * First-party website analytics (migration 056). The website batches events from the browser to its own /api/a route,
 * which forwards them here with the visitor's user agent and Vercel's geo headers. Nothing here stores an IP address,
 * a full URL query string or anything typed into a form. Bots and link previews are dropped.
 */
export const BOT = /bot|crawl|spider|slurp|bingpreview|facebookexternalhit|facebot|whatsapp|telegrambot|twitterbot|linkedinbot|discordbot|slackbot|skypeuripreview|embedly|quora link|pinterest|vkshare|w3c_validator|headless|phantomjs|puppeteer|playwright|selenium|lighthouse|pagespeed|gtmetrix|pingdom|uptime|monitor|curl|wget|python-requests|axios|node-fetch|go-http|java\/|okhttp|httpclient|preview|prerender|ahrefs|semrush|mj12|dotbot|petalbot|yandex|baiduspider|bytespider|gptbot|claudebot|ccbot|amazonbot|applebot/i;

export function parseUA(ua: string) {
  const s = ua || '';
  const device = /ipad|tablet|kindle|silk|playbook|(android(?!.*mobile))/i.test(s) ? 'tablet' : /mobi|iphone|ipod|android|blackberry|opera mini|iemobile|windows phone/i.test(s) ? 'mobile' : s ? 'desktop' : 'unknown';
  const browser = /edg\//i.test(s) ? 'Edge' : /opr\/|opera/i.test(s) ? 'Opera' : /samsungbrowser/i.test(s) ? 'Samsung Internet' : /ucbrowser/i.test(s) ? 'UC Browser'
    : /firefox|fxios/i.test(s) ? 'Firefox' : /crios|chrome|chromium/i.test(s) ? 'Chrome' : /safari/i.test(s) ? 'Safari' : 'Other';
  const os = /windows/i.test(s) ? 'Windows' : /iphone|ipad|ipod/i.test(s) ? 'iOS' : /android/i.test(s) ? 'Android' : /mac os x|macintosh/i.test(s) ? 'macOS' : /cros/i.test(s) ? 'ChromeOS' : /linux/i.test(s) ? 'Linux' : 'Other';
  return { device, browser, os };
}

const SEARCH = /(^|\.)(google|bing|yahoo|duckduckgo|baidu|yandex|ecosia|ask|aol|brave|startpage|qwant)\./i;
const SOCIAL = /(^|\.)(facebook|fb|instagram|t\.co|twitter|x\.com|linkedin|lnkd|tiktok|whatsapp|wa\.me|youtube|youtu\.be|pinterest|reddit|snapchat|telegram|t\.me|threads|nairaland)(\.|$)/i;
const MAIL = /(^|\.)(mail\.google|outlook|mail\.yahoo|mail\.|gmail)/i;
/** Channel of a session's landing: UTM medium wins, then the referring site. */
export function channelOf(refHost: string | null, utmSource?: string | null, utmMedium?: string | null) {
  const m = (utmMedium ?? '').toLowerCase(); const src = (utmSource ?? '').toLowerCase();
  if (/^(cpc|ppc|paid|paidsocial|paid_social|display|banner|cpm|ads?)$/.test(m)) return 'Paid';
  if (/^e-?mail|newsletter$/.test(m) || src === 'email' || src === 'newsletter') return 'Email';
  if (/^(social|social-network|social-media|sm)$/.test(m) || SOCIAL.test(src)) return 'Social';
  if (m === 'sms' || src === 'sms') return 'SMS';
  if (m === 'referral' || m === 'partner' || m === 'affiliate') return 'Referral';
  if (!refHost) return src ? 'Campaign' : 'Direct';
  if (MAIL.test(refHost)) return 'Email'; // before search: mail.google.com is Gmail, not Google search
  if (SEARCH.test(refHost)) return 'Organic search';
  if (SOCIAL.test(refHost)) return 'Social';
  return 'Referral';
}

const OWN = /(^|\.)rentcreeb\.com$/i;
export const hostOf = (url?: string | null) => { try { const h = new URL(String(url)).hostname.replace(/^www\./, '').toLowerCase(); return h && !OWN.test(h) && h !== 'localhost' ? h.slice(0, 120) : null; } catch { return null; } };

/** Paths without tokens or ids that identify a person: long random segments become :token. */
export function cleanPath(p: string) {
  let path = String(p || '/').split('?')[0].split('#')[0];
  try { path = decodeURI(path); } catch { /* keep as is */ }
  path = path.replace(/[\u0000-\u001F\u007F]/g, ''); // control characters
  const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s); // listing/project ids: kept
  const isToken = (s: string) => !isUuid(s) && /^[A-Za-z0-9_-]{24,}$/.test(s) && /\d/.test(s) && /[A-Za-z]/.test(s);
  const segs = path.split('/').map((s, i) => (i > 0 && isToken(s) ? ':token' : /@|%40/i.test(s) ? ':email' : s));
  path = segs.join('/').replace(/\/{2,}/g, '/');
  if (path.length > 1) path = path.replace(/\/$/, '');
  return (path || '/').slice(0, 300);
}
/** Only search terms from listing and directory pages are kept from query strings. */
const SEARCH_KEYS = ['q', 'search', 'location', 'area', 'city', 'state', 'type', 'category', 'beds', 'minPrice', 'maxPrice', 'purpose'];
export function searchProps(query?: Record<string, unknown> | null) {
  if (!query) return null;
  const out: Record<string, string> = {};
  for (const k of SEARCH_KEYS) { const v = query[k]; if (typeof v === 'string' && v.trim()) out[k] = v.trim().slice(0, 80); }
  return Object.keys(out).length ? out : null;
}

const str = (n: number) => z.string().max(n).optional().nullable();
export const EVENT = z.object({
  type: z.enum(['pageview', 'event', 'leave', 'vital', 'error']),
  ts: z.number().int().optional(),
  path: z.string().max(1000),
  title: str(200), name: str(300), value: z.number().finite().optional().nullable(),
  props: z.record(z.string().max(40), z.union([z.string().max(300), z.number(), z.boolean(), z.null()])).optional().nullable(),
  query: z.record(z.string().max(40), z.string().max(200)).optional().nullable(),
  duration: z.number().int().min(0).max(86_400_000).optional().nullable(), scroll: z.number().int().min(0).max(100).optional().nullable(),
  entry: z.boolean().optional(),
});
export const BATCH = z.object({
  vid: z.string().uuid(), sid: z.string().uuid(), newVisitor: z.boolean().default(false),
  landing: z.object({ referrer: str(1000), utm_source: str(100), utm_medium: str(100), utm_campaign: str(150), utm_term: str(150), utm_content: str(150) }).default({}),
  screen: z.number().int().min(0).max(20000).optional().nullable(), lang: str(20), tz: str(60),
  events: z.array(EVENT).min(1).max(50),
});

export type Ctx = { ua: string; country?: string | null; region?: string | null; city?: string | null; userId?: string | null; role?: string | null };
/** Validates and stores one batch. Returns how many events were kept. */
export async function ingest(body: unknown, ctx: Ctx) {
  if (!ctx.ua || BOT.test(ctx.ua)) return 0;
  const b = BATCH.parse(body);
  const ua = parseUA(ctx.ua);
  const refHost = hostOf(b.landing.referrer);
  const channel = channelOf(refHost, b.landing.utm_source, b.landing.utm_medium);
  const now = Date.now();
  const rows = b.events.map((e) => {
    // Browser clocks can be wrong: accept up to 10 minutes back (queued while offline), never the future.
    const ts = e.ts && e.ts <= now && now - e.ts < 10 * 60_000 ? new Date(e.ts) : new Date();
    const props = e.type === 'pageview' ? searchProps(e.query) : e.props ? Object.fromEntries(Object.entries(e.props).slice(0, 12)) : null;
    return {
      ts: ts.toISOString(), type: e.type, visitor_id: b.vid, session_id: b.sid, user_id: ctx.userId ?? null, role: ctx.userId ? ctx.role ?? null : null,
      path: cleanPath(e.path), title: e.type === 'pageview' ? (e.title ?? null)?.slice(0, 200) ?? null : null,
      referrer_host: refHost, channel, utm_source: b.landing.utm_source?.toLowerCase() ?? null, utm_medium: b.landing.utm_medium?.toLowerCase() ?? null,
      utm_campaign: b.landing.utm_campaign ?? null, utm_term: b.landing.utm_term ?? null, utm_content: b.landing.utm_content ?? null,
      device: ua.device, browser: ua.browser, os: ua.os, screen_w: b.screen ?? null, lang: b.lang?.slice(0, 20) ?? null, tz: b.tz ?? null,
      country: ctx.country ?? null, region: ctx.region ?? null, city: ctx.city ?? null,
      is_new_visitor: b.newVisitor, is_entry: !!e.entry,
      name: e.name ? e.name.slice(0, e.type === 'error' ? 120 : 60) : null, value: e.value ?? null, props,
      duration_ms: e.type === 'leave' ? e.duration ?? null : null, scroll_pct: e.type === 'leave' ? e.scroll ?? null : null,
    };
  });
  const { error } = await db.from('web_events').insert(rows);
  if (error) { if (!['42P01', 'PGRST205'].includes(error.code)) logger.warn({ err: error }, 'web analytics insert failed'); return 0; }
  return rows.length;
}

export const REPORTS = ['overview', 'pages', 'sources', 'audience', 'events', 'funnel', 'vitals', 'errors', 'realtime'] as const;
export async function report(kind: typeof REPORTS[number], from: Date, to: Date, filters: Record<string, unknown>) {
  const { data, error } = await db.rpc('web_report', { p_kind: kind, p_from: from.toISOString(), p_to: to.toISOString(), p_f: filters });
  if (error) {
    if (['42883', 'PGRST202', '42P01'].includes(error.code)) return { notReady: true };
    throw error;
  }
  return data;
}
