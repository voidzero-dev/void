import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import type { SandboxConcurrencyCounter } from '../sandbox-concurrency-counter.ts';
import { getSandboxControllerSource } from '../sandbox-controller-source.ts';
import { deployments, projects } from '../schema.ts';
import type { DeployManifest } from '../types.ts';
import { CF_API_BASE, cfFetch, CloudflareApiError } from './cloudflare-api.ts';
import {
  deleteContainerApplicationIdempotent,
  findContainerApplication,
  perDeployContainerApplicationName,
  prepareContainerImage,
  tryCreateContainerApplication,
} from './containers.ts';

const CONTROLLER_CLASS = 'SandboxController';
const CONTROLLER_BINDING = 'SANDBOX';
const OWNER_BINDING = '__VOID_SANDBOX_OWNER';

export type SandboxControllerIdentity = Readonly<{
  projectId: string;
  deploymentId: string;
  userId: string;
  slug: string;
}>;

type WorkerSettings = {
  bindings: Array<{
    type: string;
    name: string;
    text?: string;
    class_name?: string;
    namespace_id?: string;
    service?: string;
    entrypoint?: string;
  }>;
};

type SandboxCounterNamespace = DurableObjectNamespace<SandboxConcurrencyCounter>;

export function sandboxControllerWorkerName(projectId: string, deploymentId: string): string {
  return `void-sb-${projectId}-${deploymentId}`.toLowerCase().replaceAll('_', '-');
}

export function isManagedSandbox(manifest: DeployManifest | null | undefined): boolean {
  return manifest?.sandbox?.runtime?.protocol === 1 || manifest?.sandbox?.runtime?.protocol === 2;
}

/**
 * Project status notice while the outbound network policy refuses the live
 * deployment's Sandboxes: below admission protocol 4, its controller runs
 * code that doesn't report internet access. Reinstalling the controller
 * raises the protocol.
 */
export async function sandboxRedeployWarning(
  env: Readonly<{ PLATFORM_OUTBOUND_POLICY?: 'on' }>,
  db: Db,
  activeDeploymentId: string | null,
): Promise<string | null> {
  if (env.PLATFORM_OUTBOUND_POLICY !== 'on' || !activeDeploymentId) {
    return null;
  }
  const [deployment] = await db
    .select({ manifest: deployments.manifest, admission_protocol: deployments.admission_protocol })
    .from(deployments)
    .where(eq(deployments.id, activeDeploymentId))
    .limit(1);
  if (!deployment || deployment.admission_protocol >= 4) {
    return null;
  }
  return isManagedSandbox(JSON.parse(deployment.manifest ?? 'null') as DeployManifest | null)
    ? 'Sandboxes in the live deployment are refused while this platform turns off Sandbox internet access. Redeploy the project to start them again.'
    : null;
}

/** The deployment whose controller serves `deployment`: the project's, or its own before them. */
export function sandboxControllerDeploymentId(
  deployment: Readonly<{ id: string; manifest: DeployManifest | null }>,
): string {
  return deployment.manifest?.sandbox?.runtime?.controller ?? deployment.id;
}

/**
 * Returns the deployment whose controller serves the project, recording it on
 * first use. A project that already runs a managed Sandbox keeps its live
 * deployment's controller, with its running sandboxes and Durable Object state;
 * otherwise this deployment's controller becomes the project's.
 */
export async function claimProjectSandboxController(
  db: Db,
  projectId: string,
  deploymentId: string,
): Promise<string> {
  const [project] = await db
    .select({
      controller: projects.sandbox_controller_deployment_id,
      activeId: projects.active_deployment_id,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!project) {
    throw new Error('Project not found.');
  }
  if (project.controller) {
    return project.controller;
  }
  let claim = deploymentId;
  if (project.activeId) {
    const [active] = await db
      .select({
        id: deployments.id,
        manifest: deployments.manifest,
        admissionProtocol: deployments.admission_protocol,
      })
      .from(deployments)
      .where(and(eq(deployments.id, project.activeId), eq(deployments.project_id, projectId)))
      .limit(1);
    const manifest = active?.manifest ? (JSON.parse(active.manifest) as DeployManifest) : null;
    const runtime = manifest?.sandbox?.runtime as { cleanupComplete?: unknown } | undefined;
    if (
      active &&
      active.admissionProtocol >= 3 &&
      isManagedSandbox(manifest) &&
      runtime?.cleanupComplete !== true
    ) {
      claim = sandboxControllerDeploymentId({ id: active.id, manifest });
    }
  }
  await db
    .update(projects)
    .set({ sandbox_controller_deployment_id: claim })
    .where(and(eq(projects.id, projectId), isNull(projects.sandbox_controller_deployment_id)));
  const [claimed] = await db
    .select({ controller: projects.sandbox_controller_deployment_id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!claimed?.controller) {
    throw new Error('Project Sandbox controller was not recorded.');
  }
  return claimed.controller;
}

/** The container application keeps the name its controller's deployment gave it. */
async function controllerContainerName(
  db: Db,
  projectId: string,
  controller: string,
  own: NonNullable<DeployManifest['sandbox']> | undefined,
): Promise<string> {
  if (own) {
    return own.containerName;
  }
  const [origin] = await db
    .select({ manifest: deployments.manifest })
    .from(deployments)
    .where(and(eq(deployments.id, controller), eq(deployments.project_id, projectId)))
    .limit(1);
  const manifest = origin?.manifest ? (JSON.parse(origin.manifest) as DeployManifest) : null;
  if (!manifest?.sandbox) {
    throw new Error('The project Sandbox controller has no deployment manifest.');
  }
  return manifest.sandbox.containerName;
}

/**
 * Provisions the project's controller for a deployment and returns the
 * deployment id that names it. The container application keeps the name it
 * was created with, even when a later deployment renames its container.
 */
export async function provisionProjectSandboxController(input: {
  accountId: string;
  apiToken: string;
  apiService: string;
  counters: SandboxCounterNamespace;
  db: Db;
  projectId: string;
  deploymentId: string;
  userId: string;
  slug: string;
  sandbox: NonNullable<DeployManifest['sandbox']>;
}): Promise<string> {
  const controller = await claimProjectSandboxController(
    input.db,
    input.projectId,
    input.deploymentId,
  );
  const containerName = await controllerContainerName(
    input.db,
    input.projectId,
    controller,
    input.deploymentId === controller ? input.sandbox : undefined,
  );
  // A platform rolled back to a release without per-project controllers
  // deletes this one and marks its cleanup done. Provisioning may create it
  // again, so project deletion must find it.
  await input.db
    .update(deployments)
    .set({
      manifest: sql`jsonb_set(${deployments.manifest}::jsonb, '{sandbox,runtime,cleanupComplete}', 'false'::jsonb)::text`,
    })
    .where(
      and(
        eq(deployments.id, controller),
        sql`${deployments.manifest}::jsonb #>> '{sandbox,runtime,cleanupComplete}' = 'true'`,
      ),
    );
  await provisionSandboxController({
    accountId: input.accountId,
    apiToken: input.apiToken,
    apiService: input.apiService,
    counters: input.counters,
    identity: {
      projectId: input.projectId,
      deploymentId: controller,
      userId: input.userId,
      slug: input.slug,
    },
    sandbox: { ...input.sandbox, containerName },
  });
  // The controller now runs this release's code, which reports Sandbox
  // internet access, for every deployment it serves. Deployments refused
  // before protocol 3 stay refused.
  await input.db
    .update(deployments)
    .set({ admission_protocol: 4 })
    .where(
      and(
        eq(deployments.project_id, input.projectId),
        eq(deployments.admission_protocol, 3),
        sql`COALESCE(${deployments.manifest}::jsonb #>> '{sandbox,runtime,controller}', ${deployments.id}) = ${controller}`,
      ),
    );
  return controller;
}

/**
 * Points the project's controller at `deployment`'s image and instance type
 * when that deployment uses it, as after a rollback or a failed deploy.
 * Returns false for a deployment that has its own, older controller.
 */
export async function restoreProjectSandboxController(
  env: Pick<
    ApiEnv['Bindings'],
    'CF_ACCOUNT_ID' | 'CF_API_TOKEN' | 'SANDBOX_CONTROL_SERVICE' | 'SANDBOX_CONCURRENCY_COUNTER'
  >,
  db: Db,
  project: Readonly<{
    id: string;
    user_id: string;
    slug: string;
    sandbox_controller_deployment_id: string | null;
  }>,
  deployment: Readonly<{ id: string; manifest: DeployManifest | null }>,
): Promise<boolean> {
  const sandbox = deployment.manifest?.sandbox;
  if (
    !sandbox ||
    !project.sandbox_controller_deployment_id ||
    sandboxControllerDeploymentId(deployment) !== project.sandbox_controller_deployment_id
  ) {
    return false;
  }
  await provisionProjectSandboxController({
    accountId: env.CF_ACCOUNT_ID,
    apiToken: env.CF_API_TOKEN,
    apiService: env.SANDBOX_CONTROL_SERVICE ?? 'void-api',
    counters: env.SANDBOX_CONCURRENCY_COUNTER,
    db,
    projectId: project.id,
    deploymentId: deployment.id,
    userId: project.user_id,
    slug: project.slug,
    sandbox,
  });
  return true;
}

/**
 * Points the project's controller back at its live deployment's image, after
 * a deployment that moved it at upload failed, was canceled or was abandoned.
 */
export async function restoreLiveProjectSandboxController(
  env: Parameters<typeof restoreProjectSandboxController>[0],
  db: Db,
  project: Parameters<typeof restoreProjectSandboxController>[2] &
    Readonly<{ status: string; active_deployment_id: string | null }>,
): Promise<void> {
  if (project.status !== 'active' || !project.active_deployment_id) {
    return;
  }
  const [active] = await db
    .select({ id: deployments.id, manifest: deployments.manifest })
    .from(deployments)
    .where(
      and(eq(deployments.id, project.active_deployment_id), eq(deployments.project_id, project.id)),
    )
    .limit(1);
  if (active) {
    await restoreProjectSandboxController(env, db, project, {
      id: active.id,
      manifest: active.manifest ? (JSON.parse(active.manifest) as DeployManifest) : null,
    });
  }
}

export async function assertManagedSandboxEntitlement(
  accountId: string,
  apiToken: string,
): Promise<void> {
  try {
    await cfFetch(`${CF_API_BASE}/${accountId}/containers/applications`, apiToken);
  } catch {
    throw new Error(
      [
        'This app uses void/sandbox, but the platform could not verify Cloudflare Containers access.',
        'Cloudflare Containers require Workers Paid. Enable it for the platform account: https://dash.cloudflare.com/?to=/:account/workers/plans .',
        'The platform runtime API token needs Account / Containers: Edit and Account / Cloudchamber: Edit.',
        'An administrator can update the token and retry. No app resources were provisioned.',
      ].join(' '),
    );
  }
}

function workerUrl(accountId: string, workerName: string): string {
  return `${CF_API_BASE}/${accountId}/workers/scripts/${workerName}`;
}

async function readSettings(
  accountId: string,
  apiToken: string,
  workerName: string,
): Promise<WorkerSettings | undefined> {
  try {
    return await cfFetch<WorkerSettings>(`${workerUrl(accountId, workerName)}/settings`, apiToken);
  } catch (error) {
    if (error instanceof CloudflareApiError && error.status === 404) {
      return undefined;
    }
    throw error;
  }
}

function assertOwnership(settings: WorkerSettings, projectId: string, deploymentId: string): void {
  const marker = settings.bindings.find(
    (binding) => binding.name === OWNER_BINDING && binding.type === 'plain_text',
  );
  if (marker?.text !== JSON.stringify({ protocol: 1, projectId, deploymentId })) {
    throw new Error(
      'Sandbox controller ownership does not match this deployment; refusing to modify it.',
    );
  }
}

function namespaceId(settings: WorkerSettings): string {
  const binding = settings.bindings.find(
    (binding) =>
      binding.type === 'durable_object_namespace' &&
      binding.name === CONTROLLER_BINDING &&
      binding.class_name === CONTROLLER_CLASS,
  );
  if (!binding?.namespace_id) {
    throw new Error('Sandbox controller Durable Object namespace is missing.');
  }
  return binding.namespace_id;
}

function plainTextBinding(settings: WorkerSettings, name: string): string | undefined {
  const binding = settings.bindings.find(
    (candidate) => candidate.type === 'plain_text' && candidate.name === name,
  );
  return binding?.text;
}

interface ControllerTextBindings {
  [key: string]: string;
}

function controllerTextBindings(
  identity: SandboxControllerIdentity,
  digest: string,
  image: string,
  instance: string,
): ControllerTextBindings {
  return {
    __VOID_SANDBOX_SOURCE: digest,
    __VOID_USER_ID: identity.userId,
    __PROJECT_ID: identity.projectId,
    __VOID_PROJECT_SLUG: identity.slug,
    __VOID_DEPLOYMENT_ID: identity.deploymentId,
    __VOID_SANDBOX_IMAGE: image,
    __VOID_SANDBOX_INSTANCE: instance,
  };
}

/** Whether the controller already runs this source, image, instance type and identity. */
function configurationMatches(
  settings: WorkerSettings,
  apiService: string,
  expectedText: Record<string, string>,
): boolean {
  // Cloudflare does not return service binding `props` from `/settings`. The
  // plain-text bindings checked here come from the same upload as the props.
  const control = settings.bindings.find(
    (binding) => binding.type === 'service' && binding.name === '__VOID_SANDBOX_CONTROL',
  );
  return (
    Object.entries(expectedText).every(
      ([name, value]) => plainTextBinding(settings, name) === value,
    ) &&
    control?.service === apiService &&
    control.entrypoint === 'SandboxControl'
  );
}

export async function provisionSandboxController(input: {
  accountId: string;
  apiToken: string;
  apiService: string;
  counters: SandboxCounterNamespace;
  identity: SandboxControllerIdentity;
  sandbox: NonNullable<DeployManifest['sandbox']>;
}): Promise<void> {
  const { accountId, apiToken, apiService, counters, identity, sandbox } = input;
  const workerName = sandboxControllerWorkerName(identity.projectId, identity.deploymentId);
  const source = getSandboxControllerSource();
  const digest = Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source))),
    (byte) => byte.toString(16).padStart(2, '0'),
  ).join('');
  const expectedText = controllerTextBindings(
    identity,
    digest,
    sandbox.image,
    sandbox.instanceType ?? 'lite',
  );
  const applicationName = perDeployContainerApplicationName(
    identity.projectId,
    identity.deploymentId,
    sandbox.containerName,
  );
  let settings = await readSettings(accountId, apiToken, workerName);
  if (settings) {
    assertOwnership(settings, identity.projectId, identity.deploymentId);
  }
  // One controller serves every deployment of the project, so a deploy that
  // changes nothing leaves it, and its running sandboxes, alone. A new source,
  // image, instance type or owner updates it in place; Durable Objects keep
  // their storage, and running containers restart.
  if (!settings || !configurationMatches(settings, apiService, expectedText)) {
    if (settings) {
      await releasePreviousOwnerCapacity(counters, settings, identity);
    }
    await prepareContainerImage(accountId, apiToken, sandbox.image);
    const create = !settings;
    const form = new FormData();
    const metadata = {
      main_module: 'index.js',
      compatibility_date: '2026-09-01',
      compatibility_flags: ['nodejs_compat'],
      bindings: [
        {
          type: 'durable_object_namespace',
          name: CONTROLLER_BINDING,
          class_name: CONTROLLER_CLASS,
        },
        {
          type: 'service',
          name: '__VOID_SANDBOX_CONTROL',
          service: apiService,
          entrypoint: 'SandboxControl',
          props: identity,
        },
        ...Object.entries({
          [OWNER_BINDING]: JSON.stringify({
            protocol: 1,
            projectId: identity.projectId,
            deploymentId: identity.deploymentId,
          }),
          ...expectedText,
        }).map(([name, text]) => ({ type: 'plain_text', name, text })),
      ],
      ...(create
        ? { migrations: { new_tag: 'v1', steps: [{ new_sqlite_classes: [CONTROLLER_CLASS] }] } }
        : {}),
      containers: [
        {
          class_name: CONTROLLER_CLASS,
          name: applicationName,
          images: sandbox.image === 'cloudflare/debian-trixie' ? {} : { default: sandbox.image },
        },
      ],
    };
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.append(
      'index.js',
      new Blob([source], { type: 'application/javascript+module' }),
      'index.js',
    );
    const response = await fetch(workerUrl(accountId, workerName), {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        ...(create ? { 'If-None-Match': '*' } : {}),
      },
      body: form,
      // Covers the error body read too. A timed-out upload may still land; the
      // next attempt finds it through its settings.
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok && response.status !== 409 && response.status !== 412) {
      throw new Error(
        `Sandbox controller upload failed (HTTP ${response.status}): ${await response.text()}`,
      );
    }
    settings = await readSettings(accountId, apiToken, workerName);
    if (!settings) {
      throw new Error('Sandbox controller was not visible after upload. Retry the deployment.');
    }
    assertOwnership(settings, identity.projectId, identity.deploymentId);
    if (!configurationMatches(settings, apiService, expectedText)) {
      throw new Error(
        'Sandbox controller configuration differs after upload. Retry the deployment.',
      );
    }
  }
  await cfFetch(`${workerUrl(accountId, workerName)}/subdomain`, apiToken, {
    method: 'POST',
    body: JSON.stringify({ enabled: false, previews_enabled: false }),
  });
  const namespace = namespaceId(settings);
  const created = await tryCreateContainerApplication(accountId, apiToken, {
    name: applicationName,
    namespaceId: namespace,
  });
  const application =
    created ?? (await findContainerApplication(accountId, apiToken, applicationName));
  if (!application || application.durable_objects?.namespace_id !== namespace) {
    throw new Error('Sandbox container application does not belong to this controller namespace.');
  }
}

/**
 * A run's stop releases its slot in the counter of the account the controller
 * was bound to when the run started. Before the controller is bound to a new
 * owner, as after an ownership transfer, the previous owner's slots for it are
 * released: their runs' stops would reach the new owner's counter, and the
 * previous owner's would hold them forever. Those runs are denied at their
 * next heartbeat, and the upload that follows restarts every container.
 */
async function releasePreviousOwnerCapacity(
  counters: SandboxCounterNamespace,
  settings: WorkerSettings,
  identity: SandboxControllerIdentity,
): Promise<void> {
  const previous = plainTextBinding(settings, '__VOID_USER_ID');
  if (!previous || previous === identity.userId) {
    return;
  }
  const counter = counters.get(counters.idFromName(`account:${previous}`));
  await counter.revokeDeployment(identity.projectId, identity.deploymentId);
}

/**
 * Binds the project's controller to the project's current owner, as part of
 * an ownership transfer, so its runs count against the new owner and project
 * deletion finds the owner it expects. A controller that's already bound to
 * the owner, or doesn't exist, is left alone.
 */
export async function rebindProjectSandboxController(
  env: Pick<
    ApiEnv['Bindings'],
    'CF_ACCOUNT_ID' | 'CF_API_TOKEN' | 'SANDBOX_CONTROL_SERVICE' | 'SANDBOX_CONCURRENCY_COUNTER'
  >,
  db: Db,
  projectId: string,
): Promise<void> {
  const [project] = await db
    .select({
      id: projects.id,
      user_id: projects.user_id,
      slug: projects.slug,
      active_deployment_id: projects.active_deployment_id,
      sandbox_controller_deployment_id: projects.sandbox_controller_deployment_id,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  const controller = project?.sandbox_controller_deployment_id;
  if (!project || !controller) {
    return;
  }
  const settings = await readSettings(
    env.CF_ACCOUNT_ID,
    env.CF_API_TOKEN,
    sandboxControllerWorkerName(projectId, controller),
  );
  if (!settings || plainTextBinding(settings, '__VOID_USER_ID') === project.user_id) {
    return;
  }
  // Keep the configuration it runs: the live deployment's, when that uses the
  // controller, or else that of the deployment that created it.
  const rows = await db
    .select({ id: deployments.id, manifest: deployments.manifest })
    .from(deployments)
    .where(
      and(
        eq(deployments.project_id, projectId),
        inArray(
          deployments.id,
          [project.active_deployment_id, controller].filter((id): id is string => !!id),
        ),
      ),
    );
  const candidates = rows
    .map((row) => ({
      id: row.id,
      manifest: row.manifest ? (JSON.parse(row.manifest) as DeployManifest) : null,
    }))
    .filter((row) => row.manifest?.sandbox && sandboxControllerDeploymentId(row) === controller);
  const source = candidates.find((row) => row.id === project.active_deployment_id) ?? candidates[0];
  if (!source?.manifest?.sandbox) {
    throw new Error('The project Sandbox controller has no deployment manifest.');
  }
  await provisionProjectSandboxController({
    accountId: env.CF_ACCOUNT_ID,
    apiToken: env.CF_API_TOKEN,
    apiService: env.SANDBOX_CONTROL_SERVICE ?? 'void-api',
    counters: env.SANDBOX_CONCURRENCY_COUNTER,
    db,
    projectId,
    deploymentId: source.id,
    userId: project.user_id,
    slug: project.slug,
    sandbox: source.manifest.sandbox,
  });
}

/** Checks that the controller `deployment` uses, its own or the project's, still exists. */
export async function verifySandboxController(
  accountId: string,
  apiToken: string,
  db: Db,
  projectId: string,
  deployment: Readonly<{ id: string; manifest: DeployManifest }>,
): Promise<void> {
  const controller = sandboxControllerDeploymentId(deployment);
  const settings = await readSettings(
    accountId,
    apiToken,
    sandboxControllerWorkerName(projectId, controller),
  );
  if (!settings) {
    throw new Error('Sandbox controller is missing. Redeploy the app before rolling back.');
  }
  assertOwnership(settings, projectId, controller);
  const containerName = await controllerContainerName(
    db,
    projectId,
    controller,
    controller === deployment.id ? deployment.manifest.sandbox : undefined,
  );
  const application = await findContainerApplication(
    accountId,
    apiToken,
    perDeployContainerApplicationName(projectId, controller, containerName),
  );
  if (!application || application.durable_objects?.namespace_id !== namespaceId(settings)) {
    throw new Error(
      'Sandbox container is missing or belongs to another controller. Redeploy the app before rolling back.',
    );
  }
}

/**
 * Keep the controller until its billable container is confirmed deleted. The
 * project's controller outlives the deployment that created it: only project
 * deletion removes it.
 */
export async function deleteSandboxController(
  accountId: string,
  apiToken: string,
  projectId: string,
  deploymentId: string,
  sandbox: NonNullable<DeployManifest['sandbox']>,
  counters: SandboxCounterNamespace,
  db: Db,
  cleanupComplete = true,
): Promise<void> {
  const [project] = await db
    .select({ controller: projects.sandbox_controller_deployment_id, status: projects.status })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (project?.controller === deploymentId && project.status !== 'deleting') {
    return;
  }
  const workerName = sandboxControllerWorkerName(projectId, deploymentId);
  const settings = await readSettings(accountId, apiToken, workerName);
  const application = await findContainerApplication(
    accountId,
    apiToken,
    perDeployContainerApplicationName(projectId, deploymentId, sandbox.containerName),
  );
  if (!settings) {
    if (application) {
      throw new Error(
        'Cannot verify ownership of a Sandbox container whose controller is missing.',
      );
    }
    await revokeDeploymentCapacity(counters, db, undefined, projectId, deploymentId);
    await setCleanupComplete(db, deploymentId, cleanupComplete);
    return;
  }
  assertOwnership(settings, projectId, deploymentId);
  if (application) {
    if (application.durable_objects?.namespace_id !== namespaceId(settings)) {
      throw new Error('Refusing to delete a Sandbox container belonging to another namespace.');
    }
    await deleteContainerApplicationIdempotent(accountId, apiToken, application.id);
  }
  await revokeDeploymentCapacity(counters, db, settings, projectId, deploymentId);
  // Only the project's own Workers bind its controllers. Outside project
  // deletion, Cloudflare refusing a controller that a Worker still binds keeps
  // a deployment that can still serve working. Project deletion deletes those
  // Workers next, so it forces the delete past their bindings.
  const force = project?.status === 'deleting' ? '?force=true' : '';
  const response = await fetch(`${workerUrl(accountId, workerName)}${force}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${apiToken}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok && response.status !== 404) {
    const detail = await response
      .json()
      .then((value) => {
        const body = value as { errors?: Array<{ message?: string }> };
        return body.errors
          ?.map((error) => error.message)
          .filter(Boolean)
          .join(', ');
      })
      .catch(() => undefined);
    throw new Error(
      `Sandbox controller deletion failed (HTTP ${response.status}).${detail ? ` ${detail}` : ''}`,
    );
  }
  await setCleanupComplete(db, deploymentId, cleanupComplete);
}

async function revokeDeploymentCapacity(
  counters: SandboxCounterNamespace,
  db: Db,
  settings: WorkerSettings | undefined,
  projectId: string,
  deploymentId: string,
): Promise<void> {
  const boundUserId = settings ? plainTextBinding(settings, '__VOID_USER_ID') : undefined;
  const [owner] = await db
    .select({ userId: projects.user_id })
    .from(deployments)
    .innerJoin(projects, eq(projects.id, deployments.project_id))
    .where(and(eq(deployments.id, deploymentId), eq(deployments.project_id, projectId)))
    .limit(1);
  // A transfer whose rebind failed leaves the controller bound to the
  // previous owner, so its runs may count against either account.
  const userIds = new Set([boundUserId, owner?.userId].filter((id): id is string => !!id));
  if (userIds.size === 0) {
    throw new Error('Cannot release Sandbox capacity without the deployment owner identity.');
  }
  for (const userId of userIds) {
    const counter = counters.get(counters.idFromName(`account:${userId}`));
    await counter.revokeDeployment(projectId, deploymentId);
  }
}

async function setCleanupComplete(db: Db, deploymentId: string, complete: boolean): Promise<void> {
  await db
    .update(deployments)
    .set({
      manifest: sql`jsonb_set(${deployments.manifest}::jsonb, '{sandbox,runtime,cleanupComplete}', to_jsonb(${complete}::boolean))::text`,
    })
    .where(eq(deployments.id, deploymentId));
}

/** Bounded, repeatable recovery for failed provider deletes after deployment eviction. */
export async function retrySandboxControllerCleanup(
  db: Db,
  env: Pick<ApiEnv['Bindings'], 'CF_ACCOUNT_ID' | 'CF_API_TOKEN' | 'SANDBOX_CONCURRENCY_COUNTER'>,
): Promise<void> {
  const rows = await db
    .select({
      id: deployments.id,
      projectId: deployments.project_id,
      manifest: deployments.manifest,
    })
    .from(deployments)
    .innerJoin(projects, eq(projects.id, deployments.project_id))
    .where(
      and(
        eq(deployments.retained, false),
        sql`${deployments.admission_protocol} >= 3`,
        sql`${deployments.status} IN ('live', 'failed', 'canceled')`,
        sql`${projects.active_deployment_id} IS DISTINCT FROM ${deployments.id}`,
        sql`${projects.sandbox_controller_deployment_id} IS DISTINCT FROM ${deployments.id}`,
        sql`${deployments.manifest}::jsonb #>> '{sandbox,runtime,protocol}' IN ('1', '2')`,
        sql`COALESCE(${deployments.manifest}::jsonb #>> '{sandbox,runtime,cleanupComplete}', 'false') <> 'true'`,
      ),
    )
    .orderBy(asc(deployments.updated_at), asc(deployments.id))
    .limit(16);
  for (const row of rows) {
    try {
      const manifest = row.manifest ? (JSON.parse(row.manifest) as DeployManifest) : null;
      if (!manifest?.sandbox) {
        throw new Error('Sandbox cleanup requires the deployment sandbox manifest.');
      }
      await deleteSandboxController(
        env.CF_ACCOUNT_ID,
        env.CF_API_TOKEN,
        row.projectId,
        row.id,
        manifest.sandbox,
        env.SANDBOX_CONCURRENCY_COUNTER,
        db,
      );
    } catch (error) {
      // Move a persistent provider failure behind other pending work.
      await db
        .update(deployments)
        .set({ updated_at: sql`now()` })
        .where(eq(deployments.id, row.id));
      console.error('Sandbox controller cleanup failed', { deploymentId: row.id, error });
    }
  }
}
