import { getToken } from './auth.ts';
import { PlatformClient } from './client.ts';
import { createSpinner, formatCount, printSuccess, log } from './output.ts';
import { readProjectConfig } from './project.ts';
import { getRequestedProjectSlug, resolveProjectBySlug } from './resolve-project.ts';

export async function runPurgeCacheCommand(root: string, projectSlug?: string): Promise<void> {
  console.log();

  const token = getToken(root);
  if (!token) {
    throw new Error('Not logged in. Run `void account login` first.');
  }

  const requestedSlug = getRequestedProjectSlug({ projectSlug });
  let projectId: string;
  let client: PlatformClient;
  if (requestedSlug) {
    client = new PlatformClient(token, { root });
    const projects = await client.listProjects();
    const config = resolveProjectBySlug(projects, requestedSlug);
    if (!config) {
      throw new Error(`project: No project found with slug '${requestedSlug}'.`);
    }
    projectId = config.projectId;
  } else {
    const linked = readProjectConfig(root);
    if (!linked) {
      throw new Error('No linked project. Run `void project link` first.');
    }
    projectId = linked.projectId;
    client = new PlatformClient(token, { root });
  }

  const s = createSpinner();
  s.start('Purging cache...');

  try {
    const result = await client.purgeCache(projectId);
    s.stop('Cache purged.');
    log.info('Edge cache will clear within seconds.');
    printSuccess(`Purged ${formatCount(result.purged, 'cached page')}.`);
  } catch (err) {
    s.stop('Cache purge failed.');
    throw new Error(err instanceof Error ? err.message : String(err), { cause: err });
  }
}
