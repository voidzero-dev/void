import {
  platformProjectIngressName,
  platformProjectWorkersDevHostname,
  platformWorkersDevAliasKey,
  readPlatformApplication,
  PLATFORM_PROJECT_INGRESS_SOURCE,
} from '@void/platform';
import type { PlatformApplicationProject } from '@void/platform';
import type { ProjectCleanupJobInput } from './db.ts';
import type { ApiEnv } from './env.ts';
import { cfFetch, CF_API_BASE, CloudflareApiError } from './provisioning/cloudflare-api.ts';

/** All application policy remains in the shared dispatcher, including suspension and maintenance. */
export const PROJECT_INGRESS_SOURCE = PLATFORM_PROJECT_INGRESS_SOURCE;

function ingressBindings(
  projectId: string,
  installationId: string,
  hostname: string,
  dispatchWorker: string,
) {
  return [
    { type: 'plain_text', name: 'VOID_APP_HOSTNAME', text: hostname },
    { type: 'plain_text', name: 'VOID_PROJECT_ID', text: projectId },
    { type: 'plain_text', name: 'PLATFORM_INSTALLATION_ID', text: installationId },
    { type: 'service', name: 'PLATFORM_DISPATCH', service: dispatchWorker },
  ];
}

function hasIngressBindings(
  actual: ReadonlyArray<Record<string, unknown>>,
  expected: ReturnType<typeof ingressBindings>,
): boolean {
  return expected.every((binding) =>
    actual.some((current) =>
      Object.entries(binding).every(([key, value]) => current[key] === value),
    ),
  );
}

export async function ensureProjectIngress(
  env: ApiEnv['Bindings'],
  project: PlatformApplicationProject,
  whileProjectActive: (write: () => Promise<void>, ingress: ProjectIngressCleanup) => Promise<void>,
): Promise<void> {
  const application = readPlatformApplication(env);
  if (!application.workersDev) {
    return;
  }
  const { installationId } = application.workersDev;
  if (!env.DISPATCH_WORKER_NAME || installationId !== env.PLATFORM_INSTALLATION_ID) {
    throw new Error('Invalid workers.dev platform configuration.');
  }
  const name = platformProjectIngressName(project, application.workersDev);
  const hostname = platformProjectWorkersDevHostname(project, application.workersDev);
  if (application.zoneName && !(await env.ROUTING.get(platformWorkersDevAliasKey(hostname)))) {
    // After domain activation, only maintain aliases already issued during testing.
    return;
  }
  const url = `${CF_API_BASE}/${env.CF_ACCOUNT_ID}/workers/scripts/${name}`;
  const bindings = ingressBindings(project.id, installationId, hostname, env.DISPATCH_WORKER_NAME);
  let exists = false;
  try {
    const settings = await cfFetch<{ bindings: Array<Record<string, unknown>> }>(
      `${url}/settings`,
      env.CF_API_TOKEN,
    );
    exists = true;
    if (!hasIngressBindings(settings.bindings, bindings)) {
      throw new Error(
        `Refusing to replace workers.dev ingress ${name}: ownership or bindings differ.`,
      );
    }
  } catch (error) {
    if (!(error instanceof CloudflareApiError && error.status === 404)) {
      throw error;
    }
  }
  const aliasKey = platformWorkersDevAliasKey(hostname);
  await whileProjectActive(
    async () => {
      if (!exists) {
        const form = new FormData();
        form.append(
          'metadata',
          JSON.stringify({ main_module: 'index.js', compatibility_date: '2026-02-24', bindings }),
        );
        form.append(
          'index.js',
          new Blob([PROJECT_INGRESS_SOURCE], { type: 'application/javascript+module' }),
          'index.js',
        );
        const response = await fetch(url, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, 'If-None-Match': '*' },
          body: form,
        });
        const body = await response.json<{ success?: boolean }>();
        if (!response.ok || body.success !== true) {
          throw new Error(
            `Could not provision workers.dev ingress ${name} (HTTP ${response.status}).`,
          );
        }
      }
      await env.ROUTING.put(aliasKey, JSON.stringify(project));
      await cfFetch(`${url}/subdomain`, env.CF_API_TOKEN, {
        method: 'POST',
        body: JSON.stringify({ enabled: true, previews_enabled: false }),
      });
    },
    { name, projectId: project.id, installationId, aliasKey },
  );
}

/** Everything needed to delete a project's ingress, also after the project row is gone. */
export type ProjectIngressCleanup = Readonly<{
  name: string;
  projectId: string;
  installationId: string;
  aliasKey: string;
}>;

export function projectIngressCleanupJob(
  ingress: ProjectIngressCleanup,
  deploymentId?: string,
): ProjectCleanupJobInput {
  // A late publish must survive an earlier cleanup job already claimed by the reconciler.
  const target = `project-ingress:${ingress.projectId}:${ingress.name}`;
  return {
    project_id: ingress.projectId,
    kind: 'project-ingress',
    target: deploymentId ? `${target}:${deploymentId}` : target,
    payload: { ...ingress },
  };
}

/**
 * The ingress Worker and alias a project may own; null on a platform without
 * workers.dev, which never created one.
 */
export function projectIngressCleanup(
  env: ApiEnv['Bindings'],
  project: PlatformApplicationProject,
): ProjectIngressCleanup | null {
  const application = readPlatformApplication(env);
  if (!application.workersDev) {
    return null;
  }
  const { installationId } = application.workersDev;
  if (installationId !== env.PLATFORM_INSTALLATION_ID) {
    // ensureProjectIngress refuses this configuration, so it created nothing.
    console.warn(
      `[project-ingress] skipped cleanup for ${project.id}: the workers.dev installation does not match this platform`,
    );
    return null;
  }
  let hostname: string;
  try {
    hostname = platformProjectWorkersDevHostname(project, application.workersDev);
  } catch {
    // An identity ensureProjectIngress cannot name never got an ingress.
    return null;
  }
  return {
    name: platformProjectIngressName(project, application.workersDev),
    projectId: project.id,
    installationId,
    aliasKey: platformWorkersDevAliasKey(hostname),
  };
}

/**
 * Delete a project's ingress Worker and its routing alias. A missing Worker
 * counts as deleted. Only a Worker with the original ingress bindings is
 * deleted. A Worker with different bindings is kept and logged. Its name
 * carries the project id, which is never reused, so a kept Worker is not
 * retried. Deleting the Worker also removes its workers.dev subdomain. This is
 * a write path, so it never takes the shared Cloudflare read budget.
 */
export async function deleteProjectIngress(
  env: ApiEnv['Bindings'],
  ingress: ProjectIngressCleanup,
): Promise<void> {
  const url = `${CF_API_BASE}/${env.CF_ACCOUNT_ID}/workers/scripts/${ingress.name}`;
  const bindings = await cfFetch<{ bindings?: Array<Record<string, unknown>> }>(
    `${url}/settings`,
    env.CF_API_TOKEN,
  ).then(
    (settings) => settings.bindings ?? [],
    (error: unknown) => {
      if (error instanceof CloudflareApiError && error.status === 404) {
        return null;
      }
      throw error;
    },
  );
  if (bindings) {
    const workersDev = readPlatformApplication(env).workersDev;
    if (
      !workersDev ||
      env.PLATFORM_INSTALLATION_ID !== ingress.installationId ||
      !env.DISPATCH_WORKER_NAME ||
      workersDev.installationId !== ingress.installationId
    ) {
      throw new Error(
        'Cannot verify workers.dev ingress ownership with the current platform configuration.',
      );
    }
    const hostname = `${ingress.name}.${workersDev.subdomain}.workers.dev`;
    if (
      hasIngressBindings(
        bindings,
        ingressBindings(
          ingress.projectId,
          ingress.installationId,
          hostname,
          env.DISPATCH_WORKER_NAME,
        ),
      )
    ) {
      // Nothing binds to an ingress, so a plain DELETE (never `force`) suffices.
      const response = await fetch(url, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${env.CF_API_TOKEN}` },
      });
      if (!response.ok && response.status !== 404) {
        throw new Error(
          `Ingress Worker delete returned HTTP ${response.status}: ${await response.text()}`,
        );
      }
      void response.body?.cancel().catch(() => {});
    } else {
      console.warn(
        `[project-ingress] kept Worker ${ingress.name}: its bindings differ from the expected ingress for project ${ingress.projectId} of this installation`,
      );
    }
  }
  // The key holds this project's hostname, so it is this project's whatever the Worker is.
  await env.ROUTING.delete(ingress.aliasKey);
}
