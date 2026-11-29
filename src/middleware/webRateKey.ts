import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { env } from '../config/env';

/**
 * The website's server calls this API on behalf of every visitor, so all of its requests arrive from the same
 * address. Per-IP rate limits would then make every visitor share one limit. Requests carrying the shared
 * WEB_SERVER_KEY (header x-rentcreeb-web) are counted per signed-in user instead, and anonymous website requests
 * (mostly cached listing data) get their own larger allowance. Without the key, limits stay per IP as before.
 */
const KEY = env.WEB_SERVER_KEY ? Buffer.from(env.WEB_SERVER_KEY) : null;

export function fromWebsite(req: Request) {
  const got = req.get('x-rentcreeb-web');
  if (!KEY || !got) return false;
  const b = Buffer.from(got);
  return b.length === KEY.length && timingSafeEqual(b, KEY);
}

/** Rate-limit bucket: the signed-in user for website requests, otherwise the client IP. */
export function rateKey(req: Request) {
  if (fromWebsite(req)) {
    const auth = req.get('authorization');
    return auth ? `web:user:${createHash('sha256').update(auth).digest('hex').slice(0, 32)}` : 'web:anon';
  }
  return req.ip ?? 'unknown';
}

/** Requests per window for the general limiter. */
export const generalLimit = (req: Request) => (fromWebsite(req) && !req.get('authorization') ? 3000 : 120);
