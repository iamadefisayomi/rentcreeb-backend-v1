import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { rateKey } from '../middleware/webRateKey';
import { reportError, sentryOn } from '../lib/sentry';

/**
 * POST /app-errors: the mobile app reports a crash here and the API passes it to Sentry (scrubbed there). The app
 * has no native Sentry module, so this works in over-the-air updates. Unauthenticated, small and rate limited:
 * a report can only add an error to Sentry, nothing else.
 */
const r = Router();
const limit = rateLimit({ windowMs: 60 * 60 * 1000, limit: 20, keyGenerator: rateKey, standardHeaders: true, legacyHeaders: false });
const body = z.object({
  message: z.string().max(500),
  name: z.string().max(80).optional(),
  stack: z.string().max(4000).optional(),
  fatal: z.boolean().optional(),
  screen: z.string().max(80).optional(),
  appVersion: z.string().max(40).optional(),
  platform: z.enum(['ios', 'android', 'web']).optional(),
});

r.post('/', limit, (req, res) => {
  const b = body.safeParse(req.body);
  if (b.success && sentryOn) {
    const err = new Error(b.data.message);
    err.name = b.data.name || 'AppError';
    err.stack = b.data.stack ? `${err.name}: ${b.data.message}\n${b.data.stack.split('\n').filter((l) => /^\s*at |@/.test(l)).join('\n')}` : undefined;
    reportError(err, {
      path: `app:${b.data.screen ?? 'unknown'}`, level: b.data.fatal ? 'error' : 'warning',
      tags: { source: 'app', platform: b.data.platform ?? 'unknown', app_version: b.data.appVersion ?? 'unknown' },
    });
  }
  res.status(204).end();
});

export default r;
