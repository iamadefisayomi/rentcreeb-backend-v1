import { z } from 'zod';

/**
 * 360° virtual tours: Kuula (kuula.co) and Matterport. Only these hosts are accepted, because the website and app
 * embed the link in a frame; anything else could put another site's page inside a listing.
 */
export type TourLink = { provider: 'kuula' | 'matterport'; url: string };

export function parseTourLink(raw: string): TourLink | null {
  let u: URL;
  try {
    u = new URL(raw.trim().startsWith('http') ? raw.trim() : `https://${raw.trim()}`);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (host === 'kuula.co') {
    // kuula.co/share/<id> or kuula.co/share/collection/<id>
    const m = u.pathname.match(/^\/share\/(collection\/)?([A-Za-z0-9]{3,20})\/?$/);
    return m ? { provider: 'kuula', url: `https://kuula.co/share/${m[1] ?? ''}${m[2]}?logo=1&info=1&fs=1&vr=1&thumbs=1` } : null;
  }
  if (host === 'my.matterport.com') {
    const id = u.searchParams.get('m');
    return u.pathname.replace(/\/$/, '') === '/show' && id && /^[A-Za-z0-9]{6,20}$/.test(id) ? { provider: 'matterport', url: `https://my.matterport.com/show/?m=${id}` } : null;
  }
  return null;
}

/** A tour link field: empty clears it; anything else must be a Kuula or Matterport link, stored in canonical form. */
export const tourLinkField = z
  .string()
  .trim()
  .max(500)
  .nullable()
  .optional()
  .transform((v, ctx) => {
    if (v === undefined) return undefined;
    if (!v) return null;
    const t = parseTourLink(v);
    if (!t) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Use a Kuula (kuula.co/share/…) or Matterport (my.matterport.com/show/?m=…) virtual tour link' });
      return z.NEVER;
    }
    return t.url;
  });
