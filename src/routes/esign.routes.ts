import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { uuid } from '../lib/common';
import { authenticate } from '../middleware/auth';
import { rateKey } from '../middleware/webRateKey';
import { esignRecall, esignSend, esignSignedPdf, esignStatus } from '../services/esign';

/**
 * Zoho Sign for agreements (migration 072), on /esign/:type/:id where type is lease or agreement_doc:
 *   GET   status (parties)   POST send (issuer)   POST recall (issuer)   GET signed.pdf (parties, once completed)
 */
const r = Router();
r.use(authenticate);
const sendLimit = rateLimit({ windowMs: 60 * 60 * 1000, limit: 10, keyGenerator: rateKey, standardHeaders: true, legacyHeaders: false });
const params = (p: any) => ({ type: z.enum(['lease', 'agreement_doc']).parse(p.type), id: uuid.parse(p.id) });

r.get('/:type/:id', async (req, res) => {
  const { type, id } = params(req.params);
  res.json(await esignStatus(type, id, req.user.id));
});
r.post('/:type/:id/send', sendLimit, async (req, res) => {
  const { type, id } = params(req.params);
  res.status(201).json({ request: await esignSend(type, id, req.user.id) });
});
r.post('/:type/:id/recall', async (req, res) => {
  const { type, id } = params(req.params);
  await esignRecall(type, id, req.user.id);
  res.status(204).end();
});
r.get('/:type/:id/signed.pdf', async (req, res) => {
  const { type, id } = params(req.params);
  const { pdf, title } = await esignSignedPdf(type, id, req.user.id);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${title.replace(/[^\w -]/g, '').slice(0, 60) || 'agreement'}-signed.pdf"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.end(pdf);
});

export default r;
