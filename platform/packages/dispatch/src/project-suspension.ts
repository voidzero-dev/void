import { projectSuspensionKey } from '@voidcloud/api/suspension';
import type { Env } from './env.ts';

/**
 * Whether an administrator has suspended the project's owner: the API writes
 * `projectSuspensionKey(projectId)` while they are.
 * Throws when the read fails, so each caller decides whether to fail open.
 */
export async function isProjectSuspended(
  env: Pick<Env, 'ROUTING'>,
  projectId: string,
): Promise<boolean> {
  return (await env.ROUTING.get(projectSuspensionKey(projectId), { cacheTtl: 60 })) !== null;
}
