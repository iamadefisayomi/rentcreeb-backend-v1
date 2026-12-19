import { Router } from 'express';
import { z } from 'zod';
import { db } from '../lib/supabase';
import { uuid } from '../lib/common';
import { badRequest, notFound } from '../lib/errors';
import { authenticate, requireRole } from '../middleware/auth';
import { listingTrust, userTrust } from '../services/trust';

/**
 * Trust levels and the Trust Centre (migration 048, master plan §13).
 * Public: a person's levels, a listing's Trust Centre. Owners: ask RentCreeb to review business documents or
 * listing authority (admins decide in the dashboard).
 */
const r = Router();

r.get('/users/:id', async (req, res) => {
  const t = await userTrust(uuid.parse(req.params.id));
  if (!t) throw notFound('Person not found');
  res.json(t);
});

r.get('/listings/:id', async (req, res) => {
  const t = await listingTrust(uuid.parse(req.params.id));
  if (!t) throw notFound('Listing not found');
  res.json(t);
});

/** Ask for business verification: needs a CAC certificate or a professional licence in My Documents first. */
r.post('/business', authenticate, requireRole('agent', 'landlord', 'estate_manager', 'developer', 'artisan'), async (req, res) => {
  const { note } = z.object({ note: z.string().trim().max(200).optional() }).parse(req.body ?? {});
  const { count } = await db.from('user_documents').select('id', { count: 'exact', head: true }).eq('user_id', req.user.id).in('category', ['cac', 'license']);
  if (!count) throw badRequest('Upload your CAC certificate or professional licence in My Documents first', 'NO_DOCUMENTS');
  if ((req.user as any).business_status === 'verified') throw badRequest('Your business is already verified', 'ALREADY_VERIFIED');
  await db.from('profiles').update({ business_status: 'submitted', business_note: note ?? null }).eq('id', req.user.id);
  res.json({ status: 'submitted', message: 'Thanks. RentCreeb will review your business documents, usually within 2 working days.' });
});

/** Ask for listing-authority review: say how you're allowed to advertise it; upload the title / mandate as a property document. */
r.post('/listings/:id/authority', authenticate, requireRole('agent', 'landlord', 'estate_manager'), async (req, res) => {
  const id = uuid.parse(req.params.id);
  const b = z.object({ basis: z.enum(['owner', 'agent_mandate', 'manager_contract']), note: z.string().trim().max(300).optional() }).parse(req.body);
  const { data: p } = await db.from('properties').select('id, owner_id, authority_status').eq('id', id).maybeSingle();
  if (!p || p.owner_id !== req.user.id) throw notFound('Listing not found');
  const { count } = await db.from('property_documents').select('id', { count: 'exact', head: true }).eq('property_id', id).in('doc_type', ['title', 'authority', 'agreement']);
  // A mandate the owner signed on RentCreeb (Agreement → owner's authority) counts as the written authority.
  const { count: signed } = b.basis === 'owner' ? { count: 0 } : await db.from('agreement_documents').select('id', { count: 'exact', head: true }).eq('subject_type', 'listing_authority').eq('subject_id', id).eq('status', 'signed').then((x) => x, () => ({ count: 0 }));
  if (!count && !signed) throw badRequest(b.basis === 'owner' ? 'Upload a title document (C of O, deed, survey…) for this property first' : 'Upload the owner’s written authority (mandate / letter), or have the owner sign one on RentCreeb, first', 'NO_DOCUMENTS');
  await db.from('properties').update({ authority_status: 'submitted', authority_basis: b.basis, authority_note: b.note ?? null }).eq('id', id);
  res.json({ status: 'submitted', message: 'Thanks. RentCreeb will review your authority documents.' });
});

export default r;
