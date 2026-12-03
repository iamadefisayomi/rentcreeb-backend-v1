import type { Router } from 'express';
import { z } from 'zod';
import { badRequest } from '../../lib/errors';
import { REPORTS, report } from '../../services/webAnalytics';

/**
 * Admin: website analytics (migration 056). One endpoint per report with the same date range and filters. The
 * overview also returns the previous period of the same length so the dashboard can show changes.
 */
const FILTER_KEYS = ['path', 'device', 'browser', 'os', 'country', 'region', 'city', 'channel', 'source', 'campaign', 'role', 'lang'] as const;
const STEP = z.object({ label: z.string().max(60).optional(), type: z.enum(['path', 'event']), value: z.string().min(1).max(300) });

export function mountWebAnalytics(r: Router) {
  r.get('/web-analytics/:kind', async (req, res) => {
    const kind = z.enum(REPORTS).parse(req.params.kind);
    const q = z.object({ from: z.string().datetime({ offset: true }).optional(), to: z.string().datetime({ offset: true }).optional(), filters: z.string().max(4000).optional(),
      bucket: z.enum(['auto', 'day', 'hour']).default('auto'), compare: z.enum(['0', '1']).default('1') }).parse(req.query);
    const to = q.to ? new Date(q.to) : new Date();
    const from = q.from ? new Date(q.from) : new Date(to.getTime() - 30 * 864e5);
    const span = to.getTime() - from.getTime();
    if (!(span > 0)) throw badRequest('“From” must be before “to”');
    if (span > 400 * 864e5) throw badRequest('Choose up to 400 days');
    let raw: Record<string, unknown> = {};
    try { raw = q.filters ? JSON.parse(q.filters) : {}; } catch { throw badRequest('Bad filters'); }
    const filters: Record<string, unknown> = {};
    for (const k of FILTER_KEYS) { const v = raw[k]; if (typeof v === 'string' && v.trim()) filters[k] = v.trim().slice(0, 200); }
    if (kind === 'funnel' && raw.steps != null) filters.steps = z.array(STEP).min(2).max(8).parse(raw.steps);
    const bucket = q.bucket === 'auto' ? (span <= 2 * 864e5 ? 'hour' : 'day') : q.bucket;
    if (bucket === 'hour' && span > 14 * 864e5) throw badRequest('Hourly view is for up to 14 days');
    filters.bucket = bucket;
    const current = await report(kind, from, to, filters);
    let previous: unknown = null;
    if (kind === 'overview' && q.compare === '1' && !(current as any)?.notReady) previous = await report('overview', new Date(from.getTime() - span), from, { ...filters, bucket });
    res.set('Cache-Control', 'no-store').json({ kind, from: from.toISOString(), to: to.toISOString(), bucket, filters, data: current, previous });
  });
}
