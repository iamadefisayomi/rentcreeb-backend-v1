const { db } = await import('./src/lib/supabase.ts');
const { confirmPayment } = await import('./src/services/paymentProcessor.ts');
const { data: rows } = await db.from('payments').select('id, reference').eq('purpose', 'nin_verification').eq('status', 'pending').gte('created_at', new Date(Date.now() - 3 * 3600_000).toISOString());
for (const r of rows ?? []) { const out = await confirmPayment(r.reference).catch((e: any) => 'error: ' + e.message); const { data } = await db.from('payments').select('status, used_at').eq('id', r.id).single(); console.log('confirmed →', JSON.stringify(data), typeof out === 'string' ? out : ''); }
process.exit(0);
