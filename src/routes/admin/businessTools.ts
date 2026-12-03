import type { Router } from 'express';
import { z } from 'zod';
import { db } from '../../lib/supabase';
import { badRequest, notFound } from '../../lib/errors';
import { uuid } from '../../lib/common';
import { notify } from '../../services/notify';
import { audit, PERSON } from './shared';

/**
 * Admin: business tools (migration 055). Campaign oversight (stop a campaign that looks like spam; unsent SMS is
 * credited back), opt-out counts, imports, assistant usage. Message bodies are visible for abuse review only.
 */
export function mountBusinessTools(r: Router) {
  const soft = <T>(p: PromiseLike<{ data: T | null; error: any }>, fb: T) => Promise.resolve(p).then((x) => (x.error ? fb : (x.data ?? fb)), () => fb);

  r.get('/user-campaigns', async (req, res) => {
    const { status } = z.object({ status: z.enum(['all', 'sending', 'scheduled', 'sent', 'failed', 'cancelled']).default('all') }).parse(req.query);
    let s = db.from('user_campaigns').select(`id, channel, audience, subject, body, status, recipient_count, sent_count, failed_count, skipped_count, charged_kobo, refunded_kobo, created_at, sent_at, sender:profiles!user_campaigns_sender_id_fkey(${PERSON})`).order('created_at', { ascending: false }).limit(200);
    if (status !== 'all') s = s.eq('status', status);
    const since = new Date(Date.now() - 30 * 864e5).toISOString();
    const [campaigns, last30] = await Promise.all([
      soft(s, [] as any[]),
      soft(db.from('user_campaigns').select('channel, sent_count, charged_kobo, refunded_kobo').gte('created_at', since), [] as any[]),
    ]);
    const { count: optCount } = await db.from('comm_optouts').select('id', { count: 'exact', head: true }).gte('created_at', since).then((x) => x, () => ({ count: 0 }));
    res.json({ campaigns, stats: { optOuts30d: optCount ?? 0, emails30d: last30.filter((c: any) => c.channel === 'email').reduce((s: number, c: any) => s + c.sent_count, 0),
      sms30d: last30.filter((c: any) => c.channel === 'sms').reduce((s: number, c: any) => s + c.sent_count, 0), smsRevenue30dKobo: last30.reduce((s: number, c: any) => s + Number(c.charged_kobo) - Number(c.refunded_kobo), 0) } });
  });
  /** Stops a campaign: remaining recipients are skipped and unsent SMS is credited back. */
  r.post('/user-campaigns/:id/stop', async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { reason } = z.object({ reason: z.string().trim().min(5).max(500) }).parse(req.body);
    const { data: c } = await db.from('user_campaigns').select('*').eq('id', id).maybeSingle();
    if (!c) throw notFound('Campaign not found');
    if (!['scheduled', 'sending', 'draft'].includes(c.status)) throw badRequest('It has already finished');
    const { data: claimed } = await db.from('user_campaigns').update({ status: 'cancelled', updated_at: new Date().toISOString() }).eq('id', id).in('status', ['scheduled', 'sending', 'draft']).select('id').maybeSingle();
    if (!claimed) throw badRequest('It has already finished');
    await db.from('campaign_recipients').update({ status: 'skipped', error: 'Stopped by RentCreeb' }).eq('campaign_id', id).eq('status', 'queued');
    let refund = 0;
    if (c.channel === 'sms' && Number(c.charged_kobo) > 0) {
      const { count: sent } = await db.from('campaign_recipients').select('id', { count: 'exact', head: true }).eq('campaign_id', id).eq('status', 'sent');
      const segs = String(c.body).length <= 160 ? 1 : Math.ceil(String(c.body).length / 153);
      refund = Math.max(0, Number(c.charged_kobo) - (sent ?? 0) * segs * Number(c.price_per_sms_kobo ?? 0));
      if (refund > 0) await db.rpc('wallet_credit', { p_user: c.sender_id, p_amount: refund, p_kind: 'sms_refund', p_desc: 'Stopped SMS campaign', p_ref: `campaign-refund:${id}` });
    }
    await db.from('user_campaigns').update({ refunded_kobo: refund }).eq('id', id);
    await audit(req, 'campaign.stopped', 'user_campaign', id, { reason, refundKobo: refund });
    void notify(c.sender_id, 'announcement', 'Campaign stopped', `RentCreeb stopped your campaign: ${reason}${refund ? ` ₦${(refund / 100).toLocaleString('en-NG')} was credited back.` : ''}`, { campaignId: id });
    res.json({ ok: true, refundKobo: refund });
  });
  r.get('/business-tools/usage', async (_req, res) => {
    const since = new Date(Date.now() - 30 * 864e5).toISOString();
    const [imports, actions, exportsN, conns] = await Promise.all([
      soft(db.from('import_jobs').select(`kind, created_rows, status, created_at, user:profiles!import_jobs_user_id_fkey(${PERSON})`).gte('created_at', since).order('created_at', { ascending: false }).limit(100), [] as any[]),
      soft(db.from('assistant_actions').select('kind, status').gte('created_at', since), [] as any[]),
      soft(db.from('accounting_exports').select('format').gte('created_at', since), [] as any[]),
      soft(db.from('accounting_connections').select('provider, status'), [] as any[]),
    ]);
    const tally = (rows: any[], k: string) => rows.reduce((m: Record<string, number>, x: any) => { m[x[k]] = (m[x[k]] ?? 0) + 1; return m; }, {});
    res.json({ imports, importsByKind: tally(imports, 'kind'), assistantActions: { byKind: tally(actions, 'kind'), byStatus: tally(actions, 'status') }, exportsByFormat: tally(exportsN, 'format'),
      connections: tally(conns.filter((c: any) => c.status === 'connected'), 'provider'),
      syncAvailable: { xero: !!(process.env.XERO_CLIENT_ID && process.env.XERO_CLIENT_SECRET), quickbooks: !!(process.env.QUICKBOOKS_CLIENT_ID && process.env.QUICKBOOKS_CLIENT_SECRET) } });
  });
}
