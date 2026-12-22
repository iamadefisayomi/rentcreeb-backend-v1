import { HttpError } from './errors';
import { logger } from './logger';
import { appToken } from './zohoAuth';

/** Zoho Books API v3 (US: www.zohoapis.com/books/v3; ZOHO_BOOKS_API_URL overrides). */
const API = () => (process.env.ZOHO_BOOKS_API_URL?.trim() || 'https://www.zohoapis.com/books/v3').replace(/\/+$/, '');

async function call(path: string, init: RequestInit = {}) {
  const res = await fetch(`${API()}${path}`, {
    ...init,
    headers: { Authorization: `Zoho-oauthtoken ${await appToken('zoho_books')}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(30_000),
  });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok || (j.code !== undefined && j.code !== 0)) {
    logger.error({ status: res.status, code: j.code, msg: j.message }, 'zoho books call failed');
    throw new HttpError(502, `Zoho Books: ${j.message ?? `error ${res.status}`}`, 'ZOHO_BOOKS_ERROR');
  }
  return j;
}

export async function booksOrganizations() {
  const j = await call('/organizations');
  return (j.organizations ?? []).map((o: any) => ({ id: String(o.organization_id), name: String(o.name ?? '') }));
}

export async function booksAccounts(org: string) {
  const j = await call(`/chartofaccounts?organization_id=${encodeURIComponent(org)}`);
  return (j.chartofaccounts ?? []).map((a: any) => ({ id: String(a.account_id), name: String(a.account_name), type: String(a.account_type), code: a.account_code ? String(a.account_code) : null }));
}

export async function booksCreateAccount(org: string, a: { name: string; type: string; code?: string }) {
  const j = await call(`/chartofaccounts?organization_id=${encodeURIComponent(org)}`, { method: 'POST', body: JSON.stringify({ account_name: a.name, account_type: a.type, ...(a.code ? { account_code: a.code } : {}) }) });
  return String(j.chart_of_account?.account_id);
}

export async function booksJournal(org: string, j: { date: string; reference: string; notes: string; lines: { accountId: string; side: 'debit' | 'credit'; amount: number; description: string }[] }) {
  const out = await call(`/journals?organization_id=${encodeURIComponent(org)}`, {
    method: 'POST',
    body: JSON.stringify({
      journal_date: j.date, reference_number: j.reference, notes: j.notes,
      line_items: j.lines.map((l) => ({ account_id: l.accountId, debit_or_credit: l.side, amount: l.amount, description: l.description })),
    }),
  });
  return String(out.journal?.journal_id);
}
