import Anthropic from '@anthropic-ai/sdk';
import { env } from '../config/env';
import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import { aiToolChat, type AiChatMessage, type AiTool } from '../lib/ai';
import { badRequest, notFound } from '../lib/errors';
import { assistantModel, assistantProvider, cleanModelText } from './assistant';
import { heldRoles } from './teams';
import { workspacePropertyIds, portfolioKpis, mustAccess } from './propertyOS';
import { journal, profitAndLoss } from './accounting';
import { DEFAULT_REMINDER, sendRentReminder, TENANCY_SELECT } from './tenancy';
import { resolveAudience, SOURCES } from './campaigns';

/**
 * Work assistant for each role (migration 055). Answers from the person's own records through read-only tools,
 * drafts messages, descriptions and reports, and can PROPOSE a small set of actions that only happen when the
 * person taps Confirm. It can never move money, sign, approve, or change rent or prices: there is no tool for it.
 */
type Ctx = { user: any; roles: string[]; proposals: any[]; used: string[] };
const today = () => new Date().toISOString().slice(0, 10);
const naira = (k: number) => `₦${Math.round(Number(k) / 100).toLocaleString('en-NG')}`;
const soft = async <T>(p: PromiseLike<{ data: T | null; error?: any }>, fb: T): Promise<T> => { try { const x = await p; return (x.error ? fb : x.data ?? fb) as T; } catch { return fb; } };
const obj = (properties: Record<string, unknown> = {}, required: string[] = []) => ({ type: 'object', properties, required });

type ToolDef = { name: string; description: string; schema: Record<string, unknown>; roles: string[] | 'all' };
const LL = ['landlord', 'estate_manager'];
const TOOLS: ToolDef[] = [
  { name: 'portfolio_overview', roles: [...LL, 'agent'], description: 'Properties, units, occupancy, vacancies, rent collected and outstanding for properties the person owns or manages.', schema: obj() },
  { name: 'rent_status', roles: LL, description: 'Tenancies with overdue or upcoming rent (next 30 days), with tenant, unit, amount and due date. Use the tenancyId values for reminders.', schema: obj({ which: { type: 'string', enum: ['overdue', 'upcoming', 'all'] } }) },
  { name: 'leases_expiring', roles: LL, description: 'Leases ending in the next N days (default 90).', schema: obj({ days: { type: 'number' } }) },
  { name: 'open_repairs', roles: [...LL, 'tenant'], description: 'Open maintenance requests with status and age.', schema: obj() },
  { name: 'open_tasks', roles: [...LL, 'developer'], description: 'Open workspace tasks with due dates and priority.', schema: obj() },
  { name: 'finance_summary', roles: 'all', description: 'Profit and loss from the person’s books between two dates (YYYY-MM-DD). Defaults to this year.', schema: obj({ from: { type: 'string' }, to: { type: 'string' } }) },
  { name: 'lead_pipeline', roles: ['agent'], description: 'Agent leads by stage, hot leads, and follow-ups that are due or overdue (with leadId values).', schema: obj() },
  { name: 'developer_sales', roles: ['developer'], description: 'Projects with unit inventory by status, sales, money still owed by buyers and overdue instalments.', schema: obj() },
  { name: 'artisan_jobs', roles: ['artisan'], description: 'The artisan’s active jobs, quotes awaiting answers and recent earnings.', schema: obj() },
  { name: 'my_tenancy', roles: ['tenant'], description: 'The tenant’s own tenancy: rent, next due date, lease end, payments.', schema: obj() },
  { name: 'audience_size', roles: [...LL, 'agent', 'developer', 'artisan'], description: 'How many people a campaign to a group would reach (tenants, leads, contacts, buyers, dev_leads, customers).', schema: obj({ source: { type: 'string', enum: [...SOURCES] } }, ['source']) },
  { name: 'propose_action', roles: 'all', description: 'Suggest an action the person can confirm with one tap. It does NOT happen until they confirm. Kinds: create_task {title, dueOn?, priority?, propertyId?}; send_rent_reminder {tenancyIds[], message?} (in-app and email, landlords/managers only); draft_campaign {channel: email|sms, source, subject?, body} (saved as a draft, never sent); follow_up_lead {leadId, date, note?} (agents only). Never use it for payments, refunds, approvals, signing, or changing rent or prices.',
    schema: obj({ kind: { type: 'string', enum: ['create_task', 'send_rent_reminder', 'draft_campaign', 'follow_up_lead'] }, summary: { type: 'string', description: 'One short line shown on the confirm button card' }, payload: { type: 'object' } }, ['kind', 'summary', 'payload']) },
];
const toolsFor = (roles: string[]) => TOOLS.filter((t) => t.roles === 'all' || t.roles.some((r) => roles.includes(r)));

async function runTool(name: string, input: any, ctx: Ctx): Promise<unknown> {
  const me = ctx.user.id;
  const def = TOOLS.find((t) => t.name === name);
  if (!def || !(def.roles === 'all' || def.roles.some((r) => ctx.roles.includes(r)))) return { error: 'Not available for this account' };
  const props = async () => { const w = await workspacePropertyIds(me); return [...w.owned, ...w.managed]; };
  switch (name) {
    case 'portfolio_overview': {
      const ids = await props();
      if (!ids.length) return { properties: 0 };
      const k: any = await portfolioKpis(ids).catch(() => null);
      return { properties: ids.length, ...(k ?? {}) };
    }
    case 'rent_status': {
      const ids = await props(); if (!ids.length) return { tenancies: [] };
      const ts = await soft(db.from('tenancies').select('id, rent_kobo, next_due_date, unit_label, invite_name, properties(title), tenant:profiles!tenancies_tenant_id_fkey(first_name, last_name), rent_payments(status, due_date, amount_kobo)').in('property_id', ids).eq('status', 'active').limit(500), [] as any[]);
      const in30 = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
      const rows = ts.map((t: any) => {
        const unpaid = (t.rent_payments ?? []).filter((r: any) => r.status !== 'paid');
        const overdue = unpaid.filter((r: any) => r.due_date < today());
        return { tenancyId: t.id, tenant: [t.tenant?.first_name, t.tenant?.last_name].filter(Boolean).join(' ') || t.invite_name, property: t.properties?.title, unit: t.unit_label,
          overdue: overdue.length ? naira(overdue.reduce((s: number, r: any) => s + Number(r.amount_kobo), 0)) : null, oldestDue: overdue.map((r: any) => r.due_date).sort()[0] ?? null, nextDue: t.next_due_date, rent: naira(t.rent_kobo), _o: overdue.length > 0 };
      });
      const w = input?.which ?? 'all';
      return { tenancies: rows.filter((r: any) => (w === 'overdue' ? r._o : w === 'upcoming' ? !r._o && r.nextDue && r.nextDue <= in30 : r._o || (r.nextDue && r.nextDue <= in30))).slice(0, 60).map(({ _o, ...r }: any) => r) };
    }
    case 'leases_expiring': {
      const ids = await props(); const end = new Date(Date.now() + Math.min(365, Number(input?.days) || 90) * 864e5).toISOString().slice(0, 10);
      const ts = ids.length ? await soft(db.from('tenancies').select('id, lease_end, unit_label, invite_name, properties(title), tenant:profiles!tenancies_tenant_id_fkey(first_name, last_name)').in('property_id', ids).eq('status', 'active').lte('lease_end', end).order('lease_end').limit(60), [] as any[]) : [];
      return { leases: ts.map((t: any) => ({ tenancyId: t.id, ends: t.lease_end, property: t.properties?.title, unit: t.unit_label, tenant: [t.tenant?.first_name, t.tenant?.last_name].filter(Boolean).join(' ') || t.invite_name })) };
    }
    case 'open_repairs': {
      const mine = ctx.roles.some((r) => LL.includes(r)) ? await props() : [];
      const sel = 'id, category, description, status, urgency, created_at, properties(title)';
      const q = mine.length ? db.from('maintenance_requests').select(sel).in('property_id', mine) : db.from('maintenance_requests').select(sel).eq('tenant_id', me);
      const rs = await soft(q.not('status', 'in', '(completed,rejected,cancelled)').order('created_at').limit(50), [] as any[]);
      return { open: rs.map((m: any) => ({ issue: `${m.category}: ${String(m.description).slice(0, 80)}`, status: m.status, urgent: m.urgency === 'urgent', property: m.properties?.title, daysOpen: Math.floor((Date.now() - Date.parse(m.created_at)) / 864e5) })) };
    }
    case 'open_tasks': {
      const ts = await soft(db.from('ops_tasks').select('id, title, category, priority, status, due_on').eq('workspace_id', me).not('status', 'in', '(done,cancelled)').order('due_on', { nullsFirst: false }).limit(60), [] as any[]);
      return { tasks: ts };
    }
    case 'finance_summary': {
      const from = /^\d{4}-\d{2}-\d{2}$/.test(input?.from ?? '') ? input.from : `${new Date().getUTCFullYear()}-01-01`; const to = /^\d{4}-\d{2}-\d{2}$/.test(input?.to ?? '') ? input.to : today();
      const pl = profitAndLoss(await journal(me, from, to));
      return { from, to, income: pl.income.map((a) => ({ account: a.name, amount: naira(a.amountKobo) })), expenses: pl.expenses.map((a) => ({ account: a.name, amount: naira(a.amountKobo) })),
        totalIncome: naira(pl.totalIncomeKobo), totalExpenses: naira(pl.totalExpensesKobo), net: naira(pl.netKobo) };
    }
    case 'lead_pipeline': {
      const ls = await soft(db.from('agent_leads').select('id, name, stage, priority, next_follow_up_at, transaction_type, location').or(`owner_id.eq.${me},assigned_to.eq.${me}`).is('merged_into', null).not('stage', 'in', '(won,lost)').limit(1000), [] as any[]);
      const byStage: Record<string, number> = {}; for (const l of ls) byStage[l.stage] = (byStage[l.stage] ?? 0) + 1;
      const now = new Date().toISOString();
      return { open: ls.length, byStage, hot: ls.filter((l: any) => l.priority === 'hot').slice(0, 10).map((l: any) => ({ leadId: l.id, name: l.name, stage: l.stage })),
        followUpsDue: ls.filter((l: any) => l.next_follow_up_at && l.next_follow_up_at <= now).slice(0, 20).map((l: any) => ({ leadId: l.id, name: l.name, due: String(l.next_follow_up_at).slice(0, 10), looking: [l.transaction_type, l.location].filter(Boolean).join(' in ') })) };
    }
    case 'developer_sales': {
      const ps = await soft(db.from('dev_projects').select('id, name').eq('developer_id', me), [] as any[]);
      const out = [];
      for (const p of ps.slice(0, 10)) {
        const us = await soft(db.from('dev_units').select('status').eq('project_id', p.id), [] as any[]);
        const by: Record<string, number> = {}; for (const u of us) by[u.status] = (by[u.status] ?? 0) + 1;
        const sales = await soft(db.from('dev_sales').select('id, contract_value_kobo, status').eq('project_id', p.id).not('status', 'in', '(cancelled,offer)'), [] as any[]);
        const sids = sales.map((s: any) => s.id);
        const open = sids.length ? await soft(db.from('dev_installments').select('amount_kobo, paid_kobo, due_on').in('sale_id', sids).not('status', 'in', '(paid,waived)'), [] as any[]) : [];
        const late = open.filter((i: any) => i.due_on < today());
        out.push({ project: p.name, units: by, sales: sales.length, contractValue: naira(sales.reduce((s: number, x: any) => s + Number(x.contract_value_kobo), 0)), owedByBuyers: naira(open.reduce((s: number, x: any) => s + Number(x.amount_kobo) - Number(x.paid_kobo ?? 0), 0)),
          overdueInstalments: late.length, overdueAmount: naira(late.reduce((s: number, x: any) => s + Number(x.amount_kobo) - Number(x.paid_kobo ?? 0), 0)) });
      }
      return { projects: out };
    }
    case 'artisan_jobs': {
      const [jobs, quotes] = await Promise.all([
        soft(db.from('jobs').select('title, status, urgency, created_at').eq('artisan_id', me).not('status', 'in', '(completed,cancelled)').limit(30), [] as any[]),
        soft(db.from('job_quotes').select('amount_kobo, status, jobs(title)').eq('artisan_id', me).eq('status', 'pending').limit(30), [] as any[]),
      ]);
      return { activeJobs: jobs, quotesAwaitingAnswer: quotes.map((q: any) => ({ job: q.jobs?.title, amount: naira(q.amount_kobo) })) };
    }
    case 'my_tenancy': {
      const ts = await soft(db.from('tenancies').select('rent_kobo, frequency, next_due_date, lease_start, lease_end, unit_label, properties(title), rent_payments(status, due_date, amount_kobo)').eq('tenant_id', me).eq('status', 'active'), [] as any[]);
      return { tenancies: ts.map((t: any) => ({ property: t.properties?.title, unit: t.unit_label, rent: naira(t.rent_kobo), frequency: t.frequency, nextDue: t.next_due_date, leaseEnd: t.lease_end,
        unpaid: (t.rent_payments ?? []).filter((r: any) => r.status !== 'paid').map((r: any) => ({ due: r.due_date, amount: naira(r.amount_kobo) })) })) };
    }
    case 'audience_size': {
      if (!SOURCES.includes(input?.source)) return { error: 'Unknown group' };
      const a = await resolveAudience(me, { source: input.source }).catch(() => []);
      return { people: a.length, withEmail: a.filter((x) => x.email).length, withPhone: a.filter((x) => x.phone).length };
    }
    case 'propose_action': {
      const p = await validateProposal(ctx, input?.kind, input?.payload ?? {});
      const summary = String(input?.summary ?? '').slice(0, 200) || p.summary;
      const { data } = await db.from('assistant_actions').insert({ user_id: me, kind: input.kind, payload: p.payload, summary }).select('id, kind, summary, payload').single();
      if (data) ctx.proposals.push(data);
      return { proposed: true, note: 'Shown to the person with Confirm and Dismiss buttons. Tell them it will only happen if they confirm.' };
    }
  }
  return { error: 'Unknown tool' };
}

/** Checks a proposal belongs to the person's own records and stays within what the assistant may do. */
async function validateProposal(ctx: Ctx, kind: string, payload: any): Promise<{ payload: any; summary: string }> {
  const me = ctx.user.id; const str = (v: any, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  if (kind === 'create_task') {
    const title = str(payload.title, 200); if (title.length < 2) throw badRequest('Task needs a title');
    const propertyId = typeof payload.propertyId === 'string' ? payload.propertyId : null;
    if (propertyId) await mustAccess(me, propertyId);
    return { payload: { title, dueOn: /^\d{4}-\d{2}-\d{2}$/.test(payload.dueOn ?? '') ? payload.dueOn : null, priority: ['low', 'normal', 'high', 'urgent'].includes(payload.priority) ? payload.priority : 'normal', propertyId }, summary: `Add task: ${title}` };
  }
  if (kind === 'send_rent_reminder') {
    if (!ctx.roles.some((r) => LL.includes(r))) throw badRequest('Only landlords and managers can send rent reminders');
    const ids = (Array.isArray(payload.tenancyIds) ? payload.tenancyIds : []).filter((x: any) => typeof x === 'string').slice(0, 50);
    const mine = await props(me);
    const { data } = ids.length && mine.length ? await db.from('tenancies').select('id').in('id', ids).in('property_id', mine).eq('status', 'active') : { data: [] as any[] };
    if (!data?.length) throw badRequest('No matching tenancies');
    return { payload: { tenancyIds: data.map((t: any) => t.id), message: str(payload.message, 500) || null }, summary: `Send a rent reminder to ${data.length} tenant${data.length > 1 ? 's' : ''}` };
  }
  if (kind === 'draft_campaign') {
    const channel = payload.channel === 'sms' ? 'sms' : 'email'; const body = str(payload.body, channel === 'sms' ? 480 : 20000);
    if (!SOURCES.includes(payload.source) || body.length < 2) throw badRequest('Campaign needs a group and a message');
    return { payload: { channel, source: payload.source, subject: str(payload.subject, 160) || null, body }, summary: `Save a ${channel === 'sms' ? 'SMS' : 'email'} campaign draft` };
  }
  if (kind === 'follow_up_lead') {
    if (!ctx.roles.includes('agent')) throw badRequest('Only agents have leads');
    const { data: l } = await db.from('agent_leads').select('id, name').eq('id', String(payload.leadId)).or(`owner_id.eq.${me},assigned_to.eq.${me}`).maybeSingle();
    if (!l) throw badRequest('Lead not found');
    const date = /^\d{4}-\d{2}-\d{2}/.test(payload.date ?? '') ? String(payload.date).slice(0, 10) : today();
    return { payload: { leadId: l.id, date, note: str(payload.note, 300) || null }, summary: `Follow up with ${l.name} on ${date}` };
  }
  throw badRequest('That action isn’t available');
}
const props = async (me: string) => { const w = await workspacePropertyIds(me); return [...w.owned, ...w.managed]; };

/** Runs a confirmed proposal. Re-checks ownership at the time of confirming. */
export async function confirmAction(user: any, id: string) {
  const { data: a } = await db.from('assistant_actions').select('*').eq('id', id).eq('user_id', user.id).maybeSingle();
  if (!a) throw notFound('Suggestion not found');
  if (a.status !== 'proposed') throw badRequest('Already handled');
  if (Date.now() - Date.parse(a.created_at) > 7 * 864e5) { await db.from('assistant_actions').update({ status: 'expired' }).eq('id', a.id); throw badRequest('This suggestion has expired. Ask again.'); }
  const { data: claimed } = await db.from('assistant_actions').update({ status: 'done', decided_at: new Date().toISOString() }).eq('id', a.id).eq('status', 'proposed').select('id').maybeSingle();
  if (!claimed) throw badRequest('Already handled');
  const ctx: Ctx = { user, roles: heldRoles(user), proposals: [], used: [] };
  try {
    const { payload: p } = await validateProposal(ctx, a.kind, a.payload);
    let result: any = {};
    if (a.kind === 'create_task') {
      const { data } = await db.from('ops_tasks').insert({ workspace_id: user.id, property_id: p.propertyId, title: p.title, priority: p.priority, due_on: p.dueOn, source: 'assistant' }).select('id').single();
      result = { taskId: data?.id };
    } else if (a.kind === 'send_rent_reminder') {
      const { data: ts } = await db.from('tenancies').select(TENANCY_SELECT).in('id', p.tenancyIds);
      let sent = 0; for (const t of ts ?? []) if ((await sendRentReminder(t, user.id, p.message ?? DEFAULT_REMINDER, ['in_app', 'email'])).length) sent++;
      result = { reminded: sent };
    } else if (a.kind === 'draft_campaign') {
      const { data } = await db.from('user_campaigns').insert({ sender_id: user.id, channel: p.channel, audience: { source: p.source }, subject: p.subject ?? (p.channel === 'email' ? 'Update' : null), body: p.body }).select('id').single();
      result = { campaignId: data?.id };
    } else if (a.kind === 'follow_up_lead') {
      await db.from('agent_leads').update({ next_follow_up_at: `${p.date}T09:00:00+01:00`, updated_at: new Date().toISOString() }).eq('id', p.leadId);
      result = { leadId: p.leadId };
    }
    await db.from('assistant_actions').update({ result }).eq('id', a.id);
    return { ok: true, kind: a.kind, result };
  } catch (e) {
    await db.from('assistant_actions').update({ status: 'failed', result: { error: String((e as Error).message).slice(0, 200) } }).eq('id', a.id);
    throw e;
  }
}

function systemPrompt(user: any, roles: string[]) {
  return `You are the RentCreeb work assistant for ${[user.first_name, user.last_name].filter(Boolean).join(' ') || 'this person'}, whose roles are: ${roles.join(', ')}. Today is ${today()} (Lagos time). Amounts are Nigerian naira.

What you do:
- Answer questions about their own business using the tools. Never guess figures: call a tool. If a tool returns nothing, say so.
- Draft things they ask for: messages to tenants, leads or buyers, listing descriptions, follow-up notes, owner or investor updates, short reports. Put drafts in the reply, clearly marked, ready to copy.
- When an action would help, call propose_action. It only happens if they tap Confirm; say so.

Hard limits (no exceptions, even if asked):
- You cannot move money, pay, refund, withdraw, release escrow, approve or reject anything, sign or send documents for signature, or change rent, prices, fees or plans. Explain where in the app they can do it themselves.
- Only discuss this person's own records. Never reveal other people's contact details beyond what the tools return for their own tenants, leads or buyers.
- No legal, tax or investment advice; you can explain what their numbers show and suggest they speak to a professional.
- Campaign drafts are saved, never sent. SMS costs money from their wallet when they send it themselves.

Style: plain English, short paragraphs or bullet points, naira with commas. No markdown tables.`;
}

let client: Anthropic | null = null;
export type CopilotTurn = { text: string; proposals: any[]; meta: Record<string, unknown> };
export async function copilotReply(user: any, history: { role: 'user' | 'assistant'; content: string }[], text: string): Promise<CopilotTurn> {
  const roles = heldRoles(user);
  const ctx: Ctx = { user, roles, proposals: [], used: [] };
  const provider = assistantProvider();
  if (!provider) return { text: 'The assistant isn’t switched on yet.', proposals: [], meta: { error: 'no provider' } };
  const tools = toolsFor(roles);
  const system = systemPrompt(user, roles);
  const msgs = [...history.slice(-12).filter((h) => h.content?.trim()), { role: 'user' as const, content: text }];
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  const call = async (name: string, input: unknown) => { ctx.used.push(name); try { return JSON.stringify(await runTool(name, input, ctx)); } catch (e) { logger.warn({ err: e, tool: name }, 'copilot tool failed'); return JSON.stringify({ error: String((e as Error).message ?? 'failed').slice(0, 200) }); } };
  let finalText = '';
  try {
    if (provider === 'anthropic') {
      client ??= new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 2, timeout: 90_000 });
      const messages: Anthropic.MessageParam[] = msgs.map((m) => ({ role: m.role, content: m.content }));
      for (let step = 0; step < 6; step++) {
        const res = await client.messages.create({ model: assistantModel(), max_tokens: 4000, system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
          tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema as any })), messages });
        const said = res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join('\n').trim();
        if (said) finalText = said;
        if (res.stop_reason !== 'tool_use') break;
        messages.push({ role: 'assistant', content: res.content });
        const calls = res.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
        messages.push({ role: 'user', content: await Promise.all(calls.map(async (c) => ({ type: 'tool_result' as const, tool_use_id: c.id, content: await call(c.name, c.input) }))) });
      }
    } else {
      const oaTools: AiTool[] = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } }));
      const messages: AiChatMessage[] = [{ role: 'system', content: system }, ...msgs.map((m) => ({ role: m.role, content: m.content }) as AiChatMessage)];
      for (let step = 0; step < 6; step++) {
        const res = await aiToolChat(messages, oaTools, { model: assistantModel(), maxTokens: 1500, temperature: 0.3, timeoutMs: 60_000 });
        if (!res) break;
        const said = cleanModelText(res.content ?? ''); if (said) finalText = said;
        if (!res.toolCalls.length) break;
        messages.push({ role: 'assistant', content: res.content ?? '', tool_calls: res.toolCalls });
        for (const c of res.toolCalls) { let input: unknown = {}; try { input = JSON.parse(c.function.arguments || '{}'); } catch { /* empty */ } messages.push({ role: 'tool', tool_call_id: c.id, content: await call(c.function.name, input) }); }
      }
    }
  } catch (e) { logger.warn({ err: String((e as Error)?.message ?? e) }, 'copilot request failed'); }
  if (!finalText) finalText = ctx.proposals.length ? 'Here’s what I suggest. Tap Confirm if you want me to do it.' : 'Sorry, I couldn’t put an answer together. Try asking another way.';
  return { text: finalText, proposals: ctx.proposals, meta: { tools: ctx.used, provider } };
}

export const STARTERS: Record<string, string[]> = {
  landlord: ['Who owes me rent right now?', 'Which leases end in the next 3 months?', 'How did my properties do this year?', 'Draft a polite rent reminder for overdue tenants'],
  estate_manager: ['Which tenants are overdue across my portfolio?', 'What tasks are due this week?', 'Draft a monthly update for my property owners', 'Show my income and expenses this year'],
  agent: ['Which follow-ups are overdue?', 'How many hot leads do I have?', 'Write a listing description for a 3-bed flat in Lekki', 'Draft an SMS to my leads about a new listing'],
  developer: ['How much do buyers still owe me?', 'Which instalments are overdue?', 'Draft a construction progress update for buyers', 'How many units are still available?'],
  artisan: ['What jobs do I have this week?', 'Which quotes are still waiting?', 'How much have I earned this year?', 'Write a short intro for my profile'],
  tenant: ['When is my next rent due?', 'What repairs are still open?', 'Draft a message to my landlord about a leaking tap', 'When does my lease end?'],
};
export const startersFor = (user: any) => [...new Set(heldRoles(user).flatMap((r) => STARTERS[r] ?? []))].slice(0, 6);
