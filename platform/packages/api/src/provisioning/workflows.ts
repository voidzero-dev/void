import { apiPath } from '@void/deploy-cloudflare/api';
import type { WorkflowSettings } from '@void/deploy-core';
import { and, eq, or, sql } from 'drizzle-orm';
import { platformCloudflareApi } from '../cloudflare-client.ts';
import { DEFAULT_DISPATCH_NAMESPACE } from '../constants.ts';
import { getDeployment, getProject, getProjectResources, getUser } from '../db.ts';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { generateId } from '../id.ts';
import { managedWorkflowBridgeSource } from '../managed-workflow-bridge.ts';
import { resolvePlanLimits, workflowScheduleLimitError } from '../plans.ts';
import { deployments, resources, workflowRuns } from '../schema.ts';
import type { DeployManifest, Resource } from '../types.ts';
import { guardWorkflowStateWrite } from '../workflow-lifecycle.ts';
import {
  CF_API_BASE,
  cfFetch,
  CloudflareApiError,
  isCloudflareNotFound,
} from './cloudflare-api.ts';

type Env = ApiEnv['Bindings'];
type Definition = NonNullable<DeployManifest['workflows']>[number];
type Owner = { projectId: string; className: string; namespace: string };
type Settings = {
  bindings: Array<{
    type: string;
    name: string;
    text?: string;
    service?: string;
    entrypoint?: string;
    namespace?: string;
    workflow_name?: string;
    class_name?: string;
  }>;
};
type Registration = {
  script_name: string;
  class_name: string;
  jurisdiction?: string;
  schedules?: Array<unknown>;
};
type WorkflowRetirement = { row: Resource; remove?: () => Promise<void> };
class WorkflowOwnershipError extends Error {}

const ownerClass = 'VoidManagedWorkflow';
const marker = '__VOID_WORKFLOW_OWNER';
const bridgeVersion = '__VOID_WORKFLOW_BRIDGE_VERSION';
const currentBridgeVersion = '3';

export async function managedWorkflowName(owner: Owner): Promise<string> {
  const bytes = new TextEncoder().encode(
    JSON.stringify([owner.namespace, owner.projectId, owner.className]),
  );
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return (
    'void-wf-' +
    Array.from(digest.slice(0, 20), (byte) => byte.toString(16).padStart(2, '0')).join('')
  );
}

function workflowSignal(deadline?: number) {
  if (deadline === undefined) {
    return undefined;
  }
  const remaining = Math.floor(deadline - Date.now());
  if (remaining <= 0) {
    throw new Error('The deployment reached its time limit managing Workflows.');
  }
  return AbortSignal.timeout(remaining);
}

async function optional<T>(url: string, token: string, signal?: AbortSignal): Promise<T | null> {
  try {
    return await cfFetch<T>(url, token, { signal });
  } catch (error) {
    if (isCloudflareNotFound(error)) {
      return null;
    }
    throw error;
  }
}

function verifyOwner(settings: Settings, owner: Owner, name: string, service: string) {
  const has = (test: (binding: Settings['bindings'][number]) => boolean) =>
    settings.bindings.some(test);
  if (
    !has((b) => b.name === marker && b.type === 'plain_text' && b.text === JSON.stringify(owner)) ||
    !has(
      (b) =>
        b.name === 'APPS' && b.type === 'dispatch_namespace' && b.namespace === owner.namespace,
    ) ||
    !has(
      (b) =>
        b.name === 'CONTROL' &&
        b.type === 'service' &&
        b.service === service &&
        b.entrypoint === 'ManagedWorkflowControl',
    ) ||
    !has(
      (b) =>
        b.name === 'OWNER' &&
        b.type === 'workflow' &&
        b.workflow_name === name &&
        b.class_name === ownerClass,
    )
  ) {
    throw new WorkflowOwnershipError('Workflow owner or bindings differ from this project.');
  }
}

function verifyRegistration(registration: Registration, name: string) {
  if (registration.script_name !== name || registration.class_name !== ownerClass) {
    throw new WorkflowOwnershipError('Another Worker owns this Workflow.');
  }
}

async function ensureWorkflow(
  env: Env,
  owner: Owner,
  name: string,
  jurisdiction: WorkflowSettings['jurisdiction'],
  registeredBridgeVersion: unknown,
  activeSettings: () => Promise<WorkflowSettings | undefined>,
  signal?: AbortSignal,
) {
  const base = CF_API_BASE + '/' + env.CF_ACCOUNT_ID;
  const script = base + '/workers/scripts/' + name;
  const workflow = base + '/workflows/' + name;
  const token = env.CF_API_TOKEN;
  const service = env.SANDBOX_CONTROL_SERVICE ?? 'void-api';
  const registration = await optional<Registration>(workflow, token, signal);
  if (registration) {
    verifyRegistration(registration, name);
    if (jurisdiction && jurisdiction !== registration.jurisdiction) {
      throw new Error('An existing Workflow cannot change jurisdiction.');
    }
  }
  let settings = await optional<Settings>(script + '/settings', token, signal);
  if (settings) {
    verifyOwner(settings, owner, name, service);
  }
  const uploadBridge =
    !settings ||
    !settings.bindings.some(
      (binding) => binding.name === bridgeVersion && binding.text === currentBridgeVersion,
    );
  if (uploadBridge) {
    if (!settings && registration) {
      throw new Error('Workflow registration has no matching owner Worker.');
    }
    const metadata = {
      main_module: 'index.js',
      compatibility_date: '2026-11-01',
      bindings: [
        { type: 'workflow', name: 'OWNER', class_name: ownerClass, workflow_name: name },
        { type: 'dispatch_namespace', name: 'APPS', namespace: owner.namespace },
        {
          type: 'service',
          name: 'CONTROL',
          service,
          entrypoint: 'ManagedWorkflowControl',
          props: { projectId: owner.projectId, className: owner.className },
        },
        { type: 'plain_text', name: bridgeVersion, text: currentBridgeVersion },
        { type: 'plain_text', name: marker, text: JSON.stringify(owner) },
      ],
    };
    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.append(
      'index.js',
      new Blob([managedWorkflowBridgeSource], { type: 'application/javascript+module' }),
      'index.js',
    );
    await platformCloudflareApi(token)
      .requestResponse('PUT', apiPath`/accounts/${env.CF_ACCOUNT_ID}/workers/scripts/${name}`, {
        form,
        ...(settings ? {} : { headers: { 'If-None-Match': '*' } }),
        ...(signal ? { signal } : {}),
      })
      .then(
        (response) => response.body?.cancel(),
        (error: unknown) => {
          // A concurrent create; the settings read below checks the owner.
          if (
            error instanceof CloudflareApiError &&
            (error.status === 409 || error.status === 412)
          ) {
            return;
          }
          if (error instanceof CloudflareApiError) {
            throw new Error(`Workflow owner upload failed (HTTP ${error.status}).`, {
              cause: error,
            });
          }
          throw error;
        },
      );
    settings = await optional<Settings>(script + '/settings', token, signal);
    if (!settings) {
      throw new Error('Workflow owner is unavailable after upload.');
    }
    if (
      !settings.bindings.some(
        (binding) => binding.name === bridgeVersion && binding.text === currentBridgeVersion,
      )
    ) {
      throw new Error('Workflow owner did not receive the current bridge version.');
    }
  }
  if (!settings) {
    throw new Error('Workflow owner is unavailable after upload.');
  }
  verifyOwner(settings, owner, name, service);
  if (!registration || uploadBridge || registeredBridgeVersion !== currentBridgeVersion) {
    // Updating the bridge must keep the live version’s schedules and limits until app cutover.
    const preserved = registration ? await activeSettings() : undefined;
    await cfFetch(workflow, token, {
      method: 'PUT',
      signal,
      body: JSON.stringify({
        ...preserved,
        script_name: name,
        class_name: ownerClass,
        jurisdiction,
      }),
    });
    verifyRegistration(await cfFetch<Registration>(workflow, token, { signal }), name);
  }
}

export async function prepareManagedWorkflows(
  env: Env,
  db: Db,
  projectId: string,
  deploymentId: string,
  definitions: ReadonlyArray<Definition>,
  deadline?: number,
) {
  if (!definitions.length) {
    return [];
  }
  const signal = workflowSignal(deadline);
  const entries = await Promise.all(
    definitions.map(async (definition) => {
      const owner = {
        projectId,
        className: definition.className,
        namespace: env.DISPATCH_NAMESPACE ?? DEFAULT_DISPATCH_NAMESPACE,
      };
      return { definition, owner, name: await managedWorkflowName(owner) };
    }),
  );
  // Reserve the complete batch before the first provider write. A rejected
  // deployment cannot strand the remaining slots of a smaller plan.
  const registeredVersions = await db.transaction(async (tx) => {
    await guardWorkflowStateWrite(tx);
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
    const project = await getProject(tx, projectId);
    if (project?.status !== 'active') {
      throw new Error('Project is unavailable.');
    }
    const deployment = await getDeployment(tx, deploymentId);
    if (
      deployment?.project_id !== projectId ||
      !['pending', 'uploading', 'migrating', 'cutover'].includes(deployment.status)
    ) {
      throw new Error('Deployment canceled.');
    }
    const user = await getUser(tx, project.user_id);
    if (!user) {
      throw new Error('Project owner is unavailable.');
    }
    const limits = await resolvePlanLimits(tx, user.plan);
    const scheduleError = workflowScheduleLimitError(definitions, limits);
    if (scheduleError) {
      throw new Error(scheduleError);
    }
    const limit = limits.workflowsPerProject;
    const existing = (await getProjectResources(tx, projectId)).filter(
      (row) => row.type === 'workflow',
    );
    const byClass = new Map(existing.map((row) => [row.binding_name, row]));
    const desired = new Set(entries.map(({ definition }) => definition.className));
    const abandoned: Array<WorkflowRetirement> = [];
    for (const row of existing) {
      const reservation = row.metadata.pendingDeployment;
      if (typeof reservation !== 'string' || desired.has(row.binding_name)) {
        continue;
      }
      const previous = await getDeployment(tx, reservation);
      if (previous && previous.status !== 'failed' && previous.status !== 'canceled') {
        continue;
      }
      const retirement = await inspectUnusedWorkflow(env, projectId, row, signal);
      if (retirement) {
        abandoned.push(retirement);
        byClass.delete(row.binding_name);
      }
    }
    const additions = entries.filter(({ definition }) => !byClass.has(definition.className)).length;
    const needed = limit > 0 && additions ? byClass.size + additions - limit : 0;
    if (needed > 0) {
      const retired = await findRetirableWorkflows(
        env,
        tx,
        project,
        desired,
        [...byClass.values()],
        needed,
        signal,
      );
      if (retired.length < needed) {
        throw new Error(
          `Your plan allows ${limit} Workflow definitions per project. To replace a Workflow, remove it and deploy. Deploy again without it until no retained deployment uses it. Its instance history must also expire before you deploy the replacement. You can also raise the plan limit.`,
        );
      }
      abandoned.push(...retired);
    }
    for (const { row, remove } of abandoned) {
      await remove?.();
      await tx.delete(resources).where(eq(resources.id, row.id));
    }
    for (const { definition, owner, name } of entries) {
      const row = byClass.get(definition.className);
      if (row) {
        if (row.cf_id !== name || row.metadata.dispatchNamespace !== owner.namespace) {
          throw new Error('Workflow identity differs from this installation.');
        }
        if (row.metadata.pendingDeployment && row.metadata.pendingDeployment !== deploymentId) {
          await tx
            .update(resources)
            .set({ metadata: { ...row.metadata, pendingDeployment: deploymentId } })
            .where(eq(resources.id, row.id));
        }
      } else {
        await tx.insert(resources).values({
          id: generateId('res'),
          project_id: projectId,
          type: 'workflow',
          cf_id: name,
          binding_name: definition.className,
          metadata: {
            dispatchNamespace: owner.namespace,
            pendingDeployment: deploymentId,
          },
        });
      }
    }
    return new Map(existing.map((row) => [row.binding_name, row.metadata.bridgeVersion]));
  });
  const bindings = [];
  for (const { definition, owner, name } of entries) {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
      const project = await getProject(tx, projectId);
      const deployment = await getDeployment(tx, deploymentId);
      if (
        project?.status !== 'active' ||
        deployment?.project_id !== projectId ||
        !['pending', 'uploading', 'migrating', 'cutover'].includes(deployment.status)
      ) {
        throw new Error('Deployment canceled.');
      }
      const registeredVersion = registeredVersions.get(definition.className);
      await ensureWorkflow(
        env,
        owner,
        name,
        definition.settings?.jurisdiction,
        registeredVersion,
        async () => {
          const active = project.active_deployment_id
            ? await getDeployment(tx, project.active_deployment_id)
            : null;
          const manifest = active?.manifest
            ? (JSON.parse(active.manifest) as DeployManifest)
            : null;
          return manifest?.workflows?.find((entry) => entry.className === owner.className)
            ?.settings;
        },
        signal,
      );
      if (registeredVersion !== currentBridgeVersion || definition.settings) {
        // Commit the provider acknowledgement independently of app cutover. If
        // registration fails after an owner upload, the next deploy retries it.
        const acknowledged = {
          bridgeVersion: currentBridgeVersion,
          ...(definition.settings && { configurable: true }),
        };
        await tx
          .update(resources)
          .set({ metadata: sql`${resources.metadata} || ${JSON.stringify(acknowledged)}::jsonb` })
          .where(
            and(
              eq(resources.project_id, projectId),
              eq(resources.type, 'workflow'),
              eq(resources.cf_id, name),
            ),
          );
      }
    });
    bindings.push({
      type: 'workflow' as const,
      name: definition.bindingName,
      workflow_name: name,
      script_name: name,
    });
  }
  return bindings;
}

async function inspectWorkflowForRemoval(
  env: Env,
  projectId: string,
  resource: Pick<Resource, 'cf_id' | 'binding_name' | 'metadata'>,
  signal?: AbortSignal,
) {
  const owner = {
    projectId,
    className: resource.binding_name,
    namespace: env.DISPATCH_NAMESPACE ?? DEFAULT_DISPATCH_NAMESPACE,
  };
  const name = await managedWorkflowName(owner);
  if (name !== resource.cf_id || owner.namespace !== resource.metadata.dispatchNamespace) {
    throw new Error('Workflow cleanup ownership differs.');
  }
  const base = CF_API_BASE + '/' + env.CF_ACCOUNT_ID;
  const script = base + '/workers/scripts/' + name;
  const workflow = base + '/workflows/' + name;
  const settings = await optional<Settings>(script + '/settings', env.CF_API_TOKEN, signal);
  const registration = await optional<Registration>(workflow, env.CF_API_TOKEN, signal);
  if (settings) {
    verifyOwner(settings, owner, name, env.SANDBOX_CONTROL_SERVICE ?? 'void-api');
  }
  if (registration) {
    verifyRegistration(registration, name);
    if (!settings) {
      throw new Error('Cannot confirm Workflow ownership without its Worker.');
    }
  }
  return {
    registration,
    workflow,
    async remove(this: void) {
      if (registration) {
        await cfFetch(workflow, env.CF_API_TOKEN, { method: 'DELETE', signal });
      }
      if (settings) {
        await cfFetch(script, env.CF_API_TOKEN, { method: 'DELETE', signal });
      }
    },
  };
}

export async function deleteManagedWorkflow(
  env: Env,
  projectId: string,
  resource: Pick<Resource, 'cf_id' | 'binding_name' | 'metadata'>,
  signal?: AbortSignal,
) {
  const workflow = await inspectWorkflowForRemoval(env, projectId, resource, signal);
  await workflow.remove();
}

async function inspectUnusedWorkflow(
  env: Env,
  projectId: string,
  row: Resource,
  signal?: AbortSignal,
): Promise<WorkflowRetirement | null> {
  try {
    const { registration, workflow, remove } = await inspectWorkflowForRemoval(
      env,
      projectId,
      row,
      signal,
    );
    if (registration?.schedules?.length) {
      return null;
    }
    if (registration) {
      // A provider instance can be waiting for its first admission or can still
      // have a retained result after the database pin was released.
      const instances = await cfFetch<unknown>(
        workflow + '/instances?per_page=1',
        env.CF_API_TOKEN,
        { signal },
      );
      if (!Array.isArray(instances) || instances.length > 0) {
        return null;
      }
    }
    return { row, remove };
  } catch (error) {
    if (error instanceof WorkflowOwnershipError) {
      // If a foreign owner prevented creation, discard only our pending reservation.
      return row.metadata.pendingDeployment ? { row } : null;
    }
    throw error;
  }
}

/** Caller holds the project lock used by rollback, pinning and retention.
 * Only reclaim unused Workflows after their instance history has expired. */
async function findRetirableWorkflows(
  env: Env,
  db: Db,
  project: { id: string; active_deployment_id: string | null },
  desired: ReadonlySet<string>,
  existing: Array<Resource>,
  needed: number,
  signal?: AbortSignal,
) {
  const protectedClasses = new Set(desired);
  const retained = await db
    .select({
      workflows: sql<
        DeployManifest['workflows'] | null
      >`${deployments.manifest}::jsonb -> 'workflows'`,
    })
    .from(deployments)
    .where(
      and(
        eq(deployments.project_id, project.id),
        or(
          eq(deployments.retained, true),
          project.active_deployment_id
            ? eq(deployments.id, project.active_deployment_id)
            : undefined,
        ),
      ),
    );
  for (const row of retained) {
    for (const definition of row.workflows ?? []) {
      protectedClasses.add(definition.className);
    }
  }
  const pins = await db
    .selectDistinct({ name: workflowRuns.workflow })
    .from(workflowRuns)
    .where(eq(workflowRuns.project_id, project.id));
  for (const pin of pins) {
    protectedClasses.add(pin.name);
  }
  const eligible = existing.filter(
    (row) => !row.metadata.pendingDeployment && !protectedClasses.has(row.binding_name),
  );
  const retired: Array<WorkflowRetirement> = [];
  if (eligible.length < needed) {
    return retired;
  }
  for (const row of eligible.sort(
    (a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id),
  )) {
    const retirement = await inspectUnusedWorkflow(env, project.id, row, signal);
    if (!retirement) {
      continue;
    }
    retired.push(retirement);
    if (retired.length === needed) {
      break;
    }
  }
  return retired;
}

/** Read the live registration before ordering a batch of schedule changes. */
export async function prepareWorkflowSettingsChange(
  env: Env,
  projectId: string,
  resource: Resource,
  settings?: WorkflowSettings,
  deadline?: number,
  allowMissing = false,
) {
  const signal = workflowSignal(deadline);
  const owner = {
    projectId,
    className: resource.binding_name,
    namespace: env.DISPATCH_NAMESPACE ?? DEFAULT_DISPATCH_NAMESPACE,
  };
  const name = await managedWorkflowName(owner);
  if (resource.cf_id !== name || resource.metadata.dispatchNamespace !== owner.namespace) {
    throw new Error('Workflow settings target differs from this project.');
  }
  const base = CF_API_BASE + '/' + env.CF_ACCOUNT_ID;
  const url = base + '/workflows/' + name;
  const registration = allowMissing
    ? await optional<Registration>(url, env.CF_API_TOKEN, signal)
    : await cfFetch<Registration>(url, env.CF_API_TOKEN, { signal });
  if (!registration) {
    return;
  }
  verifyRegistration(registration, name);
  if (registration.schedules !== undefined && !Array.isArray(registration.schedules)) {
    throw new Error('Cloudflare returned invalid Workflow schedules.');
  }
  const script = await cfFetch<Settings>(
    base + '/workers/scripts/' + name + '/settings',
    env.CF_API_TOKEN,
    { signal },
  );
  verifyOwner(script, owner, name, env.SANDBOX_CONTROL_SERVICE ?? 'void-api');
  return {
    scheduleDelta: (settings?.schedules?.length ?? 0) - (registration.schedules?.length ?? 0),
    async apply(this: void) {
      await cfFetch(url, env.CF_API_TOKEN, {
        method: 'PUT',
        body: JSON.stringify({
          schedules: [],
          ...settings,
          class_name: ownerClass,
          script_name: name,
        }),
        signal,
      });
    },
  };
}

export async function applyWorkflowSettings(
  ...args: Parameters<typeof prepareWorkflowSettingsChange>
) {
  const change = await prepareWorkflowSettingsChange(...args);
  await change?.apply();
}
