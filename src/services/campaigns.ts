import { timingSafeEqual } from 'node:crypto';
import { db } from '../lib/supabase';
import { env } from '../config/env';
import { logger } from '../lib/logger';
import { fullName } from '../lib/common';
import { emailEnabled, sendEmailBatch, undeliverable } from '../lib/email';
import { sendSms, smsEnabled, toIntl } from '../lib/sms';
import { sign, verifySig } from './mailing';
import { notify } from './notify';
import { workspacePropertyIds } from './propertyOS';
import { feesNow } from './fees';

/**
 * User campaigns (migration 055). People can only message those they have a real relationship with:
 * landlords/managers → their tenants; agents → their leads (marketing consent required) and contacts; developers →
 * buyers and project enquiries; artisans → their customers. Every message carries an opt-out; opt-outs (per sender or
 * from everyone) are always honoured. SMS is paid per message from the sender's wallet before sending; anything not
 * delivered is credited back.
 */
export const SOURCES = ['tenants', 'leads', 'contacts', 'buyers', 'dev_leads', 'customers'] as const;
export type Source = typeof SOURCES[number];
/** Per SMS part (Admin → Fees & commissions). Read after `await getFees()` wherever it is charged. */
export const SMS_PRICE_KOBO = () => feesNow().smsPrice.value;
export const MAX_RECIPIENTS = 2000;
const WEB = () => env.WEB_BASE_URL;
/** GSM-7 basic set (+ extension chars). Anything else (₦, curly quotes, emoji, accents) sends as UCS-2: 70 chars a part. */
const GSM = /^[@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà^{}\[~\]|€]*$/;
export const NAME_ALLOWANCE = 20; // {name} is replaced by each person's first name: priced at up to 20 characters
export const senderLabel = (p: any) => String(p?.agency_name || fullName(p ?? {}) || 'RentCreeb user').replace(/[<>"\r\n]/g, '').trim().slice(0, 30) || 'RentCreeb user';
/** The exact text appended to every SMS (sender + short stop link), so pricing matches what is sent. */
export const smsSuffix = (from: string, url: string) => `\n- ${from}. Stop: ${url}`;
const SHORT_URL_LEN = () => WEB().length + 3 + 32;
export function segments(text: string) {
  const unicode = !GSM.test(text);
  const single = unicode ? 70 : 160, multi = unicode ? 67 : 153;
  return text.length <= single ? 1 : Math.ceil(text.length / multi);
}
/** Parts per person for a campaign body from this sender, including the suffix and the longest priced name. */
export const smsParts = (body: string, from: string) => segments(body.split('{name}').join('x'.repeat(NAME_ALLOWANCE)) + smsSuffix(from, 'x'.repeat(SHORT_URL_LEN())));
export const smsCost = (body: string, recipients: number, from = 'RentCreeb user') => smsParts(body, from) * recipients * SMS_PRICE_KOBO();
const escHtml = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
/** User-written campaign text → safe HTML: everything escaped (no HTML from senders), paragraphs, https links. */
export const campaignHtml = (text: string) => text.trim().split(/\n{2,}/).map((p) => `<p style="margin:0 0 12px">${escHtml(p).replace(/\n/g, '<br/>').replace(/(^|[\s(])(https:\/\/[^\s<)"']+)/g, '$1<a href="$2">$2</a>')}</p>`).join('');

export type Recipient = { userId: string | null; name: string; email: string | null; phone: string | null };
export const normContact = (channel: 'email' | 'sms', v: string) => (channel === 'email' ? v.trim().toLowerCase() : toIntl(v));

/** Who a role may message, by source and filters. */
export async function resolveAudience(senderId: string, a: { source: Source; propertyIds?: string[]; projectIds?: string[]; stages?: string[]; state?: string; category?: string }): Promise<Recipient[]> {
  const out: Recipient[] = [];
  const person = (p: any) => ({ name: fullName(p ?? {}) || 'there', email: p?.email ?? null, phone: p?.phone ?? null });
  if (a.source === 'tenants') {
    const w = await workspacePropertyIds(senderId, 'tenants');
    let ids = [...w.owned, ...w.managed];
    if (a.propertyIds?.length) ids = ids.filter((x) => a.propertyIds!.includes(x));
    if (!ids.length) return [];
    const { data } = await db.from('tenancies').select('tenant_id, invite_name, invite_email, invite_phone, next_due_date, lease_end, tenant:profiles!tenancies_tenant_id_fkey(first_name, last_name, email, phone), rent_payments(status, due_date)').in('property_id', ids).eq('status', 'active');
    const today = new Date().toISOString().slice(0, 10); const in60 = new Date(Date.now() + 60 * 864e5).toISOString().slice(0, 10);
    for (const t of data ?? []) {
      if (a.state === 'overdue' && !((t as any).rent_payments ?? []).some((r: any) => r.status !== 'paid' && r.due_date < today)) continue;
      if (a.state === 'expiring' && !(t.lease_end && t.lease_end <= in60)) continue;
      out.push(t.tenant_id ? { userId: t.tenant_id, ...person((t as any).tenant) } : { userId: null, name: t.invite_name ?? 'there', email: t.invite_email, phone: t.invite_phone });
    }
  } else if (a.source === 'leads') {
    let q = db.from('agent_leads').select('customer_id, name, phone, email, stage, consent_marketing, customer:profiles!agent_leads_customer_id_fkey(email, phone)').or(`owner_id.eq.${senderId},assigned_to.eq.${senderId}`).is('merged_into', null).eq('consent_marketing', true);
    if (a.stages?.length) q = q.in('stage', a.stages);
    const { data } = await q.limit(5000);
    for (const l of data ?? []) out.push({ userId: l.customer_id, name: l.name, email: l.email ?? (l as any).customer?.email ?? null, phone: l.phone ?? (l as any).customer?.phone ?? null });
  } else if (a.source === 'contacts') {
    let q = db.from('agent_contacts').select('name, phone, email, category').eq('owner_id', senderId);
    if (a.category) q = q.eq('category', a.category);
    const { data } = await q.limit(5000);
    for (const c of data ?? []) out.push({ userId: null, name: c.name, email: c.email, phone: c.phone });
  } else if (a.source === 'buyers' || a.source === 'dev_leads') {
    let pq = db.from('dev_projects').select('id').eq('developer_id', senderId);
    if (a.projectIds?.length) pq = pq.in('id', a.projectIds);
    const pids = ((await pq).data ?? []).map((p: any) => p.id);
    if (!pids.length) return [];
    if (a.source === 'buyers') {
      const { data } = await db.from('dev_sales').select('buyer_id, buyer_name, buyer_email, buyer_phone, buyer:profiles!dev_sales_buyer_id_fkey(first_name, last_name, email, phone)').in('project_id', pids).neq('status', 'cancelled');
      for (const s of data ?? []) out.push({ userId: s.buyer_id, name: s.buyer_name, email: s.buyer_email ?? (s as any).buyer?.email ?? null, phone: s.buyer_phone ?? (s as any).buyer?.phone ?? null });
    } else {
      const { data } = await db.from('dev_leads').select('investor_id, status, investor:profiles!dev_leads_investor_id_fkey(first_name, last_name, email, phone)').in('project_id', pids).not('status', 'in', '(declined,withdrawn)');
      for (const l of data ?? []) out.push({ userId: l.investor_id, ...person((l as any).investor) });
    }
  } else if (a.source === 'customers') {
    const { data } = await db.from('jobs').select('landlord_id, tenant_id, created_by, landlord:profiles!jobs_landlord_id_fkey(id, first_name, last_name, email, phone), tenant:profiles!jobs_tenant_id_fkey(id, first_name, last_name, email, phone)').eq('artisan_id', senderId).limit(5000);
    for (const j of data ?? []) { const c = (j as any).created_by === 'landlord' || !(j as any).tenant ? (j as any).landlord : (j as any).tenant; if (c) out.push({ userId: c.id, ...person(c) }); }
  }
  // One entry per person.
  const seen = new Set<string>();
  return out.filter((r) => { const k = r.userId ?? r.email ?? r.phone ?? ''; if (!k || seen.has(k)) return false; seen.add(k); return true; });
}

export async function optedOut(senderId: string, channel: 'email' | 'sms', contacts: string[]) {
  if (!contacts.length) return new Set<string>();
  const { data } = await db.from('comm_optouts').select('contact, sender_id, channel').in('contact', contacts).in('channel', [channel, 'all']);
  return new Set((data ?? []).filter((o: any) => !o.sender_id || o.sender_id === senderId).map((o: any) => o.contact));
}
export const optoutToken = (senderId: string, channel: string, contact: string) => { const v = Buffer.from(`${senderId}|${channel}|${contact}`).toString('base64url'); return `${v}.${sign(v)}`; };
export function readOptout(token: string) {
  const [v, s] = String(token).split('.');
  if (!v || !s || !verifySig(v, s)) return null;
  const [senderId, channel, contact] = Buffer.from(v, 'base64url').toString().split('|');
  return senderId && channel && contact ? { senderId, channel: channel as 'email' | 'sms', contact } : null;
}
export const optoutUrl = (senderId: string, channel: string, contact: string) => `${WEB()}/optout?t=${optoutToken(senderId, channel, contact)}`;
/** Short SMS stop link: /o/<recipient id as base64url><10-char signature>. */
export function shortOptoutToken(recipientId: string) { const v = Buffer.from(recipientId.replace(/-/g, ''), 'hex').toString('base64url'); return v + sign('o:' + v).slice(0, 10); }
export const shortOptoutUrl = (recipientId: string) => `${WEB()}/o/${shortOptoutToken(recipientId)}`;
/** Reads a long (sender|channel|contact) or short (recipient) opt-out token. */
export async function resolveOptout(token: string) {
  const t = String(token ?? '');
  if (/^[A-Za-z0-9_-]{32}$/.test(t)) {
    const v = t.slice(0, 22), s = t.slice(22);
    const good = sign('o:' + v).slice(0, 10);
    if (s.length !== good.length || !timingSafeEqual(Buffer.from(s), Buffer.from(good))) return null;
    const hex = Buffer.from(v, 'base64url').toString('hex');
    if (hex.length !== 32) return null;
    const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    const { data } = await db.from('campaign_recipients').select('email, phone, user_campaigns(sender_id, channel)').eq('id', id).maybeSingle();
    const c = (data as any)?.user_campaigns; const raw = c?.channel === 'sms' ? data?.phone : data?.email;
    return c && raw ? { senderId: c.sender_id as string, channel: c.channel as 'email' | 'sms', contact: normContact(c.channel, raw) } : null;
  }
  return readOptout(t);
}

/** Sends one batch of a campaign. Called by the scheduler every minute until nothing is queued. */
export async function processCampaign(c: any, batch = 100) {
  const { data: rows } = await db.from('campaign_recipients').select('*').eq('campaign_id', c.id).eq('status', 'queued').limit(batch);
  if (!rows?.length) return finish(c);
  const { data: sender } = await db.from('profiles').select('first_name, last_name, agency_name, email').eq('id', c.sender_id).maybeSingle();
  const from = senderLabel(sender);
  const mark = (id: string, status: string, error?: string) => db.from('campaign_recipients').update({ status, error: error ?? null, sent_at: status === 'sent' ? new Date().toISOString() : null }).eq('id', id);
  if (c.channel === 'email') {
    const ok = rows.filter((r: any) => r.email && !undeliverable(r.email));
    for (const r of rows.filter((x: any) => !ok.includes(x))) await mark(r.id, 'skipped', 'No deliverable email');
    if (ok.length) {
      const msgs = ok.map((r: any) => {
        const url = optoutUrl(c.sender_id, 'email', normContact('email', r.email));
        const body = String(c.body).split('{name}').join(String(r.name ?? 'there').slice(0, 60));
        return { to: r.email, subject: c.subject ?? `Message from ${from}`, fromName: `${from} via RentCreeb`, replyTo: sender?.email ?? undefined,
          headers: { 'List-Unsubscribe': `<${url}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
          html: `${campaignHtml(body)}<hr style="border:none;border-top:1px solid #eee;margin:24px 0"/><p style="font-size:12px;color:#888">Sent by ${escHtml(from)} through RentCreeb because you have a tenancy, enquiry or purchase with them. <a href="${url}">Stop messages from ${escHtml(from)}</a>.</p>` };
      });
      try { await sendEmailBatch(msgs); for (const r of ok) await mark(r.id, 'sent'); }
      catch (e) { logger.warn({ err: e, campaign: c.id }, 'campaign email batch failed'); for (const r of ok) await mark(r.id, 'failed', String((e as Error).message).slice(0, 200)); }
    }
  } else {
    for (const r of rows) {
      if (!r.phone) { await mark(r.id, 'skipped', 'No phone number'); continue; }
      // First name only, capped at the length the price allowed for; the suffix matches what was priced.
      const text = String(c.body).split('{name}').join(String(r.name ?? 'there').split(' ')[0].slice(0, NAME_ALLOWANCE)) + smsSuffix(from, shortOptoutUrl(r.id));
      const res = await sendSms(toIntl(r.phone), text);
      await mark(r.id, res.ok ? 'sent' : 'failed', res.ok ? undefined : String(res.status ?? 'failed'));
    }
  }
  const { data: left } = await db.from('campaign_recipients').select('id').eq('campaign_id', c.id).eq('status', 'queued').limit(1);
  if (!left?.length) await finish(c);
}
async function finish(c: any) {
  const { data: rs } = await db.from('campaign_recipients').select('status').eq('campaign_id', c.id);
  const count = (s: string) => (rs ?? []).filter((r: any) => r.status === s).length;
  const sent = count('sent'), failed = count('failed'), skipped = count('skipped');
  let refunded = 0;
  if (c.channel === 'sms' && Number(c.charged_kobo) > 0 && failed + skipped > 0) {
    const { data: snd } = await db.from('profiles').select('first_name, last_name, agency_name').eq('id', c.sender_id).maybeSingle();
    refunded = Math.min(Number(c.charged_kobo), (failed + skipped) * smsParts(String(c.body), senderLabel(snd)) * Number(c.price_per_sms_kobo ?? SMS_PRICE_KOBO()));
    if (refunded > 0) await db.rpc('wallet_credit', { p_user: c.sender_id, p_amount: refunded, p_kind: 'sms_refund', p_desc: 'Undelivered campaign SMS', p_ref: `campaign-refund:${c.id}` });
  }
  await db.from('user_campaigns').update({ status: sent ? 'sent' : 'failed', sent_count: sent, failed_count: failed, skipped_count: skipped, refunded_kobo: refunded, sent_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('id', c.id).in('status', ['sending']);
  void notify(c.sender_id, 'announcement', 'Campaign sent', `${sent} delivered${failed ? `, ${failed} failed` : ''}${skipped ? `, ${skipped} skipped` : ''}${refunded ? `. ₦${(refunded / 100).toLocaleString('en-NG')} credited back` : ''}.`, { campaignId: c.id });
}
let running = false;
export async function runCampaigns() {
  if (running) return; // a slow batch must never be picked up twice
  running = true;
  try {
    await db.from('user_campaigns').update({ status: 'sending', updated_at: new Date().toISOString() }).eq('status', 'scheduled').lte('scheduled_at', new Date().toISOString());
    const { data } = await db.from('user_campaigns').select('*').eq('status', 'sending').order('created_at').limit(5);
    for (const c of data ?? []) await processCampaign(c);
  } catch (e) { logger.warn({ err: e }, 'campaign runner failed'); } finally { running = false; }
}
export const channelReady = (channel: 'email' | 'sms') => (channel === 'email' ? emailEnabled() : smsEnabled());
