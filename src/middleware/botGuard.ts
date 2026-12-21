import type { NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { fromAdminConsole } from './adminProxy';
import { fromWebsite, rateKey } from './webRateKey';

/**
 * Scraper defences for the JSON API (/api/v1).
 *
 * Nothing legitimate reaches the API as a crawler or a scripting tool: the app sends its platform's HTTP stack
 * (okhttp on Android, CFNetwork on iOS, a browser on web), and the website and admin console call it from their own
 * servers with a shared key. Search engines and link previews crawl rentcreeb.com and the /p share pages, never the
 * API. So requests that say they are a bot, a scraping library or a headless browser, or send no user agent at all,
 * are turned away. A determined scraper can lie about its user agent; the per-visitor limits below still apply to it.
 */
const SCRIPTED =
  /python-requests|python-urllib|aiohttp|httpx|scrapy|\bcurl\/|\bwget|go-http-client|\bjava\/|apache-httpclient|libwww-perl|\blwp::|guzzlehttp|\bphp\/|mechanize|httrack|\bcolly\b|headlesschrome|phantomjs|puppeteer|playwright|selenium|webdriver|nutch|heritrix/i;
// Crawlers announce themselves as "SomethingBot/1.0" and usually link their docs ("+https://…"). A bare "bot" isn't
// enough: phone models in browser user agents can contain it (e.g. CUBOT handsets).
const CRAWLER =
  /bot\/|\+https?:\/\/|crawl|spider|slurp|scrape|archiver|facebookexternalhit|meta-externalagent|anthropic-ai|cohere-ai|diffbot/i;

/** Why a user agent looks automated, or null when it looks like a person's app or browser. */
export function automatedAgent(ua: string | undefined): 'empty' | 'scripted' | 'crawler' | null {
  const s = (ua ?? '').trim();
  if (!s) return 'empty';
  if (SCRIPTED.test(s)) return 'scripted';
  if (CRAWLER.test(s)) return 'crawler';
  return null;
}

export function botGuard(req: Request, res: Response, next: NextFunction) {
  if (fromWebsite(req) || fromAdminConsole(req)) return next();
  if (!automatedAgent(req.get('user-agent'))) return next();
  res
    .status(403)
    .json({ error: { code: 'AUTOMATED_CLIENT', message: 'Automated access to the RentCreeb API is not allowed.' } });
}

/**
 * Listing reads (search, map, detail) per visitor: about one a second, sustained over five minutes. Scrolling search
 * results or opening listings never comes close; walking the whole catalogue does. Counted per signed-in user or
 * visitor IP, the same buckets as the general limiter (middleware/webRateKey.ts).
 */
export const listingReads = rateLimit({
  windowMs: 5 * 60_000,
  limit: 300,
  keyGenerator: (req) => `listings:${rateKey(req)}`,
  skip: (req) => req.method !== 'GET',
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: { code: 'TOO_MANY_LISTING_READS', message: 'Too many listings opened. Try again in a few minutes.' },
  },
});
