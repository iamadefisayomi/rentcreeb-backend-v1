import { db } from '../lib/supabase';

/**
 * Payout account name check (migration 071). Paystack returns the name a bank account is registered to; it should be
 * the person's own verified name. Banks shorten, reorder and add initials, so names are compared word by word.
 */
const words = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z\s-]/g, ' ')
    .split(/[\s-]+/)
    .filter((w) => w.length > 1);

/**
 * True when the bank name is this person: every word of a one-word name, or at least two words of a longer name
 * (first and last name in any order, middle names and initials ignored).
 */
export function sameName(bankName: string, personName: string) {
  const bank = new Set(words(bankName));
  const mine = [...new Set(words(personName))];
  if (!bank.size || !mine.length) return false;
  const hits = mine.filter((w) => bank.has(w)).length;
  return mine.length === 1 ? hits === 1 : hits >= 2;
}

/** Name fields anywhere (a few levels deep) in a provider's NIN record: first/middle/last name, surname. */
function namesIn(rec: unknown, depth = 0): string[] {
  if (!rec || typeof rec !== 'object' || depth > 3) return [];
  const o = rec as Record<string, unknown>;
  const pick = (re: RegExp) => Object.entries(o).find(([k, v]) => re.test(k) && typeof v === 'string')?.[1] as string | undefined;
  const first = pick(/^first_?name$|^firstname$/i), middle = pick(/^middle_?name$/i), last = pick(/^(last_?name|lastname|surname)$/i);
  const here = first || last ? [[first, middle, last].filter(Boolean).join(' ')] : [];
  return [...here, ...Object.values(o).flatMap((v) => namesIn(v, depth + 1))];
}

/** Every name this person is verified under: the NIN record, the name they typed for the check, their profile. */
export async function verifiedNames(uid: string) {
  const [{ data: v }, { data: p }] = await Promise.all([
    db.from('verifications').select('nimc_record, metadata').eq('user_id', uid).eq('status', 'success').order('created_at', { ascending: false }).limit(1).maybeSingle(),
    db.from('profiles').select('first_name, last_name').eq('id', uid).maybeSingle(),
  ]);
  const names = [
    ...namesIn(v?.nimc_record),
    typeof v?.metadata?.typed_name === 'string' ? v.metadata.typed_name : '',
    [p?.first_name, p?.last_name].filter(Boolean).join(' '),
  ].filter((n) => n.trim());
  return [...new Set(names)];
}

export async function checkPayoutName(uid: string, bankName: string) {
  const names = await verifiedNames(uid);
  if (!names.length) return { check: 'unchecked' as const, verifiedName: null };
  const match = names.some((n) => sameName(bankName, n));
  return { check: match ? ('match' as const) : ('mismatch' as const), verifiedName: names[0] };
}
