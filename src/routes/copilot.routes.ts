import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { db } from '../lib/supabase';
import { HttpError } from '../lib/errors';
import { uuid } from '../lib/common';
import { authenticate } from '../middleware/auth';
import { takeAiQuota, giveBackAiQuota } from '../services/aiQuota';
import { assistantProvider } from '../services/assistant';
import { confirmAction, copilotReply, startersFor } from '../services/copilot';

/** Role work assistant (migration 055): answers + drafts; proposed actions run only after the person confirms. */
const r = Router();
const U: RequestHandler[] = [authenticate];
const DAILY = () => Number(process.env.COPILOT_DAILY_LIMIT ?? 40);

r.get('/status', ...U, (req, res) => { res.json({ enabled: !!assistantProvider(), starters: startersFor(req.user), dailyLimit: DAILY() }); });
r.post('/ask', ...U, async (req, res) => {
  const b = z.object({ text: z.string().trim().min(1).max(2000), history: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(8000) })).max(24).default([]) }).parse(req.body);
  if (!assistantProvider()) throw new HttpError(503, 'The assistant isn’t switched on yet.', 'NOT_CONFIGURED');
  if (!(await takeAiQuota(req.user.id, 'copilot', DAILY()))) throw new HttpError(429, `You’ve reached today’s limit of ${DAILY()} questions. It resets at midnight.`, 'AI_LIMIT');
  const out = await copilotReply(req.user, b.history, b.text);
  if (out.meta.error) await giveBackAiQuota(req.user.id, 'copilot');
  res.json({ text: out.text, proposals: out.proposals });
});
r.get('/actions', ...U, async (req, res) => {
  const { data } = await db.from('assistant_actions').select('id, kind, summary, payload, status, result, created_at').eq('user_id', req.user.id).order('created_at', { ascending: false }).limit(30).then((x) => x, () => ({ data: [] as any[] }));
  res.json({ actions: data ?? [] });
});
r.post('/actions/:id/confirm', ...U, async (req, res) => { res.json(await confirmAction(req.user, uuid.parse(req.params.id))); });
r.post('/actions/:id/dismiss', ...U, async (req, res) => {
  await db.from('assistant_actions').update({ status: 'dismissed', decided_at: new Date().toISOString() }).eq('id', uuid.parse(req.params.id)).eq('user_id', req.user.id).eq('status', 'proposed');
  res.json({ ok: true });
});

export default r;
