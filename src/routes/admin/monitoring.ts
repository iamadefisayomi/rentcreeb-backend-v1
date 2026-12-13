import type { Router } from 'express';
import { raise, snapshot } from '../../lib/monitor';
import { audit } from './shared';

/**
 * Monitoring (dashboard → Platform → Monitoring). Full admins only: not on the manager allow-list (access.ts).
 *   GET  /monitoring             request volume, error rate, latency, slow/failing routes, business events, jobs, alerts
 *   POST /monitoring/test-alert  sends a test alert to the configured email/webhook (bypasses nothing: same cooldown)
 * Numbers are in memory for the last hour on this instance and reset when the API restarts.
 */
export function mountMonitoring(r: Router) {
  r.get('/monitoring', (_req, res) => {
    res.set('Cache-Control', 'no-store').json(snapshot());
  });
  r.post('/monitoring/test-alert', async (req, res) => {
    await raise(`test:${req.user.id}`, 'warning', `Test alert sent by ${req.user.first_name ?? 'an admin'} from the dashboard`, {});
    await audit(req, 'monitoring.test_alert', 'monitoring', null, {});
    res.json({ ok: true, alerting: snapshot().alerting });
  });
}
