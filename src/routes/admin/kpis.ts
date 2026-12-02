import type { Router } from 'express';
import { z } from 'zod';
import { db } from '../../lib/supabase';

/**
 * KPI dashboard (master plan §23): acquisition, supply, demand, marketplace, SaaS, shortlets, RentKeepa, finance, trust.
 * GMV, platform revenue and partner payouts are reported separately (§3: only RentCreeb's earned fees are revenue).
 * Every figure degrades to null when its table / migration isn't there yet.
 */
export function mountKpis(r: Router) {
  r.get('/kpis', async (req, res) => {
    const { days } = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }).parse(req.query);
    const since = new Date(Date.now() - days * 864e5).toISOString();
    const safe = async <T>(fn: () => Promise<T>): Promise<T | null> => { try { return await fn(); } catch { return null; } };
    const count = (table: string, build: (q: any) => any = (q) => q) => safe(async () => {
      const { count: n, error } = await build(db.from(table).select('*', { count: 'exact', head: true }));
      if (error) throw error; return n ?? 0;
    });
    const rows = <T = any>(table: string, cols: string, build: (q: any) => any = (q) => q, limit = 20000) => safe(async () => {
      const { data, error } = await build(db.from(table).select(cols)).limit(limit);
      if (error) throw error; return (data ?? []) as T[];
    });
    const sum = (xs: any[] | null, k: string) => (xs ?? []).reduce((s, x) => s + Number(x[k] ?? 0), 0);

    const [signups, roleRows, referrals, liveListings, newListings, verifiedListings, liveStays, artisans, views, saves, inspections, inspDone, inspCancelled,
      jobEsc, inspEsc, jobsDone, subs, payments, stays, rentkeepa, ninVerified, profilesTotal, bizVerified, authorityReviewed, openReports, promos] = await Promise.all([
      count('profiles', (q) => q.gte('created_at', since)),
      rows('profiles', 'role', (q) => q.gte('created_at', since)),
      count('referrals', (q) => q.gte('created_at', since)),
      count('properties', (q) => q.eq('status', 'approved')),
      count('properties', (q) => q.gte('created_at', since)),
      count('properties', (q) => q.eq('status', 'approved').eq('is_verified', true)),
      count('properties', (q) => q.eq('status', 'approved').eq('listed_in', 'short-let')),
      count('artisan_profiles', (q) => q.eq('review_status', 'approved')),
      count('property_views', (q) => q.gte('created_at', since)),
      count('saved_properties', (q) => q.gte('created_at', since)),
      count('bookings', (q) => q.gte('created_at', since)),
      count('bookings', (q) => q.eq('status', 'completed').gte('scheduled_at', since)),
      count('bookings', (q) => q.in('status', ['cancelled', 'refunded']).gte('created_at', since)),
      rows('escrows', 'amount_kobo, fee_kobo, status', (q) => q.eq('kind', 'job').eq('status', 'released').gte('released_at', since)),
      rows('escrows', 'amount_kobo, fee_kobo', (q) => q.eq('kind', 'inspection').eq('status', 'released').gte('released_at', since)),
      count('jobs', (q) => q.eq('status', 'completed').gte('updated_at', since)),
      rows('subscriptions', 'billing_cycle, extra_units, subscription_plans(price_kobo, yearly_price_kobo, audience)', (q) => q.eq('status', 'active').gt('expires_at', new Date().toISOString())),
      rows('payments', 'purpose, amount_kobo', (q) => q.eq('status', 'success').gte('paid_at', since)),
      rows('shortlet_bookings', 'status, nights, accommodation_kobo, commission_kobo, service_fee_kobo, created_at', (q) => q.gte('created_at', since)),
      rows('rentsave_plans', 'saved_kobo, status', (q) => q.in('status', ['active', 'paused'])),
      count('profiles', (q) => q.eq('nin_verified', true)),
      count('profiles'),
      count('profiles', (q) => q.eq('business_status', 'verified')),
      count('properties', (q) => q.eq('authority_status', 'reviewed')),
      count('reports', (q) => q.in('status', ['open', 'investigating'])),
      rows('promotions', 'price_kobo, paid_with', (q) => q.gte('created_at', since).in('status', ['active', 'expired'])),
    ]);

    const roleMix: Record<string, number> = {};
    for (const r1 of roleRows ?? []) roleMix[r1.role] = (roleMix[r1.role] ?? 0) + 1;
    // MRR: each active paid subscription as a monthly amount (yearly ÷ 12).
    const mrrBy: Record<string, number> = {};
    for (const s of subs ?? []) {
      const p = s.subscription_plans; if (!p || !Number(p.price_kobo)) continue;
      const monthly = s.billing_cycle === 'yearly' ? Number(p.yearly_price_kobo ?? Number(p.price_kobo) * 10) / 12 : Number(p.price_kobo);
      const k = p.audience ?? 'agent'; mrrBy[k] = (mrrBy[k] ?? 0) + Math.round(monthly);
    }
    const mrr = Object.values(mrrBy).reduce((a, b) => a + b, 0);
    const pay = payments ?? [];
    const by = (purpose: string) => pay.filter((p: any) => p.purpose === purpose).reduce((s: number, p: any) => s + Number(p.amount_kobo), 0);
    const st = stays ?? [];
    const staysDone = st.filter((x: any) => x.status === 'completed' || x.status === 'confirmed');
    const nights = sum(staysDone, 'nights');
    const fees = {
      inspections: sum(inspEsc, 'fee_kobo'), artisanJobs: sum(jobEsc, 'fee_kobo'),
      shortlets: sum(staysDone, 'commission_kobo') + sum(staysDone, 'service_fee_kobo'),
      subscriptions: by('subscription'), promotions: by('promotion'), idChecks: by('nin_verification'),
    };
    res.json({
      days, generatedAt: new Date().toISOString(),
      acquisition: { signups, roleMix, referrals, referralShare: signups ? Math.round(((referrals ?? 0) / signups) * 100) : null },
      supply: { liveListings, newListings, verifiedListings, liveShortlets: liveStays, approvedArtisans: artisans },
      demand: { listingViews: views, saves, inspectionRequests: inspections, completedInspections: inspDone, inspectionCancellations: inspCancelled,
        inspectionCompletionPct: inspections ? Math.round(((inspDone ?? 0) / inspections) * 100) : null },
      marketplace: { completedJobs: jobsDone, jobGmvKobo: sum(jobEsc, 'amount_kobo'), jobTakeKobo: sum(jobEsc, 'fee_kobo') },
      saas: { activePaidSubscriptions: (subs ?? []).filter((s: any) => Number(s.subscription_plans?.price_kobo) > 0).length, mrrKobo: mrr, arrRunRateKobo: mrr * 12, mrrByAudienceKobo: mrrBy },
      shortlets: { bookings: st.length, completedOrConfirmed: staysDone.length, nights, adrKobo: nights ? Math.round(sum(staysDone, 'accommodation_kobo') / nights) : null,
        cancellationPct: st.length ? Math.round((st.filter((x: any) => x.status === 'cancelled').length / st.length) * 100) : null, bookingGmvKobo: sum(staysDone, 'accommodation_kobo') },
      rentkeepa: { activeGoals: rentkeepa?.length ?? null, balanceKobo: rentkeepa ? sum(rentkeepa, 'saved_kobo') : null },
      finance: { gmvKobo: pay.reduce((s: number, p: any) => s + Number(p.amount_kobo), 0), platformRevenueKobo: Object.values(fees).reduce((a, b) => a + b, 0), revenueByEngineKobo: fees,
        promotionsSold: (promos ?? []).length },
      trust: { identityVerifiedPct: profilesTotal ? Math.round(((ninVerified ?? 0) / profilesTotal) * 100) : null, businessVerified: bizVerified, authorityReviewedListings: authorityReviewed, openReports },
    });
  });
}
