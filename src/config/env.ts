import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().default(4000),
  CORS_ORIGINS: z.string().default('*'),
  /** 'true' → every /api/v1 call returns 503 MAINTENANCE (webhooks + /health keep working). */
  MAINTENANCE_MODE: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  APP_BASE_URL: z.string().default('https://rentcreeb.com'),
  /** The rentcreeb.com website (Next.js). Email links, Google sign-in and Paystack return there. */
  WEB_BASE_URL: z.string().url().default('https://www.rentcreeb.com').transform((u) => u.replace(/\/+$/, '')),
  /** Inbox for the website's contact form and waitlist sign-ups. */
  WEB_CONTACT_EMAIL: z.string().email().default('enquiry@rentcreeb.com'),
  /** Extra website origins allowed as redirect targets (comma separated, e.g. Vercel preview URLs). */
  WEB_ORIGINS: z.string().optional(),
  /** The admin console's address (website, admin host). Google sign-in may return only to its callback. */
  ADMIN_CONSOLE_URL: z.string().url().optional(),
  /**
   * Zoho Meeting links for interviews (migration 070): a "Server-based Applications" client in the Zoho API console
   * (api-console.zoho.com) with <admin console>/integrations/zoho/callback as its redirect URI. Accounts and Meeting
   * hosts follow the Zoho data centre (US by default). ZSOID / PRESENTER_ZUID override what is read from Zoho.
   */
  ZOHO_MEETING_CLIENT_ID: z.string().optional(),
  /** Error tracking (lib/sentry.ts, read straight from process.env): the backend project's DSN from sentry.io. */
  SENTRY_DSN: z.string().url().optional(),
  /** UptimeRobot read-only API key (lib/uptimeRobot.ts, read from process.env): monitor status in the console. */
  UPTIMEROBOT_API_KEY: z.string().optional(),
  ZOHO_MEETING_CLIENT_SECRET: z.string().optional(),
  ZOHO_ACCOUNTS_URL: z.string().url().default('https://accounts.zoho.com'),
  ZOHO_MEETING_API_URL: z.string().url().default('https://meeting.zoho.com/api/v2'),
  ZOHO_MEETING_ZSOID: z.string().optional(),
  ZOHO_MEETING_PRESENTER_ZUID: z.string().optional(),

  SUPABASE_URL: z.string().url(),
  SUPABASE_ANON_KEY: z.string().min(1),
  /** Shared with the website's server (RENTCREEB_WEB_KEY there): rate limits follow the visitor, not the web server's IP. */
  WEB_SERVER_KEY: z.string().min(24).optional(),
  /**
   * Shared with the admin console's server (ADMIN_PROXY_KEY there). Set it to make /api/v1/admin answer only the
   * console at admin.rentcreeb.com and to require two-factor for admins; leave unset while the legacy /admin is in use.
   */
  ADMIN_PROXY_KEY: z.string().min(32).optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
  PASSWORD_RESET_REDIRECT_URL: z.string().min(1),
  /** Page that password-reset emails link to (app, website and admin resets all use it). */
  RESET_LINK_URL: z.string().url().default('https://rentcreeb.com/reset/password/new'),

  OTP_PEPPER: z.string().min(16),
  // Optional secret for GET /api/v1/cron/keep-alive (send as Authorization: Bearer <token>).
  CRON_JOB_TOKEN: z.string().optional(),

  // SMS via Sendchamp (sendchamp.com). API key = the Public Access Key (dashboard → Account settings → API Key/Webhook).
  SENDCHAMP_API_KEY: z.string().optional(),
  SENDCHAMP_BASE_URL: z.string().url().default('https://api.sendchamp.com/api/v1').transform((u) => u.replace(/\/+$/, '')),
  // Must be approved in the Sendchamp dashboard first; "Sendchamp" works without approval.
  SENDCHAMP_SENDER_NAME: z.string().max(11).default('Sendchamp'),
  // dnd also reaches Do-Not-Disturb numbers (needed for sign-in codes); non_dnd is cheaper but skips them.
  SENDCHAMP_ROUTE: z.enum(['dnd', 'non_dnd', 'international']).default('dnd'),
  // Optional fallback provider: Africa's Talking (used when Sendchamp is not set or a send fails).
  AT_USERNAME: z.string().default('sandbox'),
  AT_API_KEY: z.string().optional(),
  AT_SENDER_ID: z.string().optional(),

  // Which service runs NIN checks: 'bytid' (default when BYTID_API_KEY is set: NIN typed in our app, liveness inside the
  // app, NIN photo kept) or 'ninja' (ninja.ng Hosted KYC, below).
  NIN_PROVIDER: z.enum(['bytid', 'ninja']).optional(),
  // Bytid (lib/bytid.ts): liveness session + NIN face match. Key uvk_live_… (or uvk_test_… for the sandbox).
  BYTID_API_KEY: z.string().optional(),
  BYTID_BASE_URL: z.string().url().default('https://api.bytid.com/v1').transform((u) => u.replace(/\/+$/, '')),
  // A face match Bytid calls "matched" with at least this score (0–100) passes on its own.
  BYTID_MIN_CONFIDENCE: z.coerce.number().default(70),
  // Below the pass mark but at least this (face or combined identity score): a person reviews it instead of a failure.
  BYTID_REVIEW_SCORE: z.coerce.number().default(45),
  // Combined identity score (face + typed name and date of birth vs the NIMC record, lib/identityMatch) that passes.
  NIN_AUTO_APPROVE_SCORE: z.coerce.number().default(65),

  // NIN + selfie + liveness via ninja.ng Hosted KYC (lib/ninja.ts). Secret key sk_live_… (or sk_sandbox_… with the sandbox URL
  // https://api.sandbox.ninja.boucloud.io). The flow (vf_…) is created once in the Ninja dashboard; its webhook signing secret
  // is revealed in the flow editor. Without a key, NIN checks answer 503 and users can still ask for a manual review.
  NINJA_SECRET_KEY: z.string().optional(),
  NINJA_BASE_URL: z.string().url().default('https://api.ninja.boucloud.io').transform((u) => u.replace(/\/+$/, '')),
  NINJA_FLOW_ID: z.string().optional(),
  NINJA_WEBHOOK_SECRET: z.string().optional(),
  // How long a verification link stays open (1–720 hours).
  NINJA_LINK_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(24),
  NIN_MAX_ATTEMPTS: z.coerce.number().default(3),
  // RentCreeb's fee on every identity check, in naira, added to ninja.ng's price (services/verificationPricing.ts). Users
  // pay the total through Paystack. The live values (ninja.ng's prices and this fee) are edited in Admin → Control centre.
  VERIFICATION_MARKUP: z.coerce.number().min(0).default(500),

  PAYSTACK_SECRET_KEY: z.string().min(1),
  PAYSTACK_CALLBACK_URL: z.string().optional(),
  /** SEO (Admin → SEO): Google Search Console via a service account, and an optional PageSpeed Insights API key. */
  GSC_SERVICE_ACCOUNT_JSON: z.string().optional(),
  GSC_SITE_URL: z.string().optional(),
  PSI_API_KEY: z.string().optional(),

  /** Utility payments (airtime, data, electricity, TV…) via VTpass. Unset keys = the feature shows as "coming soon". */
  VTPASS_BASE_URL: z.string().url().default('https://sandbox.vtpass.com/api').transform((u) => u.replace(/\/+$/, '')),
  VTPASS_API_KEY: z.string().optional(),
  VTPASS_SECRET_KEY: z.string().optional(),
  VTPASS_PUBLIC_KEY: z.string().optional(),
  /** Convenience fee added to each electricity / TV / internet / exam purchase (not airtime or data). */
  UTILITY_FEE_KOBO: z.coerce.number().int().min(0).default(0),
  /** Bill purchases per 24 h for accounts without NIN verification (default ₦20,000). */
  UTILITY_UNVERIFIED_DAILY_KOBO: z.coerce.number().int().min(0).default(2_000_000),
  /** Wallet top-ups (any role): per top-up min / max and a rolling 24-hour total per user. Defaults ₦100 / ₦500,000 / ₦1,000,000. */
  WALLET_FUND_MIN_KOBO: z.coerce.number().int().min(100).default(10_000),
  WALLET_FUND_MAX_KOBO: z.coerce.number().int().min(100).default(50_000_000),
  WALLET_FUND_DAILY_KOBO: z.coerce.number().int().min(100).default(100_000_000),

  BUNNY_STORAGE_HOST: z.string().default('storage.bunnycdn.com'),
  BUNNY_STORAGE_ZONE: z.string().min(1),
  BUNNY_STORAGE_KEY: z.string().min(1),
  // Trailing slashes are stripped: a doubled `//` breaks Bunny token signatures and path matching on delete.
  BUNNY_CDN_URL: z.string().url().transform((u) => u.replace(/\/+$/, '')),
  BUNNY_PRIVATE_STORAGE_ZONE: z.string().optional(),
  BUNNY_PRIVATE_STORAGE_KEY: z.string().optional(),
  BUNNY_PRIVATE_CDN_URL: z.string().optional().transform((u) => u?.replace(/\/+$/, '')),
  BUNNY_PRIVATE_TOKEN_KEY: z.string().optional(),

  RESEND_API_KEY: z.string().optional(),
  EMAIL_FROM: z.string().default('RentCreeb <no-reply@rentcreeb.com>'),
  /** Sender (and reply-to) for everything about money: receipts, payments, rent, bills, plans, payouts, refunds, invoices. */
  BILLING_EMAIL: z.string().email().default('billings@rentcreeb.com'),
  /** Inbox that receives Contact Support / Report a Bug submissions (optional; tickets are always stored). */
  SUPPORT_EMAIL: z.string().email().default('support@rentcreeb.com'),
  // Monitoring (lib/monitor.ts): where alerts go. Comma-separated emails and/or a Slack/Discord-style webhook URL.
  ALERT_EMAILS: z.string().default('alerts@rentcreeb.com'),
  ALERT_WEBHOOK_URL: z.string().url().optional(),
  ALERT_MEMORY_MB: z.coerce.number().int().min(64).default(450), // Render free/starter instances have 512 MB
  /** Public address of this API (links in emails: unsubscribe, tracking). Render sets RENDER_EXTERNAL_URL itself. */
  API_PUBLIC_URL: z.string().url().optional().transform((u) => (u ?? process.env.RENDER_EXTERNAL_URL)?.replace(/\/+$/, '')),
  /** Resend → Webhooks signing secret (whsec_…): delivery, bounce, complaint, open and click events. */
  RESEND_WEBHOOK_SECRET: z.string().optional(),
  /** Postal address shown in the footer of marketing emails (anti-spam laws require one). */
  MAIL_COMPANY_ADDRESS: z.string().default('RentCreeb, Lagos, Nigeria'),
  /** Mailing list send speed. Resend's default limit is 2 API calls/second; each batch call carries up to 100 emails. */
  MAIL_SENDS_PER_MINUTE: z.coerce.number().int().min(1).max(6000).default(600),

  /** VAT shown (as included in the price) on RentCreeb's own fees: subscriptions and inspection fees. 0 hides the line. */
  VAT_PCT: z.coerce.number().min(0).max(50).default(7.5),
  /** In-app calls: STUN servers (comma-separated) and an optional TURN relay for callers behind strict NATs. */
  STUN_URLS: z.string().default('stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302'),
  TURN_URLS: z.string().optional(),
  TURN_USERNAME: z.string().optional(),
  TURN_CREDENTIAL: z.string().optional(),
  // Cloudflare Realtime TURN (recommended): dashboard → Realtime → TURN Server → create key.
  CF_TURN_KEY_ID: z.string().optional(),
  CF_TURN_API_TOKEN: z.string().optional(),

  // Claude (Anthropic API). When ANTHROPIC_API_KEY is set, the listing review uses Claude; otherwise the provider below.
  ANTHROPIC_API_KEY: z.string().optional(),
  CLAUDE_MODEL: z.string().default('claude-opus-5-5'),
  CLAUDE_EFFORT: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('medium'),
  /** RentCreeb Assistant (in-app help chat). Model defaults to CLAUDE_MODEL; chat replies do well at low effort (fast, cheaper). */
  ASSISTANT_MODEL: z.string().optional(),
  /** auto (default) = Claude if ANTHROPIC_API_KEY is set, else the AI_* provider (NVIDIA). Or force anthropic / openai. */
  ASSISTANT_PROVIDER: z.enum(['auto', 'anthropic', 'openai']).default('auto'),
  ASSISTANT_EFFORT: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('low'),

  // AI fallback (any OpenAI-compatible chat API; defaults to NVIDIA's free API at build.nvidia.com). Unset key = off.
  AI_API_KEY: z.string().optional(),
  NVIDIA_API_KEY: z.string().optional(),
  AI_BASE_URL: z.string().url().default('https://integrate.api.nvidia.com/v1').transform((u) => u.replace(/\/+$/, '')),
  /** Must accept images (listing photo checks). */
  AI_MODEL: z.string().default('nvidia/nemotron-3.5-super-vl-120b-a12b'),
  /** Requests per minute we allow ourselves. NVIDIA's free tier is ~40 for the whole account: 36 leaves room for retries. */
  AI_MAX_RPM: z.coerce.number().int().min(1).max(1000).default(36),
  /** Listing reviews run side by side (each takes 4-10 s), so the per-minute budget is actually used. */
  AI_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(6),
  /** Optional faster text-only model for writing (listing descriptions). Unset = AI_MODEL. */
  AI_TEXT_MODEL: z.string().optional(),
  /** "Use our AI to generate description": uses per user per day (Lagos time). Admins are not limited. */
  AI_DESCRIPTION_DAILY_LIMIT: z.coerce.number().int().min(0).max(1000).default(3),
  /** Auto-approve listings the AI review fully passes (admins can also switch this off in the dashboard). */
  LISTING_AUTO_APPROVE: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),

  INSPECTION_FEE_KOBO: z.coerce.number().default(500000),
  INSPECTION_PLATFORM_FEE_PCT: z.coerce.number().default(10),
  /** Artisan commission: % of the labour / service amount (materials excluded). Master plan launch rate: 8%. */
  JOB_PLATFORM_FEE_PCT: z.coerce.number().min(0).max(30).default(8),
  /** RentCreeb's fee on agent commissions it collects and splits (migration 052). 0 = agents keep the full agreed commission. */
  AGENT_COMMISSION_FEE_PCT: z.coerce.number().min(0).max(30).default(0),
  /** Co-tenancy (migration 058): RentCreeb's one-time placement fee in naira, charged to the incoming person only on a
   *  successful placement and shown before they apply. 0 = off (launch default). Never applied to browsing or applying. */
  COTENANCY_PLACEMENT_FEE: z.coerce.number().min(0).max(1_000_000).default(0),
  /** Shortlet: guest service fee and RentCreeb's commission (from the host), both % of the stay (not cleaning). */
  // Guest service fee: off at launch (master plan: only when transparent and tested). Commission comes from the host's
  // plan (services/plans); this value is only the fallback if the plans table can't be read.
  SHORTLET_GUEST_FEE_PCT: z.coerce.number().min(0).max(30).default(0),
  SHORTLET_COMMISSION_PCT: z.coerce.number().min(0).max(30).default(12),
  BOOKING_CANCEL_CHARGE_PCT: z.coerce.number().default(10),
  BOOKING_FREE_CANCEL_HOURS: z.coerce.number().default(24),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const lines = parsed.error.issues.map((i) => `  • ${i.path.join('.')}: ${i.message === 'Required' ? 'missing' : i.message}`);
  console.error(`\n✖ The API can't start: missing or invalid settings in .env\n\n${lines.join('\n')}\n\nCopy .env.example to .env and fill these in.\nWhile testing, the Bunny values can be any placeholder text.\n`);
  process.exit(1);
}
export const env = parsed.data;
export const isProd = env.NODE_ENV === 'production';
