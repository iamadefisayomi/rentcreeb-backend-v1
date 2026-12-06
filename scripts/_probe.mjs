import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const t0 = Date.now();
const { data, error } = await db.from('support_tickets').select('id, kind, status, awaiting, assigned_to, conversation_id, priority, created_at, last_message_at, subject').order('created_at', { ascending: false }).limit(30);
console.log('tickets', error?.message ?? '', (Date.now()-t0)+'ms');
for (const x of data ?? []) console.log(x.created_at.slice(0,16), x.kind, x.status, 'awaiting=' + x.awaiting, 'conv=' + !!x.conversation_id, x.priority, '|', x.subject);
const adm = await db.from('support_tickets').select(`*, user:profiles!support_tickets_user_id_fkey(id), assignee:profiles!support_tickets_assigned_to_fkey(id)`, { count: 'exact' }).range(0, 4);
console.log('admin select:', adm.error?.message ?? `ok count=${adm.count}`);
for (const t of ['co_tenancy_listings','support_cases','reports','job_disputes','app_feedback']) { const r = await db.from(t).select('*', { count: 'exact', head: true }); console.log(t, r.error ? 'ERR ' + r.error.message : r.count); }
