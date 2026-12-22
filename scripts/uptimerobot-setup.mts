/**
 * Creates the UptimeRobot monitors once (safe to run again: existing ones are skipped).
 *   UPTIMEROBOT_MAIN_KEY=<main API key> npx tsx scripts/uptimerobot-setup.mts
 * The main key can change monitors: use it here only, never on the server. The server gets the read-only key.
 */
const key = process.env.UPTIMEROBOT_MAIN_KEY?.trim();
if (!key) throw new Error('Set UPTIMEROBOT_MAIN_KEY (UptimeRobot → Integrations & API → Main API key)');

const WANT = [
  { name: 'RentCreeb API', url: 'https://api.rentcreeb.com/health' },
  { name: 'RentCreeb website', url: 'https://www.rentcreeb.com/' },
  { name: 'RentCreeb admin console', url: 'https://admin.rentcreeb.com/signin' },
];

const call = async (method: string, params: Record<string, string>) => {
  const res = await fetch(`https://api.uptimerobot.com/v2/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cache-Control': 'no-cache' },
    body: new URLSearchParams({ api_key: key, format: 'json', ...params }),
  });
  const j: any = await res.json();
  if (j.stat !== 'ok') throw new Error(`${method}: ${j.error?.message ?? JSON.stringify(j.error)}`);
  return j;
};

const existing = new Set(((await call('getMonitors', {})).monitors ?? []).map((m: any) => m.url));
for (const m of WANT) {
  if (existing.has(m.url)) {
    console.log(`exists   ${m.name}`);
    continue;
  }
  // type 1 = HTTP(s); interval 300 s (the free plan's shortest). Alerts go to the account's default contacts.
  await call('newMonitor', { friendly_name: m.name, url: m.url, type: '1', interval: '300', timeout: '30' });
  console.log(`created  ${m.name}`);
}
console.log('Done. In UptimeRobot, add alert contacts (email/SMS) and, if you like, a public status page.');
