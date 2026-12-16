import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { env } from '../config/env';
import { HttpError } from './errors';
import { logger } from './logger';

/**
 * Bytid (https://www.bytid.com/docs): NIN checks with a liveness check that runs inside our app.
 *  1. POST /liveness/sessions → { id, url }. The app shows `url` in its own screen (@uverifyng/react-native-liveness, a
 *     web view limited to Bytid's pages); the website sends the person there with redirect_url. About 20 seconds:
 *     depth, colour flash and random prompts, 3 tries. Charged ₦50 when created, refunded if not finished in 30 minutes.
 *  2. GET /liveness/sessions/{id} → status pending | passed | failed | expired.
 *  3. Once passed (within an hour, once): POST /identity/nin/face-match { id_number, first_name, last_name, dob,
 *     liveness_session_id, include_photo } compares the live face with the NIMC photo and returns the NIMC record and,
 *     with include_photo, the NIMC photo (data.photo, base64).
 */
const headers = () => ({ Authorization: `Bearer ${env.BYTID_API_KEY}`, 'Content-Type': 'application/json', Accept: 'application/json' });
export const bytidReady = () => !!env.BYTID_API_KEY;
const keyMode = () => (env.BYTID_API_KEY?.startsWith('uvk_live_') ? 'live' : env.BYTID_API_KEY?.startsWith('uvk_test_') ? 'sandbox' : 'unknown');

/** Which service runs NIN checks: NIN_PROVIDER, else Bytid whenever its key is set. */
export const ninProvider = (): 'bytid' | 'ninja' => env.NIN_PROVIDER ?? (bytidReady() ? 'bytid' : 'ninja');

const providerDown = () =>
  new HttpError(503, 'Identity verification is temporarily unavailable. Try again shortly, or request a manual review.', 'VERIFICATION_PROVIDER_ERROR');

async function call(path: string, init: RequestInit = {}, timeoutMs = 20_000): Promise<any> {
  if (!bytidReady()) throw providerDown();
  let res: Response;
  try { res = await fetch(`${env.BYTID_BASE_URL}${path}`, { ...init, headers: headers(), signal: AbortSignal.timeout(timeoutMs) }); }
  catch (err) { logger.warn({ err, path }, 'Bytid unreachable'); throw providerDown(); }
  const json: any = await res.json().catch(() => ({}));
  if (res.ok) return json;
  const code = json?.error?.code, requestId = json?.request_id;
  if (res.status === 401 || res.status === 403) logger.error({ status: res.status, code, requestId, mode: keyMode() }, 'Bytid rejected BYTID_API_KEY: NIN checks are down until it is fixed');
  else if (res.status === 402) logger.error({ code, requestId }, 'Bytid wallet is too low: top it up to resume NIN checks');
  else logger.warn({ status: res.status, code, msg: json?.error?.message, requestId, path }, 'Bytid request failed');
  const e = providerDown() as HttpError & { providerStatus?: number; providerCode?: string };
  e.providerStatus = res.status; e.providerCode = code;
  throw e;
}

// ───────── Liveness ─────────
export type LivenessSession = { id: string; status: 'pending' | 'passed' | 'failed' | 'expired' | string; score: number | null; reasons: string[];
  attempts: number; usableForFaceMatch: boolean; expiresAt: string | null; completedAt: string | null; url?: string; raw: any };
const readLiveness = (d: any): LivenessSession => ({
  id: d.id, status: String(d.status ?? 'pending'), score: d.score ?? null, reasons: Array.isArray(d.reasons) ? d.reasons : [],
  attempts: Number(d.attempts ?? 0), usableForFaceMatch: !!d.usable_for_face_match, expiresAt: d.expires_at ?? null,
  completedAt: d.completed_at ?? null, url: d.url, raw: d,
});

export async function createLivenessSession(reference: string, redirectUrl?: string): Promise<LivenessSession & { url: string }> {
  const j = await call('/liveness/sessions', { method: 'POST', body: JSON.stringify({ reference, ...(redirectUrl ? { redirect_url: redirectUrl } : {}) }) });
  const s = readLiveness(j?.data ?? j);
  if (!s.id || !s.url) { logger.error({ keys: Object.keys(j?.data ?? j ?? {}) }, 'Bytid liveness session came back without id/url'); throw providerDown(); }
  return s as LivenessSession & { url: string };
}

export async function getLivenessSession(id: string): Promise<LivenessSession> {
  const j = await call(`/liveness/sessions/${encodeURIComponent(id)}`);
  return readLiveness(j?.data ?? j);
}

// ───────── Pictures in a response ─────────
export type NimcImage = { field: string; base64?: string; url?: string };
const IMAGE_KEY = /photo|image|picture|portrait|face|signature|selfie|frame|capture/i;
const looksBase64Image = (v: string) => /^data:image\//i.test(v) || (v.length > 800 && /^[A-Za-z0-9+/=\s]+$/.test(v.slice(0, 2000)));
const looksImageUrl = (v: string) => /^https?:\/\//i.test(v);
/** Copy of a response with pictures taken out (they are stored as private files), plus the pictures themselves. */
export function splitImages(value: unknown): { clean: unknown; images: NimcImage[] } {
  const images: NimcImage[] = [];
  const walk = (v: unknown, p: string, key: string): unknown => {
    if (typeof v === 'string') {
      if (looksBase64Image(v) && (IMAGE_KEY.test(key) || v.length > 5000)) { images.push({ field: p, base64: v.replace(/^data:image\/\w+;base64,/i, '') }); return '[picture: stored separately]'; }
      if (IMAGE_KEY.test(key) && looksImageUrl(v)) { images.push({ field: p, url: v }); return '[picture: stored separately]'; }
      return v;
    }
    if (Array.isArray(v)) return v.map((x, i) => walk(x, `${p}[${i}]`, key));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x, p ? `${p}.${k}` : k, k)]));
    return v;
  };
  return { clean: walk(value, '', ''), images };
}

/** The NIN is never stored readable: any id_number / nin / bvn in a saved response keeps only its last 3 digits. */
export function maskIdNumbers(v: unknown): void {
  if (Array.isArray(v)) { v.forEach(maskIdNumbers); return; }
  if (!v || typeof v !== 'object') return;
  const o = v as Record<string, unknown>;
  for (const [k, x] of Object.entries(o)) {
    if (typeof x === 'string' && /^(id_number|idnumber|nin|bvn)$/i.test(k) && /\d{6,}/.test(x)) o[k] = `********${x.replace(/\D/g, '').slice(-3)}`;
    else maskIdNumbers(x);
  }
}

// ───────── NIN face match ─────────
export type FaceMatchResult = {
  /** verified = the NIN exists and was checked; not_found; failed = Bytid could not complete it. */
  status: 'verified' | 'not_found' | 'failed';
  face: { status: 'matched' | 'not_matched' | 'unavailable' | string; score: number; liveness?: string; reason?: string };
  record: { firstName?: string; middleName?: string; lastName?: string; dateOfBirth?: string; gender?: string };
  fieldMatches: unknown;
  /** The whole response, pictures removed (for the admin reviewer). */
  response: Record<string, unknown>;
  /** The NIMC photo (and any other picture Bytid sent). */
  images: NimcImage[];
  requestId?: string;
};

export async function ninFaceMatch(p: { nin: string; firstName?: string; lastName?: string; dob?: string; livenessSessionId: string; reference: string }): Promise<FaceMatchResult> {
  const j = await call('/identity/nin/face-match', {
    method: 'POST',
    body: JSON.stringify({
      id_number: p.nin, first_name: p.firstName, last_name: p.lastName, dob: p.dob,
      liveness_session_id: p.livenessSessionId, include_photo: true, reference: p.reference,
    }),
  }, 45_000);
  const d = j?.data?.status ? j.data : j;
  const rec = d?.data ?? {};
  const fm = d?.face_match ?? {};
  const { clean, images } = splitImages(j);
  maskIdNumbers(clean);
  return {
    status: d?.status === 'verified' ? 'verified' : d?.status === 'not_found' ? 'not_found' : 'failed',
    face: { status: String(fm.status ?? 'unavailable'), score: Number(fm.score ?? 0), liveness: fm.liveness, reason: fm.reason },
    record: {
      firstName: rec.first_name ?? rec.firstname, middleName: rec.middle_name ?? rec.middlename,
      lastName: rec.last_name ?? rec.surname ?? rec.lastname, dateOfBirth: rec.date_of_birth ?? rec.dob ?? rec.birth_date,
      gender: rec.gender ?? rec.sex,
    },
    fieldMatches: d?.field_matches ?? null,
    response: (clean ?? {}) as Record<string, unknown>,
    images, requestId: j?.request_id,
  };
}

// ───────── Prices (Bytid publishes them: GET /pricing) ─────────
let priceCache: { at: number; kobo: number | null } | null = null;
/** What one NIN check costs RentCreeb at Bytid, in kobo: a liveness session + a NIN face match. Null if unknown. */
export async function bytidNinCostKobo(): Promise<number | null> {
  if (priceCache && Date.now() - priceCache.at < 10 * 60_000) return priceCache.kobo;
  let kobo: number | null = null;
  try {
    const j = await call('/pricing', {}, 10_000);
    const rows: any[] = Array.isArray(j?.data) ? j.data : [];
    const price = (type: string) => { const r = rows.find((x) => x?.check_type === type && x?.is_enabled !== false); return r ? Number(r.price ?? r.default_price) : NaN; };
    const live = price('liveness'), match = price('nin_face_match');
    // Liveness is listed under a few names; ₦50 is its documented price.
    const liveness = Number.isFinite(live) ? live : Number.isFinite(price('liveness_session')) ? price('liveness_session') : 50;
    if (Number.isFinite(match)) kobo = Math.round((liveness + match) * 100);
  } catch { /* logged in call() */ }
  priceCache = { at: Date.now(), kobo };
  return kobo;
}

// ───────── Health ─────────
export async function bytidHealth(): Promise<{ ok: boolean; state: string; mode: string; balance?: string; detail?: string }> {
  if (!bytidReady()) return { ok: false, state: 'not_configured', mode: 'none', detail: 'BYTID_API_KEY is not set' };
  try {
    const j = await call('/balance', {}, 15_000);
    const b = j?.data ?? {};
    const naira = Number(b.available ?? b.balance);
    return { ok: true, state: 'ok', mode: keyMode(), balance: Number.isFinite(naira) ? `₦${naira.toLocaleString('en-NG')}` : undefined,
      detail: ninProvider() === 'bytid' ? 'Runs NIN checks' : 'Key set, but NIN_PROVIDER=ninja' };
  } catch (err: any) {
    return { ok: false, state: err?.providerStatus === 401 || err?.providerStatus === 403 ? 'auth_failure' : 'unreachable', mode: keyMode(), detail: err?.message };
  }
}

/** Startup self-check, so a bad key shows in the logs immediately. */
export async function checkBytidCredentials() {
  if (!bytidReady()) return;
  const h = await bytidHealth();
  if (h.ok) logger.info({ mode: h.mode, balance: h.balance, provider: ninProvider() }, 'Bytid credentials OK');
  else logger.error({ state: h.state, detail: h.detail }, 'Bytid credentials check FAILED: NIN checks will not run');
}

// ───────── The NIN, while a check is open ─────────
// The NIN is needed once more, for the face match after the liveness check. It is kept encrypted on the open check only
// and wiped the moment the check finishes; afterwards only its hash and last 3 digits remain.
const key = () => createHash('sha256').update(`rentcreeb-nin-v1|${env.OTP_PEPPER}`).digest();
export function sealNin(nin: string) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(nin, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString('base64')).join('.');
}
export function openNin(sealed: string | undefined | null): string | null {
  if (!sealed) return null;
  try {
    const [iv, tag, enc] = sealed.split('.').map((x) => Buffer.from(x, 'base64'));
    const d = createDecipheriv('aes-256-gcm', key(), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
  } catch { return null; }
}
