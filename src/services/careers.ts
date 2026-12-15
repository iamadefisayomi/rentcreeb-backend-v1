import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { db } from '../lib/supabase';
import { setSetting } from './settings';

/**
 * Open roles shown on the website careers page (rentcreeb.com/careers), managed from admin → Platform → Careers.
 * Stored as one list in app_settings under `careers` (no migration needed). Applications still arrive by email
 * through the website contact form; this only lists the roles.
 */
export const CAREER_TEAMS = ['Engineering', 'Product & design', 'Support & operations', 'Partnerships & sales', 'Marketing & community', 'Field operations', 'Other'] as const;
export const CAREER_TYPES = ['Full-time', 'Part-time', 'Contract', 'Internship'] as const;
export const CAREER_WORKPLACES = ['On-site', 'Hybrid', 'Remote'] as const;

export const careerInput = z.object({
  title: z.string().trim().min(3).max(100),
  team: z.enum(CAREER_TEAMS),
  location: z.string().trim().min(2).max(80),
  type: z.enum(CAREER_TYPES).default('Full-time'),
  workplace: z.enum(CAREER_WORKPLACES).default('On-site'),
  salary: z.string().trim().max(80).optional().default(''),
  summary: z.string().trim().min(10).max(400),
  description: z.string().trim().max(12000).optional().default(''),
  applyUrl: z.string().trim().max(300).refine((u) => !u || /^https:\/\/\S+$/.test(u), 'Use a full https:// link, or leave it empty to use the form on the careers page').optional().default(''),
  status: z.enum(['open', 'closed']).default('open'),
});
export type CareerRole = z.infer<typeof careerInput> & { id: string; createdAt: string; updatedAt: string };

export async function listRoles(): Promise<CareerRole[]> {
  const { data, error } = await db.from('app_settings').select('value').eq('key', 'careers').maybeSingle();
  if (error || !data) return [];
  const roles = (data.value as any)?.roles;
  return Array.isArray(roles) ? roles : [];
}

export async function saveRoles(roles: CareerRole[], adminId: string) {
  await setSetting('careers', { roles }, adminId);
}

export const newRole = (b: z.infer<typeof careerInput>): CareerRole => {
  const now = new Date().toISOString();
  return { ...b, id: randomUUID(), createdAt: now, updatedAt: now };
};

/** What the public website sees: open roles only, newest first. */
export async function publicRoles() {
  return (await listRoles())
    .filter((r) => r.status === 'open')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map(({ id, title, team, location, type, workplace, salary, summary, description, applyUrl, createdAt }) => ({ id, title, team, location, type, workplace, salary: salary || null, summary, description, applyUrl: applyUrl || null, postedAt: createdAt }));
}
