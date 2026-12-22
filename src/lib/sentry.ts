import * as Sentry from '@sentry/node';

/**
 * Error tracking (Sentry). Off unless SENTRY_DSN is set. Only server errors are sent (500s and failing outside
 * services), never request bodies, headers, cookies, IP addresses or user details: just the error, where it
 * happened, the route and the user id. Read from process.env so it can start before the rest of the app.
 */
const dsn = process.env.SENTRY_DSN?.trim();
const ID = /^[0-9a-f-]{36}$/i;

/** Strings that look like secrets or personal data are cut out of anything sent. */
const scrub = (s: string) =>
  s
    .replace(/(sk|pk)_(live|test)_[A-Za-z0-9]+/g, '[key]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [token]')
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[jwt]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/(\+?234|0)[789][01]\d{8}/g, '[phone]')
    .replace(/\b\d{10,11}\b/g, '[number]');

export const sentryOn = !!dsn;

if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV ?? 'production',
    release: process.env.RENDER_GIT_COMMIT?.slice(0, 12),
    tracesSampleRate: 0,
    maxBreadcrumbs: 20,
    beforeBreadcrumb: (b) => (b.category === 'console' || b.category === 'http' ? null : b),
    beforeSend(event) {
      delete event.request;
      delete event.server_name;
      if (event.user) event.user = event.user.id && ID.test(String(event.user.id)) ? { id: String(event.user.id) } : undefined;
      if (event.message) event.message = scrub(event.message);
      for (const ex of event.exception?.values ?? []) if (ex.value) ex.value = scrub(ex.value);
      if (event.extra) event.extra = JSON.parse(scrub(JSON.stringify(event.extra)));
      return event;
    },
  });
}

/** Reports a server error with the route it happened on (path ids replaced by :id). */
export function reportError(err: unknown, ctx: { method?: string; path?: string; userId?: string; status?: number; level?: 'error' | 'warning'; tags?: Record<string, string> } = {}) {
  if (!dsn) return;
  Sentry.withScope((scope) => {
    scope.setLevel(ctx.level ?? 'error');
    if (ctx.path) scope.setTag('route', `${ctx.method ?? ''} ${ctx.path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, ':id').replace(/\/\d+(?=\/|$)/g, '/:n')}`.trim());
    if (ctx.status) scope.setTag('status', String(ctx.status));
    for (const [k, v] of Object.entries(ctx.tags ?? {})) scope.setTag(k, v);
    if (ctx.userId && ID.test(ctx.userId)) scope.setUser({ id: ctx.userId });
    Sentry.captureException(err);
  });
}

export const flushSentry = (ms = 2000) => (dsn ? Sentry.flush(ms) : Promise.resolve(true));
