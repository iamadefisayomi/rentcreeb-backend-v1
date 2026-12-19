import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { db, unwrap } from '../lib/supabase';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../lib/errors';
import { uuid } from '../lib/common';
import { authenticate } from '../middleware/auth';
import { heldRoles } from '../services/teams';
import { channelReady, MAX_RECIPIENTS, normContact, optedOut, resolveAudience, resolveOptout, senderLabel, smsParts, SMS_PRICE_KOBO, smsCost, SOURCES, type Source } from '../services/campaigns';
import { getFees } from '../services/fees';

/**
 * Email / SMS campaigns from users (migration 055). Only to people the sender has a relationship with; opt-outs are
 * honoured; SMS is charged from the sender's wallet before it goes out and undelivered messages are credited back.
 */
const r = Router();
const U: RequestHandler[] = [authenticate];
const ROLE_SOURCES: Record<string, Source[]> = { landlord: ['tenants'], estate_manager: ['tenants'], agent: ['leads', 'contacts', 'tenants'], developer: ['buyers', 'dev_leads'], artisan: ['customers'] };
const allowedSources = (user: any) => [...new Set(heldRoles(user).flatMap((x) => ROLE_SOURCES[x] ?? []))];
const AUDIENCE = z.object({ source: z.enum(SOURCES), propertyIds: z.array(uuid).max(200).optional(), projectIds: z.array(uuid).max(50).optional(), stages: z.array(z.string().max(30)).max(12).optional(),
  state: z.enum(['all', 'overdue', 'expiring']).optional(), category: z.string().max(30).optional() });
const DAILY_CAMPAIGNS = 5;

async function audienceFor(user: any, channel: 'email' | 'sms', audience: z.infer<typeof AUDIENCE>) {
  if (!allowedSources(user).includes(audience.source)) throw forbidden('You can’t message this group', 'NOT_ALLOWED');
  const all = await resolveAudience(user.id, audience);
  const withContact = all.filter((x) => (channel === 'email' ? x.email : x.phone));
  const keys = withContact.map((x) => normContact(channel, (channel === 'email' ? x.email : x.phone)!));
  const out = await optedOut(user.id, channel, keys);
  const reachable = withContact.filter((_, i) => !out.has(keys[i]));
  return { total: all.length, noContact: all.length - withContact.length, optedOut: withContact.length - reachable.length, reachable };
}

r.get('/sources', ...U, async (req, res) => {
  const { data: w } = await db.from('wallets').select('available_kobo').eq('user_id', req.user.id).maybeSingle();
  await getFees();
  res.json({ sources: allowedSources(req.user), smsPriceKobo: SMS_PRICE_KOBO(), walletKobo: Number(w?.available_kobo ?? 0), emailReady: channelReady('email'), smsReady: channelReady('sms'), maxRecipients: MAX_RECIPIENTS });
});
r.post('/preview', ...U, async (req, res) => {
  const b = z.object({ channel: z.enum(['email', 'sms']), audience: AUDIENCE, body: z.string().max(20000).default('') }).parse(req.body);
  const a = await audienceFor(req.user, b.channel, b.audience);
  await getFees();
  res.json({ total: a.total, reachable: a.reachable.length, noContact: a.noContact, optedOut: a.optedOut, sample: a.reachable.slice(0, 5).map((x) => x.name),
    segments: b.channel === 'sms' ? smsParts(b.body, senderLabel(req.user)) : null, costKobo: b.channel === 'sms' ? smsCost(b.body, a.reachable.length, senderLabel(req.user)) : 0 });
});
r.get('/', ...U, async (req, res) => {
  const { data, error } = await db.from('user_campaigns').select('*').eq('sender_id', req.user.id).order('created_at', { ascending: false }).limit(100);
  if (error && !['42P01', 'PGRST205'].includes(error.code)) throw error;
  res.json({ campaigns: data ?? [] });
});
r.post('/', ...U, async (req, res) => {
  const b = z.object({ channel: z.enum(['email', 'sms']), audience: AUDIENCE, subject: z.string().trim().max(160).optional(), body: z.string().trim().min(2).max(20000), scheduledAt: z.string().datetime({ offset: true }).optional() }).parse(req.body);
  if (b.channel === 'email' && !b.subject) throw badRequest('Add a subject');
  if (b.channel === 'sms' && b.body.length > 480) throw badRequest('Keep SMS under 480 characters (3 messages)');
  if (!allowedSources(req.user).includes(b.audience.source)) throw forbidden('You can’t message this group', 'NOT_ALLOWED');
  const c = unwrap(await db.from('user_campaigns').insert({ sender_id: req.user.id, channel: b.channel, audience: b.audience, subject: b.subject ?? null, body: b.body, scheduled_at: b.scheduledAt ?? null }).select().single());
  res.status(201).json({ campaign: c });
});
r.get('/:id', ...U, async (req, res) => {
  const { data: c } = await db.from('user_campaigns').select('*').eq('id', uuid.parse(req.params.id)).eq('sender_id', req.user.id).maybeSingle();
  if (!c) throw notFound('Campaign not found');
  const { data: rs } = await db.from('campaign_recipients').select('name, status, error, sent_at').eq('campaign_id', c.id).limit(500);
  res.json({ campaign: c, recipients: rs ?? [] });
});
/** Locks the audience, charges SMS from the wallet, then queues it (now, or at the scheduled time). */
r.post('/:id/send', ...U, async (req, res) => {
  const { data: c } = await db.from('user_campaigns').select('*').eq('id', uuid.parse(req.params.id)).eq('sender_id', req.user.id).maybeSingle();
  if (!c) throw notFound('Campaign not found');
  if (c.status !== 'draft') throw badRequest('Already sent or scheduled', 'BAD_STATE');
  if (!channelReady(c.channel)) throw new HttpError(503, `${c.channel === 'sms' ? 'SMS' : 'Email'} sending isn’t switched on yet.`, 'NOT_CONFIGURED');
  const since = new Date(Date.now() - 864e5).toISOString();
  const { count } = await db.from('user_campaigns').select('id', { count: 'exact', head: true }).eq('sender_id', req.user.id).in('status', ['scheduled', 'sending', 'sent']).gte('updated_at', since);
  if ((count ?? 0) >= DAILY_CAMPAIGNS) throw badRequest(`Up to ${DAILY_CAMPAIGNS} campaigns a day`, 'DAILY_LIMIT');
  // Claim the draft so a double tap can't queue everyone twice; released back to draft if anything below fails.
  const { data: claimed } = await db.from('user_campaigns').update({ status: 'scheduled', scheduled_at: null, updated_at: new Date().toISOString() }).eq('id', c.id).eq('status', 'draft').select('id').maybeSingle();
  if (!claimed) throw conflict('Already sending', 'BAD_STATE');
  // (scheduled_at is cleared while claimed so the runner can't pick it up half-prepared.)
  let charged = 0;
  const release = async () => {
    if (charged) await db.rpc('wallet_credit', { p_user: req.user.id, p_amount: charged, p_kind: 'sms_refund', p_desc: 'SMS campaign not sent', p_ref: `campaign-unwind:${c.id}:${Date.now()}` });
    await db.from('campaign_recipients').delete().eq('campaign_id', c.id);
    await db.from('user_campaigns').update({ status: 'draft', scheduled_at: c.scheduled_at }).eq('id', c.id).eq('status', 'scheduled').eq('recipient_count', 0);
  };
  try {
  const a = await audienceFor(req.user, c.channel, c.audience);
  if (!a.reachable.length) throw badRequest('Nobody in this group can receive it (no contact details, or they opted out)', 'EMPTY');
  if (a.reachable.length > MAX_RECIPIENTS) throw badRequest(`Up to ${MAX_RECIPIENTS} people per campaign. Narrow the group.`, 'TOO_MANY');
  await getFees(); // the price charged and stored below is the current one
  const cost = c.channel === 'sms' ? smsCost(c.body, a.reachable.length, senderLabel(req.user)) : 0;
  if (cost > 0) {
    const { error } = await db.rpc('wallet_debit', { p_user: req.user.id, p_amount: cost, p_kind: 'sms_campaign', p_desc: `SMS campaign to ${a.reachable.length}`, p_ref: `campaign:${c.id}:${Date.now()}` });
    if (error) {
      if (/INSUFFICIENT_FUNDS/.test(error.message)) throw new HttpError(402, `This costs ₦${(cost / 100).toLocaleString('en-NG')}. Add money to your wallet first.`, 'INSUFFICIENT_FUNDS');
      if (error.code === '23505') throw conflict('Already charged', 'DUPLICATE');
      throw error;
    }
    charged = cost;
  }
  unwrap(await db.from('campaign_recipients').insert(a.reachable.map((x) => ({ campaign_id: c.id, user_id: x.userId, name: x.name, email: c.channel === 'email' ? x.email : null, phone: c.channel === 'sms' ? x.phone : null }))).select('id'));
  const scheduled = c.scheduled_at && Date.parse(c.scheduled_at) > Date.now();
  unwrap(await db.from('user_campaigns').update({ status: scheduled ? 'scheduled' : 'sending', scheduled_at: c.scheduled_at, recipient_count: a.reachable.length, skipped_count: a.optedOut + a.noContact, price_per_sms_kobo: c.channel === 'sms' ? SMS_PRICE_KOBO() : null,
    charged_kobo: cost, updated_at: new Date().toISOString() }).eq('id', c.id).select('id'));
  res.json({ status: scheduled ? 'scheduled' : 'sending', recipients: a.reachable.length, chargedKobo: cost, skipped: a.optedOut + a.noContact });
  } catch (e) { await release(); throw e; }
});
r.post('/:id/cancel', ...U, async (req, res) => {
  const { data: c } = await db.from('user_campaigns').select('*').eq('id', uuid.parse(req.params.id)).eq('sender_id', req.user.id).maybeSingle();
  if (!c) throw notFound('Campaign not found');
  if (!['draft', 'scheduled'].includes(c.status)) throw badRequest('It’s already going out', 'BAD_STATE');
  const { data: done } = await db.from('user_campaigns').update({ status: 'cancelled', updated_at: new Date().toISOString(), refunded_kobo: c.charged_kobo }).eq('id', c.id).in('status', ['draft', 'scheduled']).select('id').maybeSingle();
  if (done && Number(c.charged_kobo) > 0) await db.rpc('wallet_credit', { p_user: req.user.id, p_amount: Number(c.charged_kobo), p_kind: 'sms_refund', p_desc: 'Cancelled SMS campaign', p_ref: `campaign-refund:${c.id}` });
  res.json({ ok: true });
});

// ───────── Opt-out (public, from the link in every message) ─────────
r.get('/optout/info', async (req, res) => {
  const t = await resolveOptout(String(req.query.t ?? '').slice(0, 600));
  if (!t) throw badRequest('This link is not valid');
  const { data: s } = await db.from('profiles').select('first_name, last_name, agency_name').eq('id', t.senderId).maybeSingle();
  res.json({ sender: s?.agency_name || [s?.first_name, s?.last_name].filter(Boolean).join(' ') || 'this sender', channel: t.channel });
});
r.post('/optout', async (req, res) => {
  const { t, everyone } = z.object({ t: z.string().max(600), everyone: z.boolean().default(false) }).parse(req.body);
  const x = await resolveOptout(t);
  if (!x) throw badRequest('This link is not valid');
  await db.from('comm_optouts').insert({ sender_id: everyone ? null : x.senderId, channel: x.channel, contact: x.contact }).then(() => null, () => null);
  res.json({ ok: true, message: everyone ? 'You won’t get messages from anyone on RentCreeb on this channel.' : 'You won’t get messages from this sender again.' });
});

export default r;
