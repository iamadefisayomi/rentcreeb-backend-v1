import type { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env';
import { badRequest } from '../../lib/errors';
import { checkState, connectUrl, connection, disconnect, finishConnect, meetingConfigured } from '../../lib/zohoMeeting';
import { assertFullAdmin } from './access';
import { uptimeMonitors } from '../../lib/uptimeRobot';
import { appConnectUrl, appConnection, appDisconnect, appFinishConnect, appFromState, zohoConfigured, type ZohoApp } from '../../lib/zohoAuth';
import { postBooksDay, setUpBooks } from '../../services/booksSync';
import { db } from '../../lib/supabase';
import { audit } from './shared';

/**
 * Integrations (migration 070). Zoho Meeting: the company's Zoho account hosts interview meetings.
 *   GET    /integrations/zoho-meeting          status (managers too: the interview form needs it)
 *   POST   /integrations/zoho-meeting/start    { redirectUri } → Zoho consent URL (full admins)
 *   POST   /integrations/zoho-meeting/finish   { code, state, redirectUri, accountsServer? } (full admins)
 *   DELETE /integrations/zoho-meeting          disconnect, revoking access at Zoho (full admins)
 */
// Zoho may only send the code back to the admin console's own callback page.
const CALLBACKS = new Set(
  ['https://admin.rentcreeb.com', env.ADMIN_CONSOLE_URL, env.NODE_ENV === 'production' ? undefined : 'http://admin.localhost:3000']
    .filter((o): o is string => !!o)
    .map((o) => `${o.replace(/\/+$/, '')}/integrations/zoho/callback`),
);
const redirectUri = z.string().max(300).refine((u) => CALLBACKS.has(u), 'Unsupported redirect');

export function mountIntegrations(r: Router) {
  // ── Zoho Sign and Zoho Books (migration 072): same Zoho client and callback page as Zoho Meeting ──
  const PATHS = ['/integrations/zoho-sign', '/integrations/zoho-books'];
  const appOf = (path: string): ZohoApp => (path.includes('zoho-books') ? 'zoho_books' : 'zoho_sign');
  r.get(PATHS, async (req, res) => {
    const app = appOf(req.path);
    const c = await appConnection(app);
    const books = app === 'zoho_books' && c.connected
      ? { orgName: c.meta?.orgName ?? null, journals: (await db.from('books_journals').select('day, status, journal_id, totals, error').order('day', { ascending: false }).limit(14)).data ?? [] }
      : undefined;
    res.json({ configured: zohoConfigured(), migrated: c.migrated, connected: c.connected, connectedAt: c.connectedAt, ...(books ? { books } : {}) });
  });
  r.post(PATHS.map((p) => `${p}/start`), async (req, res) => {
    assertFullAdmin(req, 'connect Zoho');
    const app = appOf(req.path);
    const b = z.object({ redirectUri }).parse(req.body);
    res.json({ url: appConnectUrl(app, req.user.id, b.redirectUri) });
  });
  /** Finish for Sign / Books: the callback page sends every Zoho answer here when the state names an app. */
  r.post('/integrations/zoho-apps/finish', async (req, res) => {
    assertFullAdmin(req, 'connect Zoho');
    const b = z.object({ code: z.string().min(10).max(1000), state: z.string().max(400), redirectUri, accountsServer: z.string().url().max(100).optional() }).parse(req.body);
    const app = appFromState(b.state, req.user.id);
    await appFinishConnect(app, b.code, b.redirectUri, req.user.id, b.accountsServer);
    if (app === 'zoho_books') await setUpBooks(); // organisation + RentCreeb income accounts
    await audit(req, `integration.${app}_connect`, 'integration', null, {});
    res.json({ connected: true, app });
  });
  r.delete(PATHS, async (req, res) => {
    assertFullAdmin(req, 'disconnect Zoho');
    const app = appOf(req.path);
    await appDisconnect(app);
    await audit(req, `integration.${app}_disconnect`, 'integration', null, {});
    res.status(204).end();
  });
  /** Post one day's income to Zoho Books now (also retries a failed day). */
  r.post('/integrations/zoho-books/post-day', async (req, res) => {
    assertFullAdmin(req, 'post to Zoho Books');
    const { day } = z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.body);
    if (day >= new Date(Date.now() + 3600_000).toISOString().slice(0, 10)) throw badRequest('Only finished days can be posted');
    const out = await postBooksDay(day, req.user.id);
    await audit(req, 'integration.zoho_books_post', 'integration', null, { day, status: out.status });
    res.json(out);
  });

  /** UptimeRobot monitors and their uptime (read-only key). */
  r.get('/integrations/uptime', async (_req, res) => {
    res.json(await uptimeMonitors());
  });

  r.get('/integrations/zoho-meeting', async (_req, res) => {
    res.json({ configured: meetingConfigured(), ...(await connection()) });
  });
  r.post('/integrations/zoho-meeting/start', async (req, res) => {
    assertFullAdmin(req, 'connect Zoho Meeting');
    const b = z.object({ redirectUri }).parse(req.body);
    res.json({ url: connectUrl(req.user.id, b.redirectUri) });
  });
  r.post('/integrations/zoho-meeting/finish', async (req, res) => {
    assertFullAdmin(req, 'connect Zoho Meeting');
    const b = z.object({ code: z.string().min(10).max(1000), state: z.string().max(400), redirectUri, accountsServer: z.string().url().max(100).optional() }).parse(req.body);
    checkState(b.state, req.user.id);
    const out = await finishConnect(b.code, b.redirectUri, req.user.id, b.accountsServer);
    await audit(req, 'integration.zoho_meeting_connect', 'integration', null, { account: out.email });
    res.json({ connected: true, email: out.email });
  });
  r.delete('/integrations/zoho-meeting', async (req, res) => {
    assertFullAdmin(req, 'disconnect Zoho Meeting');
    const before = await connection();
    if (!before.connected) throw badRequest('Zoho Meeting is not connected');
    await disconnect();
    await audit(req, 'integration.zoho_meeting_disconnect', 'integration', null, { account: before.email });
    res.status(204).end();
  });
}
