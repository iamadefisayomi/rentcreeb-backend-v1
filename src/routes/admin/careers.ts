import type { Router } from 'express';
import { badRequest, notFound } from '../../lib/errors';
import { db } from '../../lib/supabase';
import { CAREER_TEAMS, CAREER_TYPES, CAREER_WORKPLACES, careerInput, listRoles, newRole, saveRoles } from '../../services/careers';
import { audit } from './shared';

/**
 * Careers (dashboard → Platform → Careers): open roles listed on rentcreeb.com/careers. Full admins only
 * (not on the manager allow-list in access.ts).
 *   GET    /careers        all roles (open and closed) plus the choices for the form
 *   POST   /careers        add a role
 *   PUT    /careers/:id    edit a role, or open / close it
 *   DELETE /careers/:id    remove a role
 */
async function save(roles: Awaited<ReturnType<typeof listRoles>>, adminId: string) {
  try { await saveRoles(roles, adminId); }
  catch (err: any) {
    if (/app_settings|relation|schema cache/i.test(err?.message ?? '')) throw badRequest('Apply migration 013_admin_tools.sql in Supabase to enable runtime settings', 'MIGRATION_REQUIRED');
    throw badRequest(err?.message ?? 'Could not save');
  }
}

export function mountCareers(r: Router) {
  r.get('/careers', async (_req, res) => {
    const roles = (await listRoles()).sort((a, b) => (a.status === b.status ? b.createdAt.localeCompare(a.createdAt) : a.status === 'open' ? -1 : 1));
    // Applicants per role (all stages / still active). Empty until migration 061 runs.
    const { data: apps } = await db.from('career_applications').select('role_id, stage').not('role_id', 'is', null).limit(5000);
    const counts: Record<string, { total: number; active: number }> = {};
    for (const x of apps ?? []) {
      const c = (counts[x.role_id] ??= { total: 0, active: 0 });
      c.total++; if (!['hired', 'rejected', 'withdrawn'].includes(x.stage)) c.active++;
    }
    res.json({ roles: roles.map((x) => ({ ...x, applicants: counts[x.id] ?? { total: 0, active: 0 } })), teams: CAREER_TEAMS, types: CAREER_TYPES, workplaces: CAREER_WORKPLACES });
  });

  r.post('/careers', async (req, res) => {
    const role = newRole(careerInput.parse(req.body));
    const roles = await listRoles();
    if (roles.length >= 100) throw badRequest('Remove some old roles first (100 at most)');
    await save([...roles, role], req.user.id);
    await audit(req, 'careers.create', 'career', role.id, { title: role.title, status: role.status });
    res.status(201).json({ role });
  });

  r.put('/careers/:id', async (req, res) => {
    const roles = await listRoles();
    const i = roles.findIndex((x) => x.id === req.params.id);
    if (i < 0) throw notFound('Role not found');
    const b = careerInput.partial().parse(req.body);
    const next = { ...roles[i], ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)), updatedAt: new Date().toISOString() };
    roles[i] = next;
    await save(roles, req.user.id);
    await audit(req, 'careers.update', 'career', next.id, { title: next.title, changed: Object.keys(b) });
    res.json({ role: next });
  });

  r.delete('/careers/:id', async (req, res) => {
    const roles = await listRoles();
    const role = roles.find((x) => x.id === req.params.id);
    if (!role) throw notFound('Role not found');
    await save(roles.filter((x) => x.id !== role.id), req.user.id);
    await audit(req, 'careers.delete', 'career', role.id, { title: role.title });
    res.json({ ok: true });
  });
}
