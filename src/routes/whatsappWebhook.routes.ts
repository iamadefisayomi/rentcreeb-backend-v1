import { Router } from 'express';
import { timingSafeEqual } from 'crypto';
import { db } from '../lib/supabase';
import { logger } from '../lib/logger';
import { validWhatsappSignature } from '../lib/whatsapp';
import { resolvePrefs } from '../services/notify';

/**
 * Meta WhatsApp Cloud API webhook (set in Meta's app dashboard → WhatsApp → Configuration):
 *   GET  /webhooks/whatsapp   verification handshake (WHATSAPP_VERIFY_TOKEN)
 *   POST /webhooks/whatsapp   signed events: someone replying STOP turns WhatsApp alerts off, START back on;
 *                             failed deliveries are logged.
 */
const r = Router();

r.get('/', (req, res) => {
  const want = process.env.WHATSAPP_VERIFY_TOKEN?.trim();
  const got = String(req.query['hub.verify_token'] ?? '');
  const ok = !!want && req.query['hub.mode'] === 'subscribe' && got.length === want.length && timingSafeEqual(Buffer.from(got), Buffer.from(want));
  if (!ok) return void res.status(403).end();
  res.type('text/plain').send(String(req.query['hub.challenge'] ?? '').slice(0, 200));
});

async function setWhatsapp(from: string, on: boolean) {
  const phone = `+${String(from).replace(/\D/g, '')}`;
  const { data: p } = await db.from('profiles').select('id, notification_prefs').eq('phone', phone).maybeSingle();
  if (!p) return;
  await db.from('profiles').update({ notification_prefs: { ...resolvePrefs(p.notification_prefs), channel_whatsapp: on } }).eq('id', p.id);
  logger.info({ uid: p.id, on }, 'whatsapp alerts switched by reply');
}

r.post('/', async (req: any, res) => {
  if (!validWhatsappSignature(req.rawBody ?? Buffer.from(''), req.get('x-hub-signature-256'))) return void res.status(401).end();
  res.status(200).end(); // answer at once; Meta retries slow webhooks
  try {
    for (const entry of req.body?.entry ?? [])
      for (const change of entry.changes ?? []) {
        const v = change.value ?? {};
        for (const m of v.messages ?? []) {
          const text = String(m.text?.body ?? m.button?.text ?? '').trim().toUpperCase();
          if (/^(STOP|UNSUBSCRIBE|STOP ALERTS)$/.test(text)) await setWhatsapp(m.from, false);
          else if (/^(START|SUBSCRIBE)$/.test(text)) await setWhatsapp(m.from, true);
        }
        for (const s of v.statuses ?? [])
          if (s.status === 'failed') logger.warn({ code: s.errors?.[0]?.code, title: s.errors?.[0]?.title }, 'whatsapp delivery failed');
      }
  } catch (err) {
    logger.error({ err }, 'whatsapp webhook handling failed');
  }
});

export default r;
