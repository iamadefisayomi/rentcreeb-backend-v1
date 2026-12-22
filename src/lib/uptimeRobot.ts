import { logger } from './logger';

/**
 * UptimeRobot: outside checks that the API, website and admin console answer, every 5 minutes. The admin console
 * reads their status with a read-only API key (UPTIMEROBOT_API_KEY); scripts/uptimerobot-setup.mts creates the
 * monitors once with the main key. Read from process.env.
 */
const STATUS: Record<number, 'paused' | 'pending' | 'up' | 'degraded' | 'down'> = { 0: 'paused', 1: 'pending', 2: 'up', 8: 'degraded', 9: 'down' };

export const uptimeConfigured = () => !!process.env.UPTIMEROBOT_API_KEY?.trim();

let cache: { at: number; data: unknown } | null = null;

export async function uptimeMonitors() {
  const key = process.env.UPTIMEROBOT_API_KEY?.trim();
  if (!key) return { configured: false, monitors: [] };
  if (cache && Date.now() - cache.at < 60_000) return cache.data as { configured: true; monitors: any[] };
  const res = await fetch('https://api.uptimerobot.com/v2/getMonitors', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cache-Control': 'no-cache' },
    body: new URLSearchParams({ api_key: key, format: 'json', custom_uptime_ratios: '1-7-30', logs: '1', logs_limit: '5' }),
    signal: AbortSignal.timeout(15_000),
  });
  const j: any = await res.json().catch(() => ({}));
  if (j.stat !== 'ok') {
    logger.warn({ err: j.error?.message }, 'uptimerobot: getMonitors failed');
    return { configured: true, error: 'UptimeRobot did not answer. Check UPTIMEROBOT_API_KEY.', monitors: [] };
  }
  const data = {
    configured: true as const,
    monitors: (j.monitors ?? []).map((m: any) => {
      const [d1, d7, d30] = String(m.custom_uptime_ratio ?? '').split('-').map(Number);
      return {
        id: m.id, name: m.friendly_name, url: m.url, status: STATUS[m.status] ?? 'pending',
        uptime: { day: d1 ?? null, week: d7 ?? null, month: d30 ?? null },
        // Recent down/up events (type 1 = down, 2 = up), newest first.
        events: (m.logs ?? []).filter((l: any) => l.type === 1 || l.type === 2).slice(0, 5)
          .map((l: any) => ({ type: l.type === 1 ? 'down' : 'up', at: new Date(l.datetime * 1000).toISOString(), durationSec: l.duration, reason: l.reason?.detail ?? null })),
      };
    }),
  };
  cache = { at: Date.now(), data };
  return data;
}
