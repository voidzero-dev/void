import { CLOUDFLARE_API_BASE_URL } from '@void/deploy-cloudflare/api';
import {
  DEFAULT_SANDBOX_IMAGE_NAME,
  DEFAULT_SANDBOX_INSTANCE_TYPE,
  SANDBOX_NODE_IMAGE,
  sandboxInstanceTypeText,
  sortedSandboxImageNames,
} from '@void/deploy-core';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { deleteDispatchScript } from '../cf-api.ts';
import { platformCloudflareApi } from '../cloudflare-client.ts';
import { DEFAULT_DISPATCH_NAMESPACE, SANDBOX_CONTROLLER_COMPATIBILITY_DATE } from '../constants.ts';
import type { Db } from '../db.ts';
import { projectTailConsumers } from '../deploy/shared.ts';
import type { ApiEnv } from '../env.ts';
import { getProjectDeploymentWorkerName } from '../naming.ts';
import type { SandboxConcurrencyCounter } from '../sandbox-concurrency-counter.ts';
import { getSandboxControllerSource } from '../sandbox-controller-source.ts';
import { deployments, projectCleanupJobs, projects } from '../schema.ts';
import type { DeployManifest } from '../types.ts';
import {
  CF_API_BASE,
  cfFetch,
  CloudflareApiError,
  isCloudflareNotFound,
} from './cloudflare-api.ts';
import {
  deleteContainerApplicationIdempotent,
  findContainerApplication,
  perDeployContainerApplicationName,
  prepareContainerImages,
  tryCreateContainerApplication,
} from './containers.ts';

const CONTROLLER_CLASS = 'SandboxController';
const CONTROLLER_BINDING = 'SANDBOX';
const OWNER_BINDING = '__VOID_SANDBOX_OWNER';
const SANDBOX_SERVICE_BINDING = '__VOID_SANDBOX';
const IMAGES_BINDING = '__VOID_SANDBOX_IMAGES';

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
type SandboxTailConsumers = ReturnType<typeof projectTailConsumers>;

export function sandboxControllerWorkerName(projectId: string, deploymentId: string): string {
  return `void-sb-${projectId}-${deploymentId}`.toLowerCase().replaceAll('_', '-');
}

export function isManagedSandbox(manifest: DeployManifest | null | undefined): boolean {
  return manifest?.sandbox?.runtime?.protocol === 1 || manifest?.sandbox?.runtime?.protocol === 2;
}

type DeploymentSandbox = NonNullable<DeployManifest['sandbox']>;

/** What a deployment's `admission_protocol` says, whether or not it lists several images. */
export function admissionProtocol(deployment: Readonly<{ admission_protocol: number }>): number {
  return Math.abs(deployment.admission_protocol);
}
export const deploymentAdmissionProtocol = sql<number>`abs(${deployments.admission_protocol})`;

/**
 * How a deployment stores its Sandbox. Releases up to 1.21 read only `image`, and would serve an
 * app that lists several with the default alone. So that one has no `image`: the default is in
 * its list. An owner transfer there, which checks no protocol, then fails instead of rebuilding
 * the controller without the others.
 */
export function storedSandbox({ image, ...sandbox }: DeploymentSandbox): {
  sandbox: DeploymentSandbox;
  admissionProtocol?: number;
} {
  return sandbox.images && image
    ? {
        sandbox: { ...sandbox, images: { ...sandbox.images, [DEFAULT_SANDBOX_IMAGE_NAME]: image } },
        admissionProtocol: -4,
      }
    : { sandbox: { ...sandbox, image } };
}

/** Every image of a stored deployment by name, with the default. */
function deploymentImages({ image, images }: DeploymentSandbox): Record<string, string> {
  return image === undefined ? { ...images } : { ...images, [DEFAULT_SANDBOX_IMAGE_NAME]: image };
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
  if (!deployment || admissionProtocol(deployment) >= 4) {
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
        admission_protocol: deployments.admission_protocol,
      })
      .from(deployments)
      .where(and(eq(deployments.id, project.activeId), eq(deployments.project_id, projectId)))
      .limit(1);
    const manifest = active?.manifest ? (JSON.parse(active.manifest) as DeployManifest) : null;
    const runtime = manifest?.sandbox?.runtime as { cleanupComplete?: unknown } | undefined;
    if (
      active &&
      admissionProtocol(active) >= 3 &&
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
  tailConsumers: SandboxTailConsumers;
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
    tailConsumers: input.tailConsumers,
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
 * The controllers a deployment binds: its Worker binds `deployment`, a
 * candidate while the image or setup differs from the live one, and custom
 * Durable Object hosts bind `project`, the controller that serves the live app.
 */
export type DeploymentSandboxControllers = Readonly<{ deployment: string; project: string }>;

/**
 * Provisions the controller a new deployment binds at upload, and returns the
 * deployment ids that name the controllers it binds. A deploy never changes
 * the controller live Sandboxes run in: when the project's controller already
 * runs this deployment's setup, the deployment binds it; otherwise the
 * deployment gets a candidate controller of its own for prerendering, and its
 * cutover moves the project's controller to its setup. A project's first
 * Sandbox deploy creates the project's controller, which has no live
 * Sandboxes yet.
 */
export async function provisionDeploymentSandboxController(
  input: Parameters<typeof provisionProjectSandboxController>[0],
): Promise<DeploymentSandboxControllers> {
  const controller = await claimProjectSandboxController(
    input.db,
    input.projectId,
    input.deploymentId,
  );
  if (controller === input.deploymentId) {
    const project = await provisionProjectSandboxController(input);
    return { deployment: project, project };
  }
  const settings = await readSettings(
    input.accountId,
    input.apiToken,
    sandboxControllerWorkerName(input.projectId, controller),
  );
  const expected = await expectedControllerText(
    {
      projectId: input.projectId,
      deploymentId: controller,
      userId: input.userId,
      slug: input.slug,
    },
    input.sandbox,
  );
  if (settings && configurationMatches(settings, input.apiService, expected)) {
    return { deployment: controller, project: controller };
  }
  await provisionSandboxController({
    accountId: input.accountId,
    apiToken: input.apiToken,
    apiService: input.apiService,
    counters: input.counters,
    tailConsumers: input.tailConsumers,
    identity: {
      projectId: input.projectId,
      deploymentId: input.deploymentId,
      userId: input.userId,
      slug: input.slug,
    },
    sandbox: input.sandbox,
  });
  return { deployment: input.deploymentId, project: controller };
}

type ProjectSandboxControllerEnv = Pick<
  ApiEnv['Bindings'],
  | 'CF_ACCOUNT_ID'
  | 'CF_API_TOKEN'
  | 'DISPATCH_NAMESPACE'
  | 'SANDBOX_CONTROL_SERVICE'
  | 'SANDBOX_CONCURRENCY_COUNTER'
  | 'TAIL_SERVICE_NAME'
>;

/**
 * Cutover and rollback, under the project lock: moves the project's
 * controller to `deployment`'s setup and owner, which restarts running
 * containers when the image or instance type differs. A deployment that
 * prerendered with a candidate controller is bound to the project's
 * controller instead; `deleteCandidateSandboxController` removes the
 * candidate once the cutover commits. A deployment from before per-project
 * controllers keeps its own and changes nothing.
 */
export async function reconcileProjectSandboxController(
  env: ProjectSandboxControllerEnv,
  db: Db,
  projectId: string,
  deploymentId: string | null,
  manifest: DeployManifest | null,
): Promise<void> {
  const sandbox = manifest?.sandbox;
  if (!deploymentId || !sandbox || !isManagedSandbox(manifest)) {
    return;
  }
  const [project] = await db
    .select({
      user_id: projects.user_id,
      slug: projects.slug,
      controller: projects.sandbox_controller_deployment_id,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  const controller = project?.controller;
  if (!project || !controller) {
    return;
  }
  const candidate = sandbox.runtime?.controller === deploymentId && deploymentId !== controller;
  if (!candidate && sandboxControllerDeploymentId({ id: deploymentId, manifest }) !== controller) {
    return;
  }
  await provisionProjectSandboxController({
    accountId: env.CF_ACCOUNT_ID,
    apiToken: env.CF_API_TOKEN,
    apiService: env.SANDBOX_CONTROL_SERVICE ?? 'void-api',
    counters: env.SANDBOX_CONCURRENCY_COUNTER,
    tailConsumers: projectTailConsumers(env),
    db,
    projectId,
    deploymentId,
    userId: project.user_id,
    slug: project.slug,
    sandbox,
  });
  if (!candidate) {
    return;
  }
  // Both steps repeat safely, and the manifest moves last: a failure leaves
  // the deployment naming its candidate, so a replayed cutover redoes them.
  await bindWorkerToSandboxController(
    env,
    getProjectDeploymentWorkerName(project.slug, deploymentId),
    sandboxControllerWorkerName(projectId, controller),
  );
  // The candidate is still to delete, which the scheduled cleanup retries.
  await db
    .update(deployments)
    .set({
      manifest: sql`jsonb_set(${deployments.manifest}::jsonb, '{sandbox,runtime}', (${deployments.manifest}::jsonb #> '{sandbox,runtime}') || jsonb_build_object('controller', ${controller}::text, 'cleanupComplete', false))::text`,
    })
    .where(eq(deployments.id, deploymentId));
}

/**
 * After a cutover commits: deletes the candidate controller the deployment
 * prerendered with, which nothing uses any more. Best effort, outside the
 * cutover so a failed delete can't fail go-live; the scheduled cleanup
 * retries it.
 */
export async function deleteCandidateSandboxController(
  env: Pick<ApiEnv['Bindings'], 'CF_ACCOUNT_ID' | 'CF_API_TOKEN' | 'SANDBOX_CONCURRENCY_COUNTER'>,
  db: Db,
  projectId: string,
  deploymentId: string,
  sandbox: NonNullable<DeployManifest['sandbox']>,
): Promise<void> {
  await deleteSandboxController(
    env.CF_ACCOUNT_ID,
    env.CF_API_TOKEN,
    projectId,
    deploymentId,
    sandbox,
    env.SANDBOX_CONCURRENCY_COUNTER,
    db,
  ).catch((error: unknown) => {
    console.error('Candidate Sandbox controller cleanup failed; the sweep retries it', {
      deploymentId,
      error,
    });
  });
}

/**
 * For a rollback's undo: reads, under the project lock, what puts the
 * project's controller back on `deployment`'s setup, and returns a restore
 * that needs only Cloudflare, since the undo may run after the transaction
 * ends. Undefined when the deployment doesn't use the project's controller.
 */
export async function prepareSandboxControllerRestore(
  env: ProjectSandboxControllerEnv,
  db: Db,
  projectId: string,
  deployment: Readonly<{ id: string; manifest: DeployManifest | null }> | null,
): Promise<(() => Promise<void>) | undefined> {
  const sandbox = deployment?.manifest?.sandbox;
  if (!deployment || !sandbox || !isManagedSandbox(deployment.manifest)) {
    return undefined;
  }
  const [project] = await db
    .select({
      user_id: projects.user_id,
      slug: projects.slug,
      controller: projects.sandbox_controller_deployment_id,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  const controller = project?.controller;
  if (!project || !controller || sandboxControllerDeploymentId(deployment) !== controller) {
    return undefined;
  }
  const containerName = await controllerContainerName(
    db,
    projectId,
    controller,
    deployment.id === controller ? sandbox : undefined,
  );
  return async () => {
    await provisionSandboxController({
      accountId: env.CF_ACCOUNT_ID,
      apiToken: env.CF_API_TOKEN,
      apiService: env.SANDBOX_CONTROL_SERVICE ?? 'void-api',
      counters: env.SANDBOX_CONCURRENCY_COUNTER,
      tailConsumers: projectTailConsumers(env),
      identity: {
        projectId,
        deploymentId: controller,
        userId: project.user_id,
        slug: project.slug,
      },
      sandbox: { ...sandbox, containerName },
    });
  };
}

function deploymentWorkerUrl(
  env: Pick<ApiEnv['Bindings'], 'CF_ACCOUNT_ID' | 'DISPATCH_NAMESPACE'>,
  workerName: string,
): string {
  return `${CF_API_BASE}/${env.CF_ACCOUNT_ID}/workers/dispatch/namespaces/${env.DISPATCH_NAMESPACE ?? DEFAULT_DISPATCH_NAMESPACE}/scripts/${workerName}`;
}

/**
 * Points a deployment's Worker at another controller, through a settings
 * PATCH that keeps every other binding as it is (no code upload).
 */
async function bindWorkerToSandboxController(
  env: Pick<ApiEnv['Bindings'], 'CF_ACCOUNT_ID' | 'CF_API_TOKEN' | 'DISPATCH_NAMESPACE'>,
  workerName: string,
  controllerWorkerName: string,
): Promise<void> {
  const scriptUrl = deploymentWorkerUrl(env, workerName);
  const bindings = await cfFetch<ReadonlyArray<{ name: string; type: string; service?: string }>>(
    `${scriptUrl}/bindings`,
    env.CF_API_TOKEN,
  );
  const current = bindings.find((binding) => binding.name === SANDBOX_SERVICE_BINDING);
  if (!current) {
    throw new Error(`Worker ${workerName} has no Sandbox controller binding.`);
  }
  if (current.service === controllerWorkerName) {
    return;
  }
  const form = new FormData();
  form.append(
    'settings',
    new Blob(
      [
        JSON.stringify({
          bindings: bindings.map((binding) =>
            binding.name === SANDBOX_SERVICE_BINDING
              ? {
                  type: 'service',
                  name: SANDBOX_SERVICE_BINDING,
                  service: controllerWorkerName,
                  entrypoint: 'SandboxService',
                }
              : { type: 'inherit', name: binding.name },
          ),
        }),
      ],
      { type: 'application/json' },
    ),
  );
  await platformCloudflareApi(env.CF_API_TOKEN)
    .requestResponse('PATCH', `${cloudflarePath(scriptUrl)}/settings`, { form })
    .then(
      (response) => response.body?.cancel(),
      (error: unknown) => {
        throwCloudflareFailure('Sandbox controller binding update failed', error);
      },
    );
}

/**
 * Rethrows a failed Cloudflare call as an error naming what the platform was doing, with the
 * status and Cloudflare's messages. Anything but a `CloudflareApiError` is rethrown unchanged.
 */
function throwCloudflareFailure(what: string, error: unknown): never {
  if (!(error instanceof CloudflareApiError)) {
    throw error;
  }
  const detail =
    error.messages.length > 0
      ? error.messages.map((entry) => entry.message).join(', ')
      : error.message;
  throw new Error(`${what} (HTTP ${error.status}). ${detail}`, { cause: error });
}

function cloudflarePath(url: string): string {
  return url.slice(CLOUDFLARE_API_BASE_URL.length);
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
    if (isCloudflareNotFound(error)) {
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
  sandbox: NonNullable<DeployManifest['sandbox']>,
): ControllerTextBindings {
  const { instanceType = DEFAULT_SANDBOX_INSTANCE_TYPE } = sandbox;
  const images = deploymentImages(sandbox);
  // In one order, so a deploy that only reorders the list changes nothing.
  const [, ...names] = sortedSandboxImageNames(images);
  return {
    __VOID_SANDBOX_SOURCE: digest,
    __VOID_USER_ID: identity.userId,
    __PROJECT_ID: identity.projectId,
    __VOID_PROJECT_SLUG: identity.slug,
    __VOID_DEPLOYMENT_ID: identity.deploymentId,
    __VOID_SANDBOX_IMAGE: images[DEFAULT_SANDBOX_IMAGE_NAME],
    __VOID_SANDBOX_INSTANCE: sandboxInstanceTypeText(instanceType),
    ...(names.length > 0 && {
      [IMAGES_BINDING]: JSON.stringify(
        Object.fromEntries(names.map((name) => [name, images[name]])),
      ),
    }),
  };
}

/** The plain-text bindings a controller for `identity` running `sandbox`'s setup carries. */
async function expectedControllerText(
  identity: SandboxControllerIdentity,
  sandbox: NonNullable<DeployManifest['sandbox']>,
): Promise<ControllerTextBindings> {
  const digest = Array.from(
    new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(getSandboxControllerSource())),
    ),
    (byte) => byte.toString(16).padStart(2, '0'),
  ).join('');
  return controllerTextBindings(identity, digest, sandbox);
}

/** Whether the controller already runs this source, images, instance type and identity. */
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
    // A deploy that lists no images must also replace a controller that does.
    plainTextBinding(settings, IMAGES_BINDING) === expectedText[IMAGES_BINDING] &&
    control?.service === apiService &&
    control.entrypoint === 'SandboxControl'
  );
}

export async function provisionSandboxController(input: {
  accountId: string;
  apiToken: string;
  apiService: string;
  counters: SandboxCounterNamespace;
  tailConsumers: SandboxTailConsumers;
  identity: SandboxControllerIdentity;
  sandbox: NonNullable<DeployManifest['sandbox']>;
}): Promise<void> {
  const { accountId, apiToken, apiService, counters, identity, sandbox } = input;
  const workerName = sandboxControllerWorkerName(identity.projectId, identity.deploymentId);
  const source = getSandboxControllerSource();
  const expectedText = await expectedControllerText(identity, sandbox);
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
    const images = deploymentImages(sandbox);
    await prepareContainerImages(accountId, apiToken, Object.values(images));
    const create = !settings;
    const form = new FormData();
    const metadata = {
      main_module: 'index.js',
      compatibility_date: SANDBOX_CONTROLLER_COMPATIBILITY_DATE,
      compatibility_flags: ['nodejs_compat'],
      // Only with an upload: changing either on its own also restarts the
      // running Durable Objects. No deployment tag, since the controller
      // outlives the deployment that uploaded it.
      tags: [`void-project:user-${identity.slug}`],
      tail_consumers: input.tailConsumers,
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
          images: Object.fromEntries(
            Object.entries(images).filter(([, image]) => image !== SANDBOX_NODE_IMAGE),
          ),
        },
      ],
    };
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.append(
      'index.js',
      new Blob([source], { type: 'application/javascript+module' }),
      'index.js',
    );
    // A timed-out upload may still land; the next attempt finds it through its settings.
    await platformCloudflareApi(apiToken)
      .requestResponse('PUT', cloudflarePath(workerUrl(accountId, workerName)), {
        form,
        ...(create ? { headers: { 'If-None-Match': '*' } } : {}),
      })
      .then(
        (response) => response.body?.cancel(),
        (error: unknown) => {
          // Another deploy created it first; the settings read below checks it.
          if (
            error instanceof CloudflareApiError &&
            (error.status === 409 || error.status === 412)
          ) {
            return;
          }
          throwCloudflareFailure('Sandbox controller upload failed', error);
        },
      );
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
    | 'CF_ACCOUNT_ID'
    | 'CF_API_TOKEN'
    | 'SANDBOX_CONTROL_SERVICE'
    | 'SANDBOX_CONCURRENCY_COUNTER'
    | 'TAIL_SERVICE_NAME'
  >,
  db: Db,
  projectId: string,
): Promise<void> {
  // Under the project lock, like cutover and rollback, so a deploy going live
  // at the same time can't bind the controller to the previous owner after it.
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
    await rebindLockedProjectSandboxController(env, tx, projectId);
  });
}

async function rebindLockedProjectSandboxController(
  env: Parameters<typeof rebindProjectSandboxController>[0],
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
    tailConsumers: projectTailConsumers(env),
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
  await platformCloudflareApi(apiToken)
    .requestResponse(
      'DELETE',
      cloudflarePath(workerUrl(accountId, workerName)),
      project?.status === 'deleting' ? { query: { force: true } } : {},
    )
    .then(
      (response) => response.body?.cancel(),
      (error: unknown) => {
        if (!isCloudflareNotFound(error)) {
          throwCloudflareFailure('Sandbox controller deletion failed', error);
        }
      },
    );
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

async function deleteDeploymentWorker(
  env: Pick<ApiEnv['Bindings'], 'CF_ACCOUNT_ID' | 'CF_API_TOKEN' | 'DISPATCH_NAMESPACE'>,
  workerName: string,
): Promise<void> {
  await deleteDispatchScript(
    platformCloudflareApi(env.CF_API_TOKEN),
    env.CF_ACCOUNT_ID,
    env.DISPATCH_NAMESPACE ?? DEFAULT_DISPATCH_NAMESPACE,
    workerName,
  );
}

async function setCleanupComplete(db: Db, deploymentId: string, complete: boolean): Promise<void> {
  await db
    .update(deployments)
    .set({
      manifest: sql`jsonb_set(${deployments.manifest}::jsonb, '{sandbox,runtime,cleanupComplete}', to_jsonb(${complete}::boolean))::text`,
    })
    .where(eq(deployments.id, deploymentId));
}

/**
 * Bounded, repeatable recovery for failed provider deletes after a deployment
 * stops serving: eviction, a failed or canceled deploy, or a cutover that left
 * its candidate controller behind.
 */
export async function retrySandboxControllerCleanup(
  db: Db,
  env: Pick<
    ApiEnv['Bindings'],
    'CF_ACCOUNT_ID' | 'CF_API_TOKEN' | 'DISPATCH_NAMESPACE' | 'SANDBOX_CONCURRENCY_COUNTER'
  >,
): Promise<void> {
  const rows = await db
    .select({
      id: deployments.id,
      projectId: deployments.project_id,
      manifest: deployments.manifest,
      retained: deployments.retained,
      slug: projects.slug,
      activeId: projects.active_deployment_id,
    })
    .from(deployments)
    .innerJoin(projects, eq(projects.id, deployments.project_id))
    .where(
      and(
        sql`${deploymentAdmissionProtocol} >= 3`,
        sql`${deployments.status} IN ('live', 'failed', 'canceled')`,
        // An evicted deployment that isn't live, or one whose cutover moved it
        // off its candidate and left that candidate to delete. A live
        // deployment otherwise keeps a controller of its own.
        sql`((${deployments.retained} = false AND ${projects.active_deployment_id} IS DISTINCT FROM ${deployments.id})
          OR (${deployments.manifest}::jsonb #>> '{sandbox,runtime,controller}' <> ${deployments.id}
            AND ${deployments.manifest}::jsonb #>> '{sandbox,runtime,cleanupComplete}' = 'false'))`,
        sql`${projects.sandbox_controller_deployment_id} IS DISTINCT FROM ${deployments.id}`,
        // A deployment retired between deploys may still be serving. Its own job removes it.
        sql`NOT EXISTS (SELECT 1 FROM ${projectCleanupJobs}
          WHERE ${projectCleanupJobs.target} = 'retired-deployment:' || ${deployments.project_id} || ':' || ${deployments.id})`,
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
      if (!row.retained && row.activeId !== row.id) {
        // A deployment that no longer serves can still have its Worker, when
        // the delete that ended it failed. The Worker binds the controller,
        // and Cloudflare refuses to delete a controller a Worker binds.
        await deleteDeploymentWorker(env, getProjectDeploymentWorkerName(row.slug, row.id));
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
