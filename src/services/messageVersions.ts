import { db } from '../lib/supabase';
import { logger } from '../lib/logger';

/**
 * History for automatic messages and flows (migration 075). Each change stores the state it replaced, so
 * "undo this change" puts that state back. Best effort: before 075 nothing is recorded and nothing breaks.
 */
export type Target = `setting:${string}` | `flow:${string}`;

export async function saveVersion(target: Target, action: string, snapshot: unknown, by: string | null) {
  const { error } = await db.from('message_versions').insert({ target, action, snapshot: snapshot ?? null, created_by: by });
  if (error && !/message_versions/.test(error.message)) logger.warn({ err: error, target }, 'message version not saved');
}

export async function listVersions(target: Target, limit = 50) {
  const { data, error } = await db.from('message_versions')
    .select('id, action, snapshot, created_at, by:profiles!message_versions_created_by_fkey(first_name, last_name, email)')
    .eq('target', target).order('id', { ascending: false }).limit(limit);
  if (error) return { migrated: !/message_versions/.test(error.message), versions: [] };
  return { migrated: true, versions: data ?? [] };
}

export async function getVersion(id: number) {
  const { data } = await db.from('message_versions').select('*').eq('id', id).maybeSingle();
  return data as { id: number; target: string; action: string; snapshot: any } | null;
}
