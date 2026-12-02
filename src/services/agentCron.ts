import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import { notify } from './notify';
import { CONFIRM_DAYS, PAUSE_AFTER_DAYS, refreshAgentLevel, requirementScore } from './agentOS';

/**
 * Agent OS automation (migration 052). Independent, best-effort steps; a missing table just skips its step.
 *   hourly: first-response reminders (1 h; agency owner told at 24 h) · overdue follow-ups · viewing reminders (24 h)
 *           · offer expiry and "expires tomorrow" · scheduled publishing · new-listing matches for saved requirements
 *   daily:  availability (reminder at 27 days, overdue at 30, paused at 44) · authority expiring · collaborations expired
 *           · lease-end and birthday reminders for contacts · agent levels
 */
const H = 3600_000, D = 24 * H;
const step = async (name: string, fn: () => Promise<void>) => { try { await fn(); } catch (err) { logger.warn({ err, step: name }, 'agent automation step failed'); } };
const iso = (ms: number) => new Date(ms).toISOString();

export async function runAgentHourly() {
  const now = Date.now();
  await step('first response', async () => {
    const { data } = await db.from('agent_leads').select('id, name, owner_id, assigned_to, team_id, created_at').is('first_response_at', null).is('follow_up_reminded_at', null).eq('stage', 'new')
      .lte('created_at', iso(now - H)).gte('created_at', iso(now - 3 * D)).limit(500);
    for (const l of data ?? []) {
      await notify(l.assigned_to ?? l.owner_id, 'lead', 'A new lead is waiting', `${l.name} hasn’t heard from you yet. Fast replies win most deals.`, { leadId: l.id });
      if (l.team_id && Date.parse(l.created_at) < now - D && l.assigned_to && l.assigned_to !== l.owner_id) await notify(l.owner_id, 'lead', 'Unanswered lead', `${l.name} has waited over a day for a reply.`, { leadId: l.id });
      await db.from('agent_leads').update({ follow_up_reminded_at: new Date().toISOString() }).eq('id', l.id);
    }
  });
  await step('follow-ups due', async () => {
    const { data } = await db.from('agent_leads').select('id, name, owner_id, assigned_to, next_follow_up_at, follow_up_reminded_at').lte('next_follow_up_at', iso(now)).gte('next_follow_up_at', iso(now - 2 * H)).not('stage', 'in', '(won,lost)').limit(500);
    for (const l of data ?? []) await notify(l.assigned_to ?? l.owner_id, 'lead', 'Follow-up due', `Time to follow up with ${l.name}.`, { leadId: l.id });
  });
  await step('viewing reminders', async () => {
    const { data } = await db.from('agent_viewings').select('id, agent_id, assigned_to, scheduled_at, properties(title)').is('reminded_at', null).in('status', ['confirmed', 'requested'])
      .gte('scheduled_at', iso(now + 20 * H)).lte('scheduled_at', iso(now + 26 * H)).limit(500);
    for (const v of data ?? []) {
      await notify(v.assigned_to ?? v.agent_id, 'booking_confirmed', 'Viewing tomorrow', `${(v as any).properties?.title ?? 'Property'} at ${new Date(v.scheduled_at).toLocaleTimeString('en-NG', { hour: 'numeric', minute: '2-digit' })}. Confirm it’s still available.`, { viewingId: v.id });
      await db.from('agent_viewings').update({ reminded_at: new Date().toISOString() }).eq('id', v.id);
    }
  });
  await step('offers', async () => {
    const { data: gone } = await db.from('property_offers').update({ status: 'expired' }).in('status', ['submitted', 'countered']).lt('expires_at', iso(now)).select('id, agent_id, properties(title)');
    for (const o of gone ?? []) { await db.from('offer_events').insert({ offer_id: o.id, kind: 'expired' }); await notify(o.agent_id, 'offer', 'Offer expired', (o as any).properties?.title ?? '', { offerId: o.id }); }
    const { data: soon } = await db.from('property_offers').select('id, agent_id, owner_id, properties(title)').in('status', ['submitted', 'countered']).gte('expires_at', iso(now + 23 * H)).lt('expires_at', iso(now + 24 * H));
    for (const o of soon ?? []) for (const uid of [o.agent_id, o.owner_id]) await notify(uid, 'offer', 'Offer expires tomorrow', (o as any).properties?.title ?? '', { offerId: o.id });
  });
  await step('scheduled publishing', async () => {
    const { data } = await db.from('properties').update({ status: 'pending', publish_at: null, updated_at: new Date().toISOString() }).eq('status', 'unlisted').lte('publish_at', iso(now)).select('id, owner_id, title');
    for (const p of data ?? []) await notify(p.owner_id, 'listing_approved', 'Scheduled listing sent for review', p.title, { propertyId: p.id });
  });
  await step('requirement matching', async () => {
    const { data: props } = await db.from('properties').select('id, title, area, listed_in, property_type, bedrooms, price_kobo, amenities, parking, owner_id, collab_mode').eq('status', 'approved').gte('updated_at', iso(now - 2 * H)).limit(300);
    if (!props?.length) return;
    const { data: reqs } = await db.from('lead_requirements').select('*, agent_leads!inner(id, name, owner_id, assigned_to, stage)').eq('active', true).not('agent_leads.stage', 'in', '(won,lost)').limit(2000);
    for (const r of reqs ?? []) {
      const lead: any = (r as any).agent_leads;
      const hits = props.filter((p: any) => p.owner_id === lead.owner_id || p.collab_mode !== 'none').map((p: any) => ({ p, s: requirementScore(r, p) })).filter((x) => x.s != null);
      for (const h of hits) {
        const { error } = await db.from('lead_matches').insert({ requirement_id: r.id, property_id: h.p.id, score: h.s });
        if (!error) await notify(lead.assigned_to ?? lead.owner_id, 'lead', 'New match for your client', `${h.p.title} fits ${lead.name}’s requirement (${h.s}% match).`, { leadId: lead.id, propertyId: h.p.id });
      }
    }
  });
}

export async function runAgentDaily() {
  const now = Date.now(); const today = new Date().toISOString().slice(0, 10);
  await step('availability', async () => {
    const { data } = await db.from('properties').select('id, title, owner_id, listing_agent_id, last_confirmed_at, created_at, confirm_reminded_at, availability_paused_at').eq('status', 'approved').is('availability_paused_at', null)
      .lte('last_confirmed_at', iso(now - (CONFIRM_DAYS - 3) * D)).limit(2000);
    for (const p of data ?? []) {
      const days = Math.floor((now - Date.parse(p.last_confirmed_at ?? p.created_at)) / D);
      const who = p.listing_agent_id ?? p.owner_id;
      if (days >= CONFIRM_DAYS + PAUSE_AFTER_DAYS) {
        await db.from('properties').update({ availability_paused_at: new Date().toISOString() }).eq('id', p.id);
        await db.from('property_availability_log').insert({ property_id: p.id, state: 'paused', note: `Not confirmed for ${days} days` });
        await notify(who, 'listing_rejected', 'Listing paused', `${p.title} hasn’t been confirmed available for ${days} days, so it’s hidden from search. Confirm it to show it again.`, { propertyId: p.id });
      } else if (days >= CONFIRM_DAYS && (!p.confirm_reminded_at || Date.parse(p.confirm_reminded_at) < now - 5 * D)) {
        await notify(who, 'listing_approved', 'Is this still available?', `${p.title}: confirm it’s available. It pauses in ${CONFIRM_DAYS + PAUSE_AFTER_DAYS - days} days if not confirmed.`, { propertyId: p.id });
        await db.from('properties').update({ confirm_reminded_at: new Date().toISOString() }).eq('id', p.id);
      } else if (days >= CONFIRM_DAYS - 3 && !p.confirm_reminded_at) {
        await notify(who, 'listing_approved', 'Confirm availability soon', `${p.title}: please confirm it’s still available.`, { propertyId: p.id });
        await db.from('properties').update({ confirm_reminded_at: new Date().toISOString() }).eq('id', p.id);
      }
    }
  });
  await step('authority expiring', async () => {
    const in14 = new Date(now + 14 * D).toISOString().slice(0, 10);
    const { data } = await db.from('properties').select('id, title, owner_id').eq('status', 'approved').eq('authority_expires_on', in14);
    for (const p of data ?? []) await notify(p.owner_id, 'verification', 'Marketing authority expires in 14 days', `${p.title}: upload a renewed mandate to keep marketing it.`, { propertyId: p.id });
  });
  await step('collaborations', async () => {
    await db.from('agent_collaborations').update({ status: 'cancelled', cancelled_reason: 'Expired' }).in('status', ['proposed']).lt('expires_at', today);
    await db.from('agent_collaborations').update({ status: 'completed' }).eq('status', 'accepted').lt('expires_at', today);
  });
  await step('contacts', async () => {
    const in30 = new Date(now + 30 * D).toISOString().slice(0, 10);
    const { data: leases } = await db.from('agent_contacts').select('id, owner_id, name').eq('lease_end', in30);
    for (const c of leases ?? []) await notify(c.owner_id, 'lead', 'Lease ending in 30 days', `${c.name}’s lease ends soon: a renewal or move opportunity.`, { contactId: c.id });
    const md = today.slice(5);
    const { data: bdays } = await db.from('agent_contacts').select('id, owner_id, name, birthday').not('birthday', 'is', null).limit(5000);
    for (const c of (bdays ?? []).filter((x: any) => String(x.birthday).slice(5) === md)) await notify(c.owner_id, 'lead', 'Birthday today', `It’s ${c.name}’s birthday.`, { contactId: c.id });
  });
  await step('levels', async () => {
    const { data } = await db.from('profiles').select('id').eq('role', 'agent').limit(5000);
    for (const a of data ?? []) await refreshAgentLevel(a.id);
  });
}
