import { createHmac, timingSafeEqual } from 'crypto';
import { env } from '../config/env';
import { HttpError } from './errors';
import { logger } from './logger';

/**
 * NIN verification through ninja.ng Hosted KYC (https://ninja.ng/docs/): the person types their NIN, takes a selfie and
 * does a liveness check on Ninja's page; Ninja compares the selfie with the NIMC photo and the NIMC record with the
 * details we pass (`values`), then tells us the outcome.
 *
 *   POST {base}/api/flows/{NINJA_FLOW_ID}/links   → { id: "vs_…", url, expires_at, status }   (URL is returned once)
 *   webhook verification.completed               → data { verification_id, customer_ref, status, outcome, score, face_score, fields[] }
 *   GET  {base}/api/verifications/{vs_id}          → the same session (used when a webhook is late or missed)
 *
 * Outcomes: verified, review, mismatch, not_found, suspended, underage, face_mismatch, liveness_failed.
 * Ninja never sends the ID number or the record back; we keep a hash of the NIN the person gave us (one NIN per account).
 * Auth: Authorization: Bearer sk_… (sk_sandbox_… on the sandbox host). Webhooks are signed:
 * X-Ninja-Signature = "hmac-sha256=" + hex HMAC-SHA256(raw body, the flow's signing secret).
 * The flow itself (selfie_required, liveness_required, thresholds, id_types ["nin"], redirect_url, webhook_url) is set up
 * once in the Ninja dashboard; see backend/README.md.
 */
export type NinjaOutcome = 'verified' | 'review' | 'mismatch' | 'not_found' | 'suspended' | 'underage' | 'face_mismatch' | 'liveness_failed';
export type NinjaSession = {
  id: string; status: string; outcome?: NinjaOutcome | string | null; score?: number | null; faceScore?: number | null;
  customerRef?: string | null; sandbox?: boolean; completedAt?: string | null; fields?: { field: string; match: string; score: number }[];
};

export const ninjaReady = () => !!(env.NINJA_SECRET_KEY && env.NINJA_FLOW_ID);
export const ninjaMode = () => (env.NINJA_SECRET_KEY?.startsWith('sk_sandbox_') ? 'sandbox' : env.NINJA_SECRET_KEY ? 'live' : 'not set');
const headers = () => ({ Authorization: `Bearer ${env.NINJA_SECRET_KEY}`, 'Content-Type': 'application/json', Accept: 'application/json' });
const providerDown = () => new HttpError(503, 'Identity verification is temporarily unavailable. You can request a manual review instead.', 'VERIFICATION_PROVIDER_ERROR');

async function call(path: string, init: RequestInit = {}) {
  let res: Response;
  try { res = await fetch(`${env.NINJA_BASE_URL}${path}`, { ...init, headers: headers(), signal: AbortSignal.timeout(30_000) }); }
  catch { throw new HttpError(504, 'Verification is taking too long. Try again shortly.', 'VERIFICATION_TIMEOUT'); }
  const json: any = await res.json().catch(() => null);
  if (res.ok) return json;
  const type = json?.type ?? json?.error?.type;
  if (res.status === 401) logger.error({ type, mode: ninjaMode() }, 'Ninja rejected NINJA_SECRET_KEY (wrong key, revoked, or a sandbox key on the live host)');
  else if (res.status === 402) logger.error('Ninja wallet balance is too low: top up to resume NIN verification');
  else if (res.status === 403) logger.error({ type }, 'Ninja refused the call (KYB not approved for live keys, or no access)');
  else logger.warn({ status: res.status, type, message: json?.message, path }, 'Ninja call failed');
  const err = providerDown(); (err as any).status = res.status; throw err;
}

/** Normalise a session from the webhook `data` or GET /api/verifications/:id (tolerates an envelope). */
export function readSession(raw: any): NinjaSession {
  const d = raw?.data && (raw.data.verification_id || raw.data.id || raw.data.status) ? raw.data : raw ?? {};
  const num = (v: unknown) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
  return {
    id: d.verification_id ?? d.id, status: String(d.status ?? ''), outcome: d.outcome ?? d.result ?? null,
    score: num(d.score), faceScore: num(d.face_score ?? d.faceScore), customerRef: d.customer_ref ?? d.customerRef ?? null,
    sandbox: !!d.sandbox, completedAt: d.completed_at ?? null, fields: Array.isArray(d.fields) ? d.fields : undefined,
  };
}

/**
 * One verification link for one person. `customerRef` (our verifications row id) comes back on the webhook.
 * `values` are the details Ninja matches against the NIMC record (the flow's business-sourced fields).
 */
export async function createKycLink(o: { customerRef: string; name?: string; email?: string; values: Record<string, string | undefined> }) {
  if (!ninjaReady()) { logger.error('NIN verification is not configured: set NINJA_SECRET_KEY and NINJA_FLOW_ID'); throw providerDown(); }
  const values = Object.fromEntries(Object.entries(o.values).filter(([, v]) => v));
  const json = await call(`/api/flows/${encodeURIComponent(env.NINJA_FLOW_ID!)}/links`, {
    method: 'POST',
    body: JSON.stringify({ customer_ref: o.customerRef, ...(o.name ? { customer_name: o.name } : {}), ...(o.email ? { customer_email: o.email } : {}), values, ttl_hours: env.NINJA_LINK_TTL_HOURS }),
  });
  const d = json?.data?.url ? json.data : json;
  if (!d?.url || !d?.id) { logger.error({ keys: Object.keys(json ?? {}) }, 'Ninja link response had no url/id'); throw providerDown(); }
  return { id: String(d.id), url: String(d.url), expiresAt: d.expires_at ?? null, sandbox: !!d.sandbox };
}

export async function getSession(id: string): Promise<NinjaSession> {
  return readSession(await call(`/api/verifications/${encodeURIComponent(id)}`));
}

/** The selfie Ninja kept for a "review" outcome (7 days), for our admin reviewer. Null when not available. */
export async function getReviewSelfie(id: string): Promise<{ buf: Buffer; type: string } | null> {
  try {
    const res = await fetch(`${env.NINJA_BASE_URL}/api/verifications/${encodeURIComponent(id)}/selfie`, { headers: headers(), signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return null;
    const type = res.headers.get('content-type') ?? '';
    if (/^image\//.test(type)) return { buf: Buffer.from(await res.arrayBuffer()), type: type.split(';')[0] };
    const j: any = await res.json().catch(() => null);
    const b64 = j?.selfie ?? j?.image ?? j?.data?.selfie ?? j?.data?.image;
    if (typeof b64 === 'string') { const m = /^data:(image\/\w+);base64,(.+)$/.exec(b64); return { buf: Buffer.from(m ? m[2] : b64, 'base64'), type: m ? m[1] : 'image/jpeg' }; }
    return null;
  } catch { return null; }
}

/** Checks X-Ninja-Signature against the raw body. */
export function validSignature(rawBody: Buffer | undefined, header: string | undefined) {
  if (!env.NINJA_WEBHOOK_SECRET || !rawBody || !header) return false;
  const expected = 'hmac-sha256=' + createHmac('sha256', env.NINJA_WEBHOOK_SECRET).update(rawBody).digest('hex');
  const a = Buffer.from(expected), b = Buffer.from(header.trim());
  return a.length === b.length && timingSafeEqual(a, b);
}

/** For the admin System page: key mode and wallet balance (live keys only; sandbox has no wallet). */
export async function ninjaHealth(): Promise<{ ok: boolean; mode: string; balance?: string; detail?: string }> {
  if (!ninjaReady()) return { ok: false, mode: ninjaMode(), detail: 'Set NINJA_SECRET_KEY and NINJA_FLOW_ID' };
  const webhook = env.NINJA_WEBHOOK_SECRET ? '' : ' · NINJA_WEBHOOK_SECRET not set: results arrive only by polling';
  if (ninjaMode() === 'sandbox') return { ok: true, mode: 'sandbox', detail: 'Sandbox key: no real checks, no charges' + webhook };
  try {
    const res = await fetch(`${env.NINJA_BASE_URL}/api/wallet/balance`, { headers: headers(), signal: AbortSignal.timeout(15_000) });
    const j: any = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, mode: 'live', detail: `Rejected (${res.status}${j?.type ? ' ' + j.type : ''})` };
    // Balance is in kobo.
    return { ok: true, mode: 'live', balance: `₦${(Number(j.balance ?? 0) / 100).toLocaleString('en-NG', { minimumFractionDigits: 2 })}`, detail: webhook.replace(/^ · /, '') || undefined };
  } catch (err) { return { ok: false, mode: 'live', detail: String((err as Error)?.message ?? err) }; }
}

/** Startup self-check so a bad key shows in the logs right away. */
export async function checkNinjaCredentials() {
  const h = await ninjaHealth();
  if (!ninjaReady()) logger.error('NIN verification is not configured: set NINJA_SECRET_KEY and NINJA_FLOW_ID');
  else if (!h.ok) logger.error({ detail: h.detail }, 'Ninja credentials check FAILED: NIN verification will fail until fixed');
  else logger.info({ mode: h.mode, balance: h.balance }, 'Ninja credentials OK');
  if (ninjaReady() && !env.NINJA_WEBHOOK_SECRET) logger.warn('NINJA_WEBHOOK_SECRET not set: NIN results are picked up by polling only');
}
