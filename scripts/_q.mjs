import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const { data: p } = await db.from('profiles').select('id, first_name, last_name, email, role, nin_verified').or('email.ilike.%@rentcreeb.test,email.ilike.%rentcreeb%').order('email');
for (const x of p ?? []) console.log(x.id, x.role, x.nin_verified ? 'NIN' : '-', x.email, x.first_name, x.last_name);
const { data: t } = await db.from('tenancies').select('id, tenant_id, landlord_id, property_id, status, rent_kobo, frequency, lease_start, lease_end, properties(title, area, state, bedrooms, bathrooms, address, property_type)').eq('status', 'active').limit(12);
for (const x of t ?? []) console.log('TEN', x.id, String(x.tenant_id).slice(0,8), x.landlord_id.slice(0,8), x.property_id, x.rent_kobo, x.frequency, x.lease_start, x.lease_end, x.properties?.title, '|', x.properties?.area, x.properties?.bedrooms);
const { data: props } = await db.from('properties').select('id, owner_id, title, area, state, bedrooms, bathrooms, price_kobo, listed_in, status, address').eq('owner_id', '11111111-1111-4111-8111-111111111111').limit(12);
for (const x of props ?? []) console.log('PROP', x.id, x.title, x.area, x.bedrooms, x.price_kobo, x.listed_in, x.status);
