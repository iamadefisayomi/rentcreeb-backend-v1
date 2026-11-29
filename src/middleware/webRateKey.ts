import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { Request } from 'express';
import { env } from '../config/env';

/**
 * The website's server calls this API on behalf of every visitor, so all of its requests arrive from the same
 * address. Per-IP rate limits would then make every visitor share one limit. Requests carrying the shared
 * WEB_SERVER_KEY (header x-rentcreeb-web) are counted per signed-in user, or per visitor IP (x-rentcreeb-client-ip,
 * set by the website from its own request; trusted only together with the key). Without the key: per IP as before.
 */
const KEY = env.WEB_SERVER_KEY ? Buffer.from(env.WEB_SERVER_KEY) : null;

export function fromWebsite(req: Request) {
  const got = req.get('x-rentcreeb-web');
  if (!KEY || !got) return false;
  const b = Buffer.from(got);
  return b.length === KEY.length && timingSafeEqual(b, KEY);
}

/** The visitor's IP as reported by the website (only for requests that carry the website key). */
function visitorIp(req: Request) {
  const ip = req.get('x-rentcreeb-client-ip')?.trim();
  return ip && isIP(ip) ? ip : null;
}

/** Rate-limit bucket: the signed-in user or the visitor's IP for website requests, otherwise the client IP. */
export function rateKey(req: Request) {
  if (fromWebsite(req)) {
    const auth = req.get('authorization');
    if (auth) return `web:user:${createHash('sha256').update(auth).digest('hex').slice(0, 32)}`;
    const ip = visitorIp(req);
    return ip ? `web:ip:${ip}` : 'web:anon';
  }
  return req.ip ?? 'unknown';
}

/** Requests per window for the general limiter: anonymous website traffic we can't attribute shares a large bucket. */
export const generalLimit = (req: Request) => (fromWebsite(req) && !req.get('authorization') && !visitorIp(req) ? 3000 : 120);
