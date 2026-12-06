import 'dotenv/config';
import express from 'express';
import { mountOversight } from '../src/routes/admin/oversight';
const app = express(); app.use(express.json());
const r = express.Router(); (r as any).use((req: any, _res: any, next: any) => { req.user = { id: '00000000-0000-0000-0000-000000000000' }; next(); }); mountOversight(r); app.use(r);
app.use((err: any, _req: any, res: any, _n: any) => res.status(500).json({ error: err.message }));
const s = app.listen(0, async () => {
  const port = (s.address() as any).port; const g = async (p: string) => (await fetch(`http://localhost:${port}${p}`)).json();
  const i: any = await g('/issues'); console.log('issues total', i.total, 'skipped', i.skipped, i.error ?? ''); console.log(i.counts);
  for (const x of (i.issues ?? []).slice(0, 6)) console.log(' -', x.label, '|', x.title?.slice(0, 50), '|', x.status, '|', x.raisedBy?.name);
  const m: any = await g('/maintenance?status=all'); console.log('maintenance', m.total, m.counts, m.error ?? '');
  if (m.tickets?.[0]) { const d: any = await g('/maintenance/' + m.tickets[0].id); console.log('detail', d.ticket?.ticket_no, 'events', d.events?.length, 'media', d.media?.length, 'jobs', d.jobs?.length, d.error ?? ''); }
  for (const k of ['shortlets','utilities','leases','screening','roommates','job_invoices','business_docs']) { const a: any = await g('/activity?kind=' + k); console.log('activity', k, a.total, a.unavailable ?? a.error ?? '', a.rows?.[0] ? JSON.stringify(a.rows[0]).slice(0, 140) : ''); }
  s.close(); process.exit(0);
});
