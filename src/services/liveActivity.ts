import { db } from '../lib/supabase';
import { logger } from '../lib/logger';

/**
 * Live app activity for the admin dashboard (App activity → Live). One shared watcher for every admin who is looking:
 * every few seconds it asks each source table only for rows newer than the last one it saw (an indexed range read,
 * usually empty), resolves the people in one query, and pushes the new items to every listener. It runs only while
 * someone is watching and stops when the last admin leaves, so an idle dashboard costs nothing.
 * Polling rather than Realtime: these tables are not in the Realtime publication, and this needs no migration.
 */
export type LiveItem = { kind: string; label: string; id: string; at: string; text: string; status: string | null; amountKobo: number | null; who: { id: string; name: string } | null; link: string | null };
type Source = { kind: string; label: string; table: string; cols: string; user: string; text: (r: any) => string; amount?: string; link?: (r: any) => string | null };

const S = (s: unknown) => (s == null ? '' : String(s)).replace(/_/g, ' ');
const SOURCES: Source[] = [
  { kind: 'signup', label: 'New account', table: 'profiles', cols: 'id, role, created_at', user: 'id', text: (r) => `Signed up as ${S(r.role)}`, link: (r) => `#/users/${r.id}` },
  { kind: 'payment', label: 'Payment', table: 'payments', cols: 'id, user_id, purpose, status, amount_kobo, created_at', user: 'user_id', amount: 'amount_kobo', text: (r) => `Started a payment for ${S(r.purpose)}`, link: (r) => (r.user_id ? `#/users/${r.user_id}` : '#/payments') },
  { kind: 'listing', label: 'Listing', table: 'properties', cols: 'id, owner_id, title, status, created_at', user: 'owner_id', text: (r) => `Listed “${S(r.title).slice(0, 70)}”`, link: (r) => `#/listings/${r.id}` },
  { kind: 'booking', label: 'Inspection', table: 'bookings', cols: 'id, tenant_id, status, amount_kobo, created_at', user: 'tenant_id', amount: 'amount_kobo', text: () => 'Booked an inspection', link: (r) => `#/bookings/${r.id}` },
  { kind: 'verification', label: 'ID check', table: 'verifications', cols: 'id, user_id, status, created_at', user: 'user_id', text: () => 'Started an identity check', link: (r) => `#/verifications/${r.id}` },
  { kind: 'ticket', label: 'Support', table: 'support_tickets', cols: 'id, user_id, subject, status, created_at', user: 'user_id', text: (r) => `Support: ${S(r.subject).slice(0, 80)}`, link: (r) => `#/support/${r.id}` },
  { kind: 'maintenance', label: 'Repair', table: 'maintenance_requests', cols: 'id, tenant_id, category, status, created_at', user: 'tenant_id', text: (r) => `Reported a ${S(r.category) || 'repair'} issue`, link: (r) => `#/maintenance/${r.id}` },
  { kind: 'job', label: 'Artisan job', table: 'jobs', cols: 'id, tenant_id, title, status, created_at', user: 'tenant_id', text: (r) => `Posted a job: ${S(r.title).slice(0, 70)}`, link: (r) => `#/jobs/${r.id}` },
  { kind: 'shortlets', label: 'Shortlet', table: 'shortlet_bookings', cols: 'id, guest_id, code, status, total_kobo, created_at', user: 'guest_id', amount: 'total_kobo', text: (r) => `Booked a stay${r.code ? ` (${r.code})` : ''}`, link: () => '#/activity?kind=shortlets' },
  { kind: 'utilities', label: 'Bill payment', table: 'utility_orders', cols: 'id, user_id, category, status, total_kobo, created_at', user: 'user_id', amount: 'total_kobo', text: (r) => `Paid a ${S(r.category) || 'bill'}`, link: () => '#/activity?kind=utilities' },
  { kind: 'screening', label: 'Screening', table: 'screening_requests', cols: 'id, landlord_id, status, created_at', user: 'landlord_id', text: () => 'Requested tenant screening', link: () => '#/activity?kind=screening' },
  { kind: 'roommates', label: 'Roommates', table: 'roommate_requests', cols: 'id, from_user, status, created_at', user: 'from_user', text: () => 'Sent a roommate request', link: () => '#/activity?kind=roommates' },
  { kind: 'job_invoices', label: 'Invoice', table: 'job_invoices', cols: 'id, artisan_id, status, total_kobo, created_at', user: 'artisan_id', amount: 'total_kobo', text: () => 'Issued an artisan invoice', link: () => '#/activity?kind=job_invoices' },
  { kind: 'business_docs', label: 'Quote / invoice', table: 'biz_documents', cols: 'id, issuer_id, kind, status, total_kobo, created_at', user: 'issuer_id', amount: 'total_kobo', text: (r) => `Created a ${S(r.kind) || 'document'}`, link: () => '#/activity?kind=business_docs' },
];
export const LIVE_KINDS = SOURCES.map((s) => ({ key: s.kind, label: s.label }));

const TICK_MS = 4000;
const RECENT_MAX = 60;
const listeners = new Set<(items: LiveItem[]) => void>();
const cursor = new Map<string, string>(); // table → newest created_at seen
const broken = new Set<string>(); // tables missing on this database: skipped until restart
let recent: LiveItem[] = []; // newest first: what a newly opened page starts with
let timer: ReturnType<typeof setInterval> | null = null;
let running = false;
let starting: Promise<void> | null = null;

const nameOf = (p: any) => (p ? [p.first_name, p.last_name].filter(Boolean).join(' ') || 'User' : 'User');

async function read(first: boolean): Promise<LiveItem[]> {
  const rows = await Promise.all(SOURCES.filter((s) => !broken.has(s.table)).map(async (s) => {
    // Untyped on purpose: the table and columns vary per source.
    let q: any = (db as any).from(s.table).select(s.cols).order('created_at', { ascending: false }).limit(first ? 8 : 25);
    const since = cursor.get(s.table);
    if (since) q = q.gt('created_at', since);
    const { data, error } = await q;
    if (error) { if (/does not exist|schema cache|column/i.test(error.message)) broken.add(s.table); return []; }
    const list = (data ?? []) as any[];
    if (list[0]?.created_at) cursor.set(s.table, list[0].created_at);
    else if (!since) cursor.set(s.table, new Date().toISOString());
    return list.map((r) => ({ s, r }));
  }));
  const flat = rows.flat();
  if (!flat.length) return [];
  const ids = [...new Set(flat.map(({ s, r }) => r[s.user]).filter(Boolean))] as string[];
  const { data: people } = ids.length ? await db.from('profiles').select('id, first_name, last_name').in('id', ids) : { data: [] as any[] };
  return flat.map(({ s, r }) => {
    const uid = r[s.user] as string | null;
    return {
      kind: s.kind, label: s.label, id: String(r.id), at: r.created_at, text: s.text(r), status: r.status ?? null,
      amountKobo: s.amount && r[s.amount] != null ? Number(r[s.amount]) : null,
      who: uid ? { id: uid, name: nameOf((people ?? []).find((p: any) => p.id === uid)) } : null,
      link: s.link ? s.link(r) : null,
    };
  }).sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

async function tick(first = false) {
  if (running) return; // a slow round never overlaps the next
  running = true;
  try {
    const items = await read(first);
    if (!items.length) return;
    recent = [...items, ...recent].sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, RECENT_MAX);
    if (first) return; // the start-up read is history, not news
    for (const l of listeners) { try { l(items); } catch { /* one bad listener never stops the rest */ } }
  } catch (err) { logger.warn({ err }, 'live activity read failed'); }
  finally { running = false; }
}

/** Subscribe to new activity. Returns the recent history (newest first) and an unsubscribe function. */
export async function watchActivity(listener: (items: LiveItem[]) => void): Promise<{ recent: LiveItem[]; off: () => void }> {
  listeners.add(listener);
  if (!timer && !starting) {
    // The first watcher starts the loop; anyone arriving meanwhile waits for the same start.
    starting = (async () => { cursor.clear(); recent = []; await tick(true); if (listeners.size) timer = setInterval(() => void tick(), TICK_MS); })()
      .finally(() => { starting = null; });
  }
  if (starting) await starting;
  return {
    recent,
    off: () => {
      listeners.delete(listener);
      if (!listeners.size && timer) { clearInterval(timer); timer = null; }
    },
  };
}
