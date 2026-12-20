import { timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env';
import { forbidden, notFound } from '../lib/errors';

const KEY = env.ADMIN_PROXY_KEY ? Buffer.from(env.ADMIN_PROXY_KEY) : null;

/** True when the request came through the admin console's server (header x-rentcreeb-admin = ADMIN_PROXY_KEY). */
export function fromAdminConsole(req: Request) {
  const got = req.get('x-rentcreeb-admin');
  if (!KEY || !got) return false;
  const b = Buffer.from(got);
  return b.length === KEY.length && timingSafeEqual(b, KEY);
}

/**
 * With ADMIN_PROXY_KEY set, the admin API answers only the admin console's server (admin.rentcreeb.com), which
 * holds admin sessions server-side behind Cloudflare Access. A stolen admin token is useless anywhere else, and
 * other callers get a plain 404. Unset, the API behaves as before (the legacy /admin page calls it directly).
 */
export function requireAdminConsole(req: Request, _res: Response, next: NextFunction) {
  if (!KEY || fromAdminConsole(req)) return next();
  next(notFound());
}

/** With ADMIN_PROXY_KEY set, every admin account must sign in with two-factor authentication. */
export function requireAdminTwoFactor(req: Request, _res: Response, next: NextFunction) {
  if (!KEY || (req.user as { two_factor_method?: string | null }).two_factor_method) return next();
  next(forbidden('Turn on two-factor authentication to use the admin console', 'TWO_FACTOR_REQUIRED'));
}
