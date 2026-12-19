import { createSign } from 'crypto';
import { env } from '../config/env';
import { logger } from '../lib/logger';

/**
 * Google Search Console (read-only), through a Google Cloud service account that has been added as a user of the
 * property in Search Console. Needs GSC_SERVICE_ACCOUNT_JSON (the key file, raw or base64) and GSC_SITE_URL
 * ("sc-domain:rentcreeb.com" or "https://www.rentcreeb.com/"). Without them the admin page says "not connected".
 */
type Key = { client_email: string; private_key: string };
function key(): Key | null {
  const raw = env.GSC_SERVICE_ACCOUNT_JSON?.trim();
  if (!raw) return null;
  try { return JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8')); } catch { return null; }
}

export function searchConsoleStatus() {
  const k = key();
  return {
    connected: !!(k?.client_email && k.private_key && env.GSC_SITE_URL),
    setup: [
      'Google Cloud console: create a service account (no roles needed) and a JSON key for it.',
      'Search Console → Settings → Users and permissions: add the service account email with Restricted permission.',
      'On Render set GSC_SERVICE_ACCOUNT_JSON (the key file contents, or base64 of it) and GSC_SITE_URL (sc-domain:rentcreeb.com for a domain property).',
    ],
  };
}

let token: { value: string; exp: number } | null = null;
async function accessToken(k: Key) {
  if (token && token.exp > Date.now() + 60_000) return token.value;
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: k.client_email, scope: 'https://www.googleapis.com/auth/webmasters.readonly', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })}`;
  const sig = createSign('RSA-SHA256').update(unsigned).sign(k.private_key, 'base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }), signal: AbortSignal.timeout(15_000),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(j.error_description ?? 'Google sign-in for Search Console failed');
  token = { value: j.access_token, exp: Date.now() + Number(j.expires_in ?? 3600) * 1000 };
  return token.value;
}

const day = (d: Date) => d.toISOString().slice(0, 10);

/** Clicks, impressions, CTR and average position: totals, top queries, top pages, devices, countries, and sitemaps. */
export async function searchConsoleReport(days: number) {
  const k = key()!;
  try {
    const t = await accessToken(k);
    const site = encodeURIComponent(env.GSC_SITE_URL!);
    // Search Console data lags by ~2 days.
    const end = new Date(Date.now() - 2 * 864e5); const start = new Date(end.getTime() - days * 864e5);
    const query = async (dimensions: string[], rowLimit = 25) => {
      const r = await fetch(`https://www.googleapis.com/webmasters/v3/sites/${site}/searchAnalytics/query`, {
        method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ startDate: day(start), endDate: day(end), dimensions, rowLimit }), signal: AbortSignal.timeout(20_000),
      });
      const j: any = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error?.message ?? `Search Console error ${r.status}`);
      return (j.rows ?? []).map((x: any) => ({ keys: x.keys ?? [], clicks: x.clicks, impressions: x.impressions, ctr: x.ctr, position: x.position }));
    };
    const [totals, queries, pages, devices, countries, sitemaps] = await Promise.all([
      query([], 1), query(['query']), query(['page']), query(['device'], 5), query(['country'], 10),
      fetch(`https://www.googleapis.com/webmasters/v3/sites/${site}/sitemaps`, { headers: { Authorization: `Bearer ${t}` }, signal: AbortSignal.timeout(20_000) }).then((r) => r.json()).catch(() => ({})),
    ]);
    return { from: day(start), to: day(end), totals: totals[0] ?? { clicks: 0, impressions: 0, ctr: 0, position: null }, queries, pages, devices, countries,
      sitemaps: ((sitemaps as any).sitemap ?? []).map((s: any) => ({ path: s.path, lastSubmitted: s.lastSubmitted, lastDownloaded: s.lastDownloaded, warnings: Number(s.warnings ?? 0), errors: Number(s.errors ?? 0), submitted: s.contents?.[0]?.submitted, indexed: s.contents?.[0]?.indexed })) };
  } catch (err) {
    logger.warn({ err }, 'search console report failed');
    return { error: (err as Error).message };
  }
}
