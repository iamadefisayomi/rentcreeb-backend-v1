import { db } from '../lib/supabase';
import { badRequest } from '../lib/errors';
import { logger } from '../lib/logger';
import { appConnection, setAppMeta } from '../lib/zohoAuth';
import { booksAccounts, booksCreateAccount, booksJournal, booksOrganizations } from '../lib/zohoBooks';

/**
 * Zoho Books (migration 072): RentCreeb's own income, posted as one journal per Lagos day. Same definition as the
 * console's Finance page (subscriptions + protected-payment fees), plus promotions and identity-check fees.
 * Money in: "Paystack clearing" (debit). Income accounts (credit). Nothing here moves money. A day is never posted twice.
 */
export const BOOKS_ACCOUNTS = {
  clearing: { name: 'RentCreeb - Paystack clearing', type: 'other_current_asset' },
  subscriptions: { name: 'RentCreeb - Subscription income', type: 'income' },
  promotions: { name: 'RentCreeb - Promotion income', type: 'income' },
  identity: { name: 'RentCreeb - Identity check fees', type: 'income' },
  escrowFees: { name: 'RentCreeb - Protected payment fees', type: 'income' },
} as const;
type Key = keyof typeof BOOKS_ACCOUNTS;

/** After connecting: picks the organisation (the first one, or the one named) and finds or creates the accounts. */
export async function setUpBooks(orgId?: string) {
  const orgs = await booksOrganizations();
  const org = orgs.find((o: any) => o.id === orgId) ?? orgs[0];
  if (!org) throw badRequest('This Zoho account has no Zoho Books organisation');
  const existing = await booksAccounts(org.id);
  const accounts: Record<string, string> = {};
  for (const [k, a] of Object.entries(BOOKS_ACCOUNTS)) {
    accounts[k] = existing.find((e: any) => e.name.toLowerCase() === a.name.toLowerCase())?.id ?? (await booksCreateAccount(org.id, a));
  }
  const meta = { orgId: org.id, orgName: org.name, accounts, organizations: orgs };
  await setAppMeta('zoho_books', meta);
  return meta;
}

/** Lagos day as [start, end) in ISO (Lagos is UTC+1 all year). */
const dayRange = (day: string) => [new Date(`${day}T00:00:00+01:00`).toISOString(), new Date(Date.parse(`${day}T00:00:00+01:00`) + 864e5).toISOString()];
const lagosDay = (t = Date.now()) => new Date(t + 3600_000).toISOString().slice(0, 10);

async function totalsFor(day: string) {
  const [from, to] = dayRange(day);
  const [pays, esc] = await Promise.all([
    db.from('payments').select('purpose, amount_kobo').eq('status', 'success').in('purpose', ['subscription', 'promotion', 'nin_verification']).gte('paid_at', from).lt('paid_at', to).limit(20000),
    db.from('escrows').select('fee_kobo').eq('status', 'released').gte('released_at', from).lt('released_at', to).limit(20000),
  ]);
  const sum = (rows: any[] | null, f = 'amount_kobo') => (rows ?? []).reduce((t, r) => t + Number(r[f] ?? 0), 0);
  const by = (p: string) => sum((pays.data ?? []).filter((x: any) => x.purpose === p));
  return { subscriptions: by('subscription'), promotions: by('promotion'), identity: by('nin_verification'), escrowFees: sum(esc.data, 'fee_kobo') } as Record<Exclude<Key, 'clearing'>, number>;
}

/** Posts one day (Lagos date). Returns what happened; a day already posted is left alone. */
export async function postBooksDay(day: string, by?: string) {
  const conn = await appConnection('zoho_books');
  if (!conn.connected) throw badRequest('Connect Zoho Books first');
  const meta = conn.meta?.accounts ? conn.meta : await setUpBooks();
  const { data: done } = await db.from('books_journals').select('status, journal_id').eq('day', day).maybeSingle();
  if (done && done.status !== 'failed') return { day, status: done.status, journalId: done.journal_id, already: true };
  const totals = await totalsFor(day);
  const total = Object.values(totals).reduce((a, b) => a + b, 0);
  const now = new Date().toISOString();
  if (!total) {
    await db.from('books_journals').upsert({ day, status: 'empty', totals, posted_by: by ?? null, updated_at: now });
    return { day, status: 'empty' };
  }
  const label: Record<string, string> = { subscriptions: 'Subscriptions', promotions: 'Promotions', identity: 'Identity checks', escrowFees: 'Protected payment fees' };
  try {
    const journalId = await booksJournal(meta.orgId, {
      date: day, reference: `RC-${day}`, notes: `RentCreeb income for ${day} (Lagos time), posted automatically.`,
      lines: [
        { accountId: meta.accounts.clearing, side: 'debit', amount: total / 100, description: 'Collected through Paystack' },
        ...Object.entries(totals).filter(([, v]) => v > 0).map(([k, v]) => ({ accountId: meta.accounts[k], side: 'credit' as const, amount: v / 100, description: label[k] })),
      ],
    });
    await db.from('books_journals').upsert({ day, journal_id: journalId, status: 'posted', totals, error: null, posted_by: by ?? null, updated_at: now });
    return { day, status: 'posted', journalId };
  } catch (err: any) {
    await db.from('books_journals').upsert({ day, status: 'failed', totals, error: String(err?.message ?? err).slice(0, 300), posted_by: by ?? null, updated_at: now });
    throw err;
  }
}

/** Scheduler (daily, early morning Lagos): posts yesterday and retries failed days from the last week. */
export async function syncBooks() {
  const conn = await appConnection('zoho_books').catch(() => null);
  if (!conn?.connected) return;
  const days = Array.from({ length: 7 }, (_, i) => lagosDay(Date.now() - (i + 1) * 864e5));
  const { data } = await db.from('books_journals').select('day, status').in('day', days);
  const done = new Map((data ?? []).map((d: any) => [d.day, d.status]));
  for (const day of days.reverse()) {
    if (done.has(day) && done.get(day) !== 'failed') continue;
    // Only fill from the day Books was connected onwards (older days are the accountant's call).
    if (conn.connectedAt && day < lagosDay(Date.parse(conn.connectedAt)) && !done.has(day)) continue;
    await postBooksDay(day).catch((err) => logger.warn({ err, day }, 'zoho books: day not posted'));
  }
}
