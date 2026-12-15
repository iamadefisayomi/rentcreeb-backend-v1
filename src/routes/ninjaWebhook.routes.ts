import { Router } from 'express';
import { logger } from '../lib/logger';
import { readSession, validSignature } from '../lib/ninja';
import { applySession, loadCheck } from '../services/ninVerification';

/**
 * POST /webhooks/ninja: ninja.ng "verification.completed" (Hosted KYC). Set this URL as the flow's webhook_url and put
 * the flow's signing secret in NINJA_WEBHOOK_SECRET. Signed with X-Ninja-Signature over the raw body (app.ts keeps it).
 * Ninja retries non-2xx answers (1m, 5m, 30m, 2h, 6h), so only a bad signature is refused; anything else answers 200.
 * Applying a result is idempotent (pending → final only once), which also covers repeated deliveries.
 */
const r = Router();
r.post('/', async (req: any, res) => {
  if (!validSignature(req.rawBody, req.get('x-ninja-signature'))) {
    logger.warn({ event: req.get('x-ninja-event') }, 'Ninja webhook with a bad or missing signature (check NINJA_WEBHOOK_SECRET)');
    return res.status(401).json({ ok: false });
  }
  const body = req.body ?? {};
  if (body.event !== 'verification.completed') return res.json({ ok: true, ignored: true });
  const s = readSession(body.data);
  const id = s.customerRef;
  const row = id && /^[0-9a-f-]{36}$/i.test(id) ? await loadCheck(id) : null;
  if (!row) { logger.warn({ ref: id, session: s.id }, 'Ninja webhook for an unknown check'); return res.json({ ok: true }); }
  if (row.metadata?.session_id && s.id && row.metadata.session_id !== s.id) {
    logger.warn({ ref: id, session: s.id }, 'Ninja webhook session does not match the check'); return res.json({ ok: true });
  }
  try { await applySession(row, s); }
  catch (err) { logger.error({ err, ref: id }, 'Ninja webhook could not be applied'); return res.status(500).json({ ok: false }); } // retried by Ninja
  res.json({ ok: true });
});
export default r;
