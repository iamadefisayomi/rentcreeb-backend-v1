import type { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env';
import { badRequest } from '../../lib/errors';
import { checkState, connectUrl, connection, disconnect, finishConnect, meetingConfigured } from '../../lib/zohoMeeting';
import { assertFullAdmin } from './access';
import { uptimeMonitors } from '../../lib/uptimeRobot';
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
