import { createHash } from 'node:crypto';
import { apiPath } from '@void/deploy-cloudflare/api';
import type { CloudflareApiAnswer } from '@void/deploy-cloudflare/api';
import { mapPool, retry, sleep, within } from '@void/deploy-core/async';
import { APP_SOCKET_TAG } from '@void/edge/app-call';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  assetIndexLocations,
  assetIndexManifest,
  isDeployLocalAsset,
  readDeploymentAssetIndex,
} from '../asset-segments/deployment-index.ts';
import { bucketAssetLoader, readAssetBytes } from '../asset-segments/reader.ts';
import type { AssetLocation } from '../asset-segments/reader.ts';
import { legacyAssetKey } from '../asset-segments/store.ts';
import {
  assetReadTimer,
  assetUploadSlots,
  createAssetUploadSession,
  normalizeForCfAssetSession,
  uploadAssetBuckets,
  buildAssetMetadata,
  resolveAssetTypes,
} from '../assets.ts';
import type { AssetManifestEntry, AssetUploadSlots } from '../assets.ts';
import { deleteDispatchScript } from '../cf-api.ts';
import { platformCloudflareApi } from '../cloudflare-client.ts';
import { R2_CALLS_AWAITING_HEADERS } from '../concurrency.ts';
import { DEFAULT_DISPATCH_NAMESPACE } from '../constants.ts';
import { getDeployment, getProject, getProjectResources } from '../db.ts';
import type { Db, DbOrTx } from '../db.ts';
import { assertProjectNotDeleting } from '../deploy/guards.ts';
import { projectObservability } from '../deploy/shared.ts';
import type { ApiEnv } from '../env.ts';
import { generateId } from '../id.ts';
import type { InvocationBudget } from '../invocation-budget.ts';
import { recordProjectAuditEvent, SYSTEM_ACTOR } from '../project-audit.ts';
import {
  decryptPlatformCredential,
  deleteWorkerSecret,
  encryptPlatformCredential,
  putWorkerSecret,
} from '../project-secrets.ts';
import { projectCleanupJobs, projects, resources, deployments } from '../schema.ts';
import type { DeployManifest, Deployment, Resource } from '../types.ts';
import {
  findStoredWorkerModules,
  workerModuleKey,
  workerModuleKeyHash,
  writeWorkerModuleIndex,
} from '../worker-modules.ts';
import {
  DURABLE_OBJECT_UPLOAD_OUT_OF_TIME,
  WORKER_UPLOAD_IDLE_MS,
  WORKER_UPLOAD_RESPONSE_MS,
  blobWorkerModule,
  consumeStream,
  listR2Objects,
  r2WorkerModule,
  readR2Bytes,
  uploadWatchdog,
  withKnownLength,
  workerUploadBody,
  workerUploadBudget,
  WorkerModuleIntegrityError,
} from '../worker-upload.ts';
import type { WorkerModule } from '../worker-upload.ts';
import { CF_API_BASE, cfFetch, CloudflareApiError } from './cloudflare-api.ts';
import {
  putDurableSnapshotModule,
  putDurableSnapshotObject,
  SNAPSHOT_PUT_ATTEMPTS,
} from './durable-snapshot.ts';
import { ReleasePackError, releasePackKey, releasePackModules } from './release-pack.ts';
import type { ReleasePackEntry, ReleasePackProgress } from './release-pack.ts';

type Env = ApiEnv['Bindings'];
type DispatchWorkerEnv = Pick<Env, 'CF_ACCOUNT_ID' | 'CF_API_TOKEN' | 'DISPATCH_NAMESPACE'>;
type Binding = Record<string, unknown> & { type: string; name: string };
/**
 * Version 1 files live under the deployment's snapshot prefix by name.
 * Version 2 files name their content-addressed store `key` and `size`
 * (design doc 0097); version 1 readers ignore both fields.
 */
type Snapshot = {
  version?: 2;
  metadata: Record<string, unknown> & { bindings: Array<Binding> };
  files: Array<{ name: string; contentType: string; sha256: string; key?: string; size?: number }>;
};
type Credential = Awaited<ReturnType<typeof encryptPlatformCredential>>;
const OWNER = '__VOID_DURABLE_OWNER';
const RELEASE = '__VOID_DURABLE_DEPLOYMENT';
const ENTRY = '__void_durable_entry.js';

function namespace(env: Pick<Env, 'DISPATCH_NAMESPACE'>): string {
  return env.DISPATCH_NAMESPACE ?? DEFAULT_DISPATCH_NAMESPACE;
}

async function hash(bytes: ArrayBuffer): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

export async function durableObjectWorkerName(
  projectId: string,
  className: string,
): Promise<string> {
  const digest = await hash(new TextEncoder().encode(className).buffer);
  return `void-do-${projectId}-${digest.slice(0, 16)}`;
}

function url(env: DispatchWorkerEnv, worker: string): string {
  return `${CF_API_BASE}/${env.CF_ACCOUNT_ID}/workers/dispatch/namespaces/${namespace(env)}/scripts/${worker}`;
}

function marker(
  env: Pick<Env, 'DISPATCH_NAMESPACE'>,
  projectId: string,
  className: string,
): string {
  return JSON.stringify({ protocol: 1, projectId, dispatchNamespace: namespace(env), className });
}

async function readBindings(
  env: DispatchWorkerEnv,
  worker: string,
  {
    confirmWorkerExists = true,
    signal,
  }: { confirmWorkerExists?: boolean; signal?: AbortSignal } = {},
): Promise<Array<Binding> | undefined> {
  try {
    const bindings = await cfFetch<Array<Binding>>(
      `${url(env, worker)}/bindings`,
      env.CF_API_TOKEN,
      { signal },
    );
    // Dispatch can return an empty binding list for a script without a Worker.
    // Confirm absence before provisioning; an existing unmarked Worker must
    // still fail the ownership check.
    if (confirmWorkerExists && bindings.length === 0) {
      await cfFetch(`${url(env, worker)}/settings`, env.CF_API_TOKEN, { signal });
    }
    return bindings;
  } catch (error) {
    if (error instanceof CloudflareApiError && error.status === 404) {
      return undefined;
    }
    throw error;
  }
}

/** Waits between binding reads while Cloudflare does not show a write yet. */
const BINDING_READ_DELAYS_MS = [250, 500, 1000];

/**
 * How many Durable Object hosts move at once. Each upload holds one of
 * the 6 connections a Worker may have waiting for headers until its body ends,
 * and its body waits on a pack read that needs another. Four leave two for
 * those reads and the polls that confirm each move.
 */
export const HOST_MOVES_AT_ONCE = 4;

/**
 * Read a host's bindings again while `ready` rejects them. A script that was
 * just created can read back as missing or empty for a second or two. No wait
 * starts that would end past `budget`.
 */
async function readBindingsUntil(
  env: DispatchWorkerEnv,
  worker: string,
  ready: (bindings: Array<Binding> | undefined) => boolean,
  budget?: InvocationBudget,
): Promise<Array<Binding> | undefined> {
  let bindings = await readBindings(env, worker);
  for (const wait of BINDING_READ_DELAYS_MS) {
    if (ready(bindings) || (budget !== undefined && wait >= budget.remainingMs())) {
      break;
    }
    await sleep(wait);
    bindings = await readBindings(env, worker);
  }
  return bindings;
}

export function verifyManagedDurableObjectOwnership(
  env: Pick<Env, 'DISPATCH_NAMESPACE'>,
  projectId: string,
  resource: Pick<Resource, 'cf_id' | 'binding_name' | 'metadata'>,
  bindings: ReadonlyArray<{
    name: string;
    type: string;
    text?: unknown;
    class_name?: unknown;
    script_name?: unknown;
    namespace_id?: unknown;
  }>,
): string {
  const owner = bindings.find((binding) => binding.name === OWNER && binding.type === 'plain_text');
  if (owner?.text !== marker(env, projectId, resource.binding_name)) {
    throw new Error('Durable Object ownership differs from this project; refusing to modify it.');
  }
  const binding = bindings.find(
    (value) =>
      value.type === 'durable_object_namespace' &&
      value.class_name === resource.binding_name &&
      (value.script_name === undefined || value.script_name === resource.cf_id),
  );
  if (typeof binding?.namespace_id !== 'string' || !binding.namespace_id) {
    throw new Error('Durable Object namespace is missing.');
  }
  if (
    resource.metadata.namespaceId !== undefined &&
    resource.metadata.namespaceId !== binding.namespace_id
  ) {
    throw new Error('Durable Object namespace changed; refusing to replace its storage.');
  }
  return binding.namespace_id;
}
const verify = verifyManagedDurableObjectOwnership;

function release(bindings: Array<Binding>): string | null {
  const value = bindings.find(
    (binding) => binding.name === RELEASE && binding.type === 'plain_text',
  )?.text;
  if (typeof value !== 'string') {
    throw new Error('Durable Object release identity is missing.');
  }
  return value || null;
}

async function upload(
  env: Env,
  worker: string,
  metadata: Record<string, unknown>,
  modules: ReadonlyArray<WorkerModule>,
  create = false,
  run?: InvocationBudget,
  pack?: { reading: boolean },
): Promise<void> {
  // A release sends the application's modules again in one attempt, so it
  // gets as long as the application upload had, but never longer than its
  // host move was given (`run`). A stalled one is still cut by the idle and
  // response limits.
  const budget = workerUploadBudget(run, DURABLE_OBJECT_UPLOAD_OUT_OF_TIME);
  const runLimited = budget.endsAt === run?.endsAt;
  // A release replays the application's modules; stream them like the
  // application upload so the whole bundle is never held in memory.
  const body = workerUploadBody(metadata, modules);
  const watchdog = uploadWatchdog(body.progress, {
    idleMs: WORKER_UPLOAD_IDLE_MS,
    responseMs: WORKER_UPLOAD_RESPONSE_MS,
    deadline: budget.signal,
  });
  const failed = (error: unknown) => {
    const timeout = watchdog.fired();
    if (timeout === 'idle' && watchdog.stalledOn() === 'storage' && pack?.reading) {
      return new ReleasePackError('The release pack stopped providing bytes.', false);
    }
    return (
      body.failure() ??
      (timeout
        ? new Error(
            timeout === 'deadline' && runLimited
              ? 'The deployment reached its time limit during the Durable Object upload.'
              : `Durable Object upload timed out (${timeout}).`,
            { cause: error },
          )
        : error)
    );
  };
  try {
    let response: CloudflareApiAnswer;
    try {
      // The watchdog bounds the request and its answer, so the client adds no deadline.
      response = await platformCloudflareApi(env.CF_API_TOKEN).requestAnswer(
        'PUT',
        apiPath`/accounts/${env.CF_ACCOUNT_ID}/workers/dispatch/namespaces/${namespace(env)}/scripts/${worker}`,
        {
          rawBody: {
            body: withKnownLength(body.stream, body.length),
            contentType: body.contentType,
          },
          ...(create ? { headers: { 'If-None-Match': '*' } } : {}),
          signal: watchdog.signal,
          deadlineMs: Number.POSITIVE_INFINITY,
        },
      );
    } catch (error) {
      throw failed(error);
    }
    if (create && (response.status === 409 || response.status === 412)) {
      return;
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Durable Object upload failed (HTTP ${response.status}).`);
    }
    let result: { success: boolean };
    try {
      result = JSON.parse(new TextDecoder().decode(response.body)) as { success: boolean };
    } catch (error) {
      throw failed(error);
    }
    if (!result.success) {
      throw new Error('Durable Object upload failed.');
    }
  } finally {
    watchdog.dispose();
    body.release();
  }
}

/** Classes one project can have. A class it removed counts until its storage is deleted. */
export const MAX_PROJECT_CLASSES = 32;

/**
 * Whether a class was created. Its namespace is recorded once its Worker exists, so a row without
 * one is left by a deploy that failed first: it holds no data and takes no place in the limit.
 */
export function isCreatedDurableObjectClass(resource: Pick<Resource, 'metadata'>): boolean {
  return resource.metadata.namespaceId !== undefined;
}

/**
 * Every class a deployment names. A deployment from before rooms and `void/live` had lasting
 * storage lists theirs only under `websocket` and `live`.
 */
export function manifestDurableObjectClasses(manifest: DeployManifest | null): Set<string> {
  return new Set([
    ...(manifest?.durableObjects?.bindings.map(({ className }) => className) ?? []),
    ...(manifest?.websocket?.classes ?? []),
    ...(manifest?.live?.classes ?? []),
  ]);
}

/** What to do about the class limit: delete a class neither the live app nor this deploy uses. */
async function classLimitError(
  db: Db,
  projectId: string,
  existing: ReadonlySet<string>,
  added: ReadonlyArray<string>,
  manifest: DeployManifest,
): Promise<Error> {
  const activeId = (await getProject(db, projectId))?.active_deployment_id;
  const live = activeId ? await getDeployment(db, activeId) : null;
  const used = manifestDurableObjectClasses(
    live?.manifest ? (JSON.parse(live.manifest) as DeployManifest) : null,
  );
  for (const className of manifestDurableObjectClasses(manifest)) {
    used.add(className);
  }
  const unused = [...existing].filter((className) => !used.has(className)).sort();
  return new Error(
    `This project would have ${existing.size + added.length} Durable Object classes, and the limit is ${MAX_PROJECT_CLASSES}. WebSocket routes, void/live and the classes in durable-objects/ all count. Classes you removed count too, until you delete their storage. ${
      unused.length > 0
        ? `These are unused: ${unused.join(', ')}. To delete one for good, run \`void project durable-objects delete <class>\`.`
        : 'To replace a class the live app uses, deploy without it, run `void project durable-objects delete <class>`, then deploy the new one.'
    }`,
  );
}

type IdleWorkerUpload = { metadata: Record<string, unknown>; modules: Array<WorkerModule> };

function idle(env: Env, projectId: string, className: string, create = false): IdleWorkerUpload {
  return {
    metadata: {
      main_module: ENTRY,
      compatibility_date: '2026-10-01',
      bindings: [
        { type: 'durable_object_namespace', name: 'OBJECT', class_name: className },
        { type: 'plain_text', name: OWNER, text: marker(env, projectId, className) },
        { type: 'plain_text', name: RELEASE, text: '' },
      ],
      ...(create
        ? {
            migrations: {
              new_tag: 'void-durable-v1',
              steps: [{ new_sqlite_classes: [className] }],
            },
          }
        : {}),
    },
    modules: [
      blobWorkerModule(
        ENTRY,
        new Blob(
          [
            // Closes the connections other apps left in a removed room, as the SDK's own does
            // (`createTombstoneDurableObject`). Their timer is what wakes a quiet one.
            `import {DurableObject} from 'cloudflare:workers';\nexport class ${className} extends DurableObject {constructor(ctx,env){super(ctx,env);const sockets=ctx.getWebSockets('${APP_SOCKET_TAG}');for(const socket of sockets)if(socket.readyState===1)socket.close(1012,'Durable Object is inactive');if(sockets.length)ctx.waitUntil(ctx.storage.deleteAlarm());}alarm(){}fetch(){return new Response('Durable Object is inactive',{status:503});}webSocketMessage(socket){socket.close(1012,'Durable Object is inactive');}}\nexport default {fetch(){return new Response(null,{status:404});}};`,
          ],
          { type: 'application/javascript+module' },
        ),
      ),
    ],
  };
}

/** Commit ownership before provisioning, then hold the project lock through the provider write. */
export async function prepareManagedDurableObjects(
  env: Env,
  db: Db,
  projectId: string,
  deploymentId: string,
  manifest: DeployManifest,
): Promise<DeployManifest['durableObjects']> {
  const bindings = manifest.durableObjects?.bindings ?? [];
  if (bindings.length === 0) {
    return undefined;
  }
  const classes = await Promise.all(
    [...new Set(bindings.map(({ className }) => className))].map(async (className) => ({
      className,
      worker: await durableObjectWorkerName(projectId, className),
    })),
  );
  // Lock the project and return its class rows. Throws when this deploy's new classes would take
  // it over the limit. A row without a namespace is left by a deploy whose class was never
  // created: it holds no storage, so it counts only while this deploy wants the class.
  const lockClasses = async (tx: DbOrTx) => {
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
    const rows = (await getProjectResources(tx, projectId)).filter(
      (value) => value.type === 'durable-object',
    );
    const stored = new Set(
      rows.filter(isCreatedDurableObjectClass).map(({ binding_name }) => binding_name),
    );
    const added = classes.filter(({ className }) => !stored.has(className));
    if (added.length > 0 && stored.size + added.length > MAX_PROJECT_CLASSES) {
      throw await classLimitError(
        tx,
        projectId,
        stored,
        added.map(({ className }) => className),
        manifest,
      );
    }
    return rows;
  };
  // Check the whole batch before creating anything, so a refused deploy creates no class.
  await db.transaction(lockClasses);
  // A class added back after its storage was deleted must not find the old storage.
  const deletions = await db
    .select({ target: projectCleanupJobs.target })
    .from(projectCleanupJobs)
    .where(eq(projectCleanupJobs.project_id, projectId));
  const unfinished = new Set(deletions.map(({ target }) => target));
  for (const { worker } of classes) {
    if (unfinished.has(durableObjectDeletionTarget(projectId, worker))) {
      await finishDurableObjectDeletion(env, db, projectId, worker);
    }
  }
  const namespaces = Object.create(null) as Record<string, string>;
  for (const { className, worker } of classes) {
    // Commit a class's row before its Worker exists, so deleting the project finds the Worker.
    // Check the limit again, because another deploy can add classes in between.
    await db.transaction(async (tx) => {
      const rows = await lockClasses(tx);
      if (!rows.some((row) => row.binding_name === className)) {
        await tx.insert(resources).values({
          id: generateId('res'),
          project_id: projectId,
          type: 'durable-object',
          cf_id: worker,
          binding_name: className,
          metadata: { dispatchNamespace: namespace(env) },
        });
      }
    });
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
      const [project] = await tx.select().from(projects).where(eq(projects.id, projectId));
      const [deployment] = await tx
        .select()
        .from(deployments)
        .where(eq(deployments.id, deploymentId));
      if (
        !project ||
        project.status === 'deleting' ||
        !deployment ||
        !['pending', 'uploading', 'migrating', 'cutover'].includes(deployment.status)
      ) {
        throw new Error('deployment canceled');
      }
      const resource = (await getProjectResources(tx, projectId)).find(
        (value) => value.type === 'durable-object' && value.binding_name === className,
      );
      if (
        !resource ||
        resource.cf_id !== worker ||
        resource.metadata.dispatchNamespace !== namespace(env)
      ) {
        throw new Error('Durable Object resource identity differs from this installation.');
      }
      let current = await readBindings(env, worker);
      if (!current) {
        const initial = idle(env, projectId, className, true);
        await upload(env, worker, initial.metadata, initial.modules, true);
        current = await readBindingsUntil(env, worker, (value) => Boolean(value?.length));
      }
      if (!current) {
        throw new Error('Durable Object was not visible after provisioning.');
      }
      const namespaceId = verify(env, projectId, resource, current);
      namespaces[className] = namespaceId;
      await tx
        .update(resources)
        .set({ metadata: { ...resource.metadata, namespaceId } })
        .where(eq(resources.id, resource.id));
    });
  }
  return { bindings, runtime: { protocol: 1, namespaces } };
}

export function managedDurableObjectBindings(manifest: DeployManifest): Array<Binding> {
  return (manifest.durableObjects?.bindings ?? []).map((binding) => {
    const namespaceId = manifest.durableObjects?.runtime?.namespaces[binding.className];
    if (!namespaceId) {
      throw new Error('Durable Object storage has not been verified.');
    }
    // Bind the verified namespace directly: cross-script names in a dispatch namespace
    // are not resolved like ordinary Worker names.
    return {
      type: 'durable_object_namespace',
      name: binding.bindingName,
      namespace_id: namespaceId,
    };
  });
}

export async function verifyManagedDurableObjectApplicationBindings(
  env: DispatchWorkerEnv,
  worker: string,
  manifest: DeployManifest,
  {
    budget,
    delaysMs = [250, 500, 1000],
  }: { budget?: InvocationBudget | undefined; delaysMs?: ReadonlyArray<number> } = {},
): Promise<void> {
  const expectedBindings = managedDurableObjectBindings(manifest);
  if (!expectedBindings.length) {
    return;
  }
  const matchesExpected = (actual: Array<Binding> | undefined): boolean =>
    expectedBindings.every((expected) => {
      const binding = actual?.find((value) => value.name === expected.name);
      return binding?.type === expected.type && binding.namespace_id === expected.namespace_id;
    });

  // Keep queued verification inside the same budget as the uploads so a
  // slow series of reads cannot spend the time reserved for cleanup.
  const signal = budget?.signal ?? new AbortController().signal;
  const read = () => readBindings(env, worker, { confirmWorkerExists: false, signal });
  try {
    signal.throwIfAborted();
    let actual = await read();
    for (const wait of delaysMs) {
      if (matchesExpected(actual)) {
        return;
      }
      await sleep(wait, signal);
      actual = await read();
    }
    if (!matchesExpected(actual)) {
      throw new Error('Application Durable Object binding could not be verified.');
    }
  } catch (error) {
    if (signal.aborted) {
      throw new Error(
        'The deployment reached its time limit while verifying application Durable Object bindings.',
        { cause: error },
      );
    }
    throw error;
  }
}

function snapshotKey(projectId: string, deploymentId: string): string {
  return `worker-bundles/${projectId}/${deploymentId}/durable/snapshot.json`;
}

function snapshotModulePrefix(projectId: string, deploymentId: string): string {
  return `worker-bundles/${projectId}/${deploymentId}/durable/modules/`;
}

/**
 * Release snapshot module copies in flight at once. An invocation may have six
 * connections waiting for response headers, and one stops counting once its
 * headers arrive (https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections).
 * A copy's read gets its headers before the write starts, so a streaming copy
 * holds about one of the six. On a test platform copying 2,611-module
 * releases, six copies at once moved about 20.7 modules a second against
 * about 13 for three.
 */
export const DURABLE_SNAPSHOT_COPY_CONCURRENCY = R2_CALLS_AWAITING_HEADERS;

/**
 * R2 calls one module copy can make: each of its attempts reads the source,
 * writes the copy and, unless the write is acknowledged, reads it back.
 */
const DURABLE_SNAPSHOT_COPY_MAX_R2_CALLS = SNAPSHOT_PUT_ATTEMPTS * 3;

/** Store the exact code and encrypted bindings before any namespace code can change. */
export async function storeDurableObjectSnapshot(
  env: Env,
  db: Db,
  projectId: string,
  deploymentId: string,
  metadata: Snapshot['metadata'],
  modules: ReadonlyArray<WorkerModule>,
  assetsByHash: ReadonlyMap<string, { bytes: Uint8Array }> = new Map(),
  budget?: InvocationBudget,
): Promise<void> {
  if (modules.some((module) => module.name === ENTRY)) {
    throw new Error('Reserved Durable Object module name.');
  }
  // Every write checks the budget before it starts, and its end stops a
  // write that does not return.
  const signal = budget?.signal ?? new AbortController().signal;
  const checkBudget = () => budget?.signal.throwIfAborted();
  try {
    for (const [path, asset] of Object.entries(
      (metadata.assetManifest as Record<string, AssetManifestEntry>) ?? {},
    )) {
      if (!path.startsWith('/.void-deploy/')) {
        continue;
      }
      const bytes = assetsByHash.get(asset.hash)?.bytes;
      if (!bytes) {
        throw new Error('Durable Object deployment asset is missing.');
      }
      checkBudget();
      await putDurableSnapshotObject(
        env.STATIC_ASSETS_R2,
        `worker-bundles/${projectId}/${deploymentId}/durable/assets/${asset.hash}`,
        bytes,
        undefined,
        signal,
      );
    }
    // Stored input modules carry their verified digest; inline modules are
    // hashed from memory, with the MD5 a store object's ETag is compared to.
    const hashes: Array<string> = [];
    const md5s = new Map<string, string>();
    for (const module of modules) {
      checkBudget();
      if (module.sha256 !== undefined) {
        hashes.push(module.sha256);
        continue;
      }
      const digests = await within(signal, async () => streamDigests(await module.open(), signal));
      hashes.push(digests.sha256);
      md5s.set(digests.sha256, digests.md5);
    }
    // Admission already indexed store uploads under the project lock.
    const toPromote = new Map<string, WorkerModule>();
    modules.forEach((module, index) => {
      const key = workerModuleKey(projectId, hashes[index]);
      if (module.key !== key) {
        toPromote.set(hashes[index], module);
      }
    });
    if (toPromote.size > 0) {
      // A collector that read the old index must finish deleting before we
      // decide which modules to reuse. Later collectors will see this index.
      checkBudget();
      await within(signal, () =>
        db.transaction(async (tx) => {
          await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
          checkBudget();
          await within(signal, () =>
            writeWorkerModuleIndex(env.STATIC_ASSETS_R2, projectId, deploymentId, hashes),
          );
        }),
      );
      checkBudget();
      const stored = await within(signal, () =>
        findStoredWorkerModules(
          env.STATIC_ASSETS_R2,
          projectId,
          toPromote.keys(),
          'durable_snapshot',
        ),
      );
      // A stored object of another size, or another MD5 when the bytes were
      // hashed here, holds wrong bytes: overwrite that exact object. A staged
      // module of the same size is not read again to compare (design doc 0097).
      const copies: Array<{ sha256: string; module: WorkerModule; replace?: string }> = [];
      for (const [sha256, module] of toPromote) {
        const object = stored.get(sha256);
        const md5 = md5s.get(sha256);
        if (!object) {
          copies.push({ sha256, module });
        } else if (object.size !== module.size || (md5 !== undefined && object.etag !== md5)) {
          copies.push({ sha256, module, replace: object.etag });
        }
      }
      // Copies run a few at a time. The first failure aborts the others
      // rather than letting them copy the rest.
      await mapPool(
        copies,
        async ({ sha256, module, replace }, _index, copySignal) => {
          checkBudget();
          await putDurableSnapshotModule(
            env.STATIC_ASSETS_R2,
            workerModuleKey(projectId, sha256),
            module,
            sha256,
            copySignal,
            replace,
          );
        },
        { concurrency: DURABLE_SNAPSHOT_COPY_CONCURRENCY, signal },
      );
    }
    const files: Snapshot['files'] = modules.map((module, index) => ({
      name: module.name,
      contentType: module.type,
      sha256: hashes[index],
      key: workerModuleKey(projectId, hashes[index]),
      size: module.size,
    }));
    const credential = await encryptPlatformCredential(
      env,
      projectId,
      `durable:${deploymentId}`,
      JSON.stringify({ version: 2, metadata, files } satisfies Snapshot),
    );
    checkBudget();
    await putDurableSnapshotObject(
      env.STATIC_ASSETS_R2,
      snapshotKey(projectId, deploymentId),
      JSON.stringify(credential),
      undefined,
      signal,
    );
  } catch (error) {
    // A write the budget stopped may reject with a copy of its reason; report the budget's end.
    signal.throwIfAborted();
    throw error;
  }
  await db
    .update(deployments)
    .set({ bundle_stored: true })
    .where(and(eq(deployments.id, deploymentId), eq(deployments.project_id, projectId)));
}

/** Lowercase hex SHA-256 and MD5 of a stream, read once. */
async function streamDigests(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<{ sha256: string; md5: string }> {
  const sha256 = createHash('sha256');
  const md5 = createHash('md5');
  await consumeStream(stream, signal, (chunk) => {
    sha256.update(chunk);
    md5.update(chunk);
  });
  return { sha256: sha256.digest('hex'), md5: md5.digest('hex') };
}

/**
 * The application modules a stored release snapshot holds (`bundle_stored`).
 * Security scans read a recovered inline deploy from here (design doc 0095, M10).
 */
export async function loadStoredWorkerModules(
  env: Pick<
    Env,
    'STATIC_ASSETS_R2' | 'PROJECT_SECRET_KEYS_JSON' | 'PROJECT_SECRET_ACTIVE_KEY_VERSION'
  >,
  projectId: string,
  deploymentId: string,
  signal?: AbortSignal,
): Promise<Array<WorkerModule>> {
  return (await loadSnapshot(env, projectId, deploymentId, signal)).modules;
}

type SnapshotEnv = Pick<
  Env,
  'STATIC_ASSETS_R2' | 'PROJECT_SECRET_KEYS_JSON' | 'PROJECT_SECRET_ACTIVE_KEY_VERSION'
>;

/** The release snapshot. Once `signal` aborts, its read stops and a late body is cancelled. */
async function readSnapshot(
  env: SnapshotEnv,
  projectId: string,
  deploymentId: string,
  signal?: AbortSignal,
): Promise<Snapshot | undefined> {
  const bytes = await readR2Bytes(
    env.STATIC_ASSETS_R2,
    snapshotKey(projectId, deploymentId),
    signal,
  );
  if (!bytes) {
    return undefined;
  }
  const credential = JSON.parse(new TextDecoder().decode(bytes)) as Credential;
  return JSON.parse(
    await decryptPlatformCredential(env, projectId, `durable:${deploymentId}`, credential),
  ) as Snapshot;
}

/**
 * Set a project secret, or delete it with `null`, in the live release's class hosts. The release
 * snapshot takes the change first: a host that moves back to this release, such as after a failed
 * deploy, gets its secrets from there.
 */
export async function setDurableObjectSecret(
  env: Env,
  projectId: string,
  live: Pick<Deployment, 'id' | 'manifest'>,
  name: string,
  value: string | null,
): Promise<void> {
  const manifest = live.manifest ? (JSON.parse(live.manifest) as DeployManifest) : null;
  const classes = new Set(manifest?.durableObjects?.bindings.map(({ className }) => className));
  if (classes.size === 0) {
    return;
  }
  const snapshot = await readSnapshot(env, projectId, live.id);
  if (!snapshot) {
    throw new WorkerModuleIntegrityError('Durable Object release snapshot is missing.');
  }
  // As in the application Worker, a new secret replaces a plain variable of the same name.
  const bindings = snapshot.metadata.bindings.filter(
    (binding) => binding.name !== name || (value === null && binding.type !== 'secret_text'),
  );
  if (value !== null) {
    bindings.push({ type: 'secret_text', name, text: value });
  }
  const credential = await encryptPlatformCredential(
    env,
    projectId,
    `durable:${live.id}`,
    JSON.stringify({
      ...snapshot,
      metadata: { ...snapshot.metadata, bindings },
    } satisfies Snapshot),
  );
  await retry(
    () => env.STATIC_ASSETS_R2.put(snapshotKey(projectId, live.id), JSON.stringify(credential)),
    { delays: [200, 400], retryOn: () => true },
  );
  await mapPool(
    [...classes],
    async (className) => {
      const worker = await durableObjectWorkerName(projectId, className);
      await (value === null
        ? deleteWorkerSecret(env, namespace(env), worker, name)
        : putWorkerSecret(env, namespace(env), worker, name, value));
    },
    { concurrency: HOST_MOVES_AT_ONCE },
  );
}

/**
 * The modules of a release's pack, in pack order, from its version 2
 * snapshot: the upload body wrote the pack from the same module list.
 * Undefined for a release without one; the pack is then not used. The read
 * stops once `signal` aborts.
 */
export async function releasePackEntries(
  env: SnapshotEnv,
  projectId: string,
  deploymentId: string,
  signal: AbortSignal,
): Promise<Array<ReleasePackEntry> | undefined> {
  const snapshot = await readSnapshot(env, projectId, deploymentId, signal);
  if (snapshot?.version !== 2) {
    return undefined;
  }
  const entries: Array<ReleasePackEntry> = [];
  for (const file of snapshot.files) {
    if (file.size === undefined) {
      return undefined;
    }
    entries.push({ sha256: file.sha256, size: file.size });
  }
  return entries;
}

async function loadSnapshot(
  env: SnapshotEnv,
  projectId: string,
  deploymentId: string,
  signal?: AbortSignal,
): Promise<{ snapshot: Snapshot; modules: Array<WorkerModule> }> {
  const snapshot = await readSnapshot(env, projectId, deploymentId, signal);
  // A release missing its snapshot or a module, or whose module changed,
  // stays that way: these throw WorkerModuleIntegrityError, which no retry
  // fixes. Anything else may be R2 failing for a moment.
  if (!snapshot) {
    throw new WorkerModuleIntegrityError('Durable Object release snapshot is missing.');
  }
  const errors = {
    missing: 'Durable Object release module is missing.',
    changed: 'Durable Object release module changed.',
  };
  // A version 1 release keeps its modules under its own prefix, and one
  // listing gives every module's size, which the streamed upload declares
  // before it starts. Version 2 records the store key and size. Bytes are
  // checked against the recorded digest as they stream.
  const prefix = snapshotModulePrefix(projectId, deploymentId);
  let legacy: Awaited<ReturnType<typeof listR2Objects>> | undefined;
  const modules: Array<WorkerModule> = [];
  for (const file of snapshot.files) {
    let key = file.key;
    let size = file.size;
    if (key === undefined || size === undefined) {
      legacy ??= await listR2Objects(env.STATIC_ASSETS_R2, prefix);
      key = `${prefix}${file.name}`;
      size = legacy.get(key)?.size;
      if (size === undefined) {
        throw new WorkerModuleIntegrityError(errors.missing);
      }
    } else if (workerModuleKeyHash(projectId, key) !== file.sha256) {
      throw new WorkerModuleIntegrityError(errors.changed);
    }
    modules.push(
      r2WorkerModule(
        env.STATIC_ASSETS_R2,
        { name: file.name, key, type: file.contentType, size, sha256: file.sha256 },
        errors,
      ),
    );
  }
  return { snapshot, modules };
}

/** One module of a version 2 release missing from its own prefix. */
export type DurableSnapshotCopy = Readonly<{
  deploymentId: string;
  target: string;
  module: WorkerModule;
  sha256: string;
}>;

/**
 * List what a version 2 release lacks under its own prefix, where releases
 * before the module store look for its modules (design doc 0097). Version 1
 * readers ignore the store `key` and `size`, so the snapshot itself stays as
 * it is. Costs the snapshot read and the prefix listing, one after the other.
 */
export async function planDurableSnapshotMaterialize(
  env: Pick<
    Env,
    'STATIC_ASSETS_R2' | 'PROJECT_SECRET_KEYS_JSON' | 'PROJECT_SECRET_ACTIVE_KEY_VERSION'
  >,
  projectId: string,
  deploymentId: string,
): Promise<{ modules: number; pending: Array<DurableSnapshotCopy> }> {
  const { snapshot, modules } = await loadSnapshot(env, projectId, deploymentId);
  const prefix = snapshotModulePrefix(projectId, deploymentId);
  const legacy = await listR2Objects(env.STATIC_ASSETS_R2, prefix);
  const pending = snapshot.files.flatMap((file, index) => {
    const target = `${prefix}${file.name}`;
    const module = modules[index];
    return file.key === undefined || legacy.get(target)?.size === module.size
      ? []
      : [{ deploymentId, target, module, sha256: file.sha256 }];
  });
  return { modules: snapshot.files.length, pending };
}

/**
 * Copy modules a plan found missing, `DURABLE_SNAPSHOT_COPY_CONCURRENCY` at a
 * time. None starts once `budget` ends (except the first, so every call makes
 * progress) or once its R2 calls cannot hold a copy's most. Returns which
 * copies finished and the releases whose copies failed.
 */
export async function copyDurableSnapshotModules(
  r2: Pick<R2Bucket, 'put' | 'get'>,
  copies: ReadonlyArray<DurableSnapshotCopy>,
  budget?: InvocationBudget,
) {
  const copied = new Set<DurableSnapshotCopy>();
  const errors = new Map<string, unknown>();
  let started = 0;
  await mapPool(
    copies,
    async (copy) => {
      if (errors.has(copy.deploymentId) || (started > 0 && budget?.signal.aborted)) {
        return;
      }
      if (budget && !budget.r2.reserve(DURABLE_SNAPSHOT_COPY_MAX_R2_CALLS)) {
        return;
      }
      started++;
      try {
        await putDurableSnapshotModule(r2, copy.target, copy.module, copy.sha256);
        copied.add(copy);
      } catch (error) {
        errors.set(copy.deploymentId, error);
      } finally {
        budget?.r2.release(DURABLE_SNAPSHOT_COPY_MAX_R2_CALLS);
      }
    },
    { concurrency: DURABLE_SNAPSHOT_COPY_CONCURRENCY },
  );
  return { copied, errors };
}

/** What a host replay logs once the host runs its release. */
type HostReplayTiming = {
  modules: number;
  moduleBytes: number;
  uploadMs: number;
  assetHashes: number;
  assetMs: number;
  /** Where the replay read its modules: the pack, or why it fell back to the store. */
  pack?: 'read' | 'failed' | NonNullable<ReleasePackProgress['fallback']>;
};

async function restoreObject(
  env: Env,
  projectId: string,
  resource: Resource,
  deploymentId: string | null,
  budget?: InvocationBudget,
  // Shared by the hosts that move together, so they hold the asset bytes of
  // at most one upload's slots between them.
  slots?: AssetUploadSlots,
): Promise<void> {
  const startedAt = Date.now();
  const timing: HostReplayTiming = {
    modules: 0,
    moduleBytes: 0,
    uploadMs: 0,
    assetHashes: 0,
    assetMs: 0,
  };
  const current = await readBindings(env, resource.cf_id);
  if (!current) {
    throw new Error('Durable Object Worker is missing.');
  }
  const namespaceId = verify(env, projectId, resource, current);
  if (release(current) === deploymentId) {
    return;
  }
  if (deploymentId === null) {
    const inactive = idle(env, projectId, resource.binding_name);
    await upload(env, resource.cf_id, inactive.metadata, inactive.modules, false, budget);
  } else {
    const { snapshot, modules } = await loadSnapshot(env, projectId, deploymentId);
    const main = snapshot.metadata.main_module as string;
    const customClasses = snapshot.metadata.customClasses as Record<string, string>;
    const appBindings = await readBindings(env, snapshot.metadata.appWorker as string);
    const proxyToken = appBindings?.find(
      (value) => value.name === '__VOID_PROXY_TOKEN' && value.type === 'plain_text',
    );
    if (typeof proxyToken?.text !== 'string') {
      throw new Error('Application proxy token is missing.');
    }
    const bindings: Array<Binding> = [];
    for (const binding of snapshot.metadata.bindings) {
      if (binding.type !== 'durable_object_namespace') {
        bindings.push(binding.name === '__VOID_PROXY_TOKEN' ? proxyToken : binding);
        continue;
      }
      if (customClasses[binding.name] === resource.binding_name) {
        bindings.push({
          type: binding.type,
          name: binding.name,
          class_name: resource.binding_name,
        });
      } else if (typeof binding.namespace_id === 'string') {
        bindings.push(binding);
      } else {
        const linked = appBindings?.find(
          (entry) =>
            entry.type === binding.type &&
            entry.name === binding.name &&
            entry.class_name === binding.class_name,
        );
        if (typeof linked?.namespace_id !== 'string') {
          throw new Error('Application Durable Object namespace is missing.');
        }
        bindings.push({
          type: binding.type,
          name: binding.name,
          namespace_id: linked.namespace_id,
        });
      }
    }
    const {
      migrations: _migrations,
      assets: originalAssets,
      assetManifest: originalAssetManifest,
      assetIndex,
      appWorker: _appWorker,
      customClasses: _classes,
      logProject: _logProject,
      ...base
    } = snapshot.metadata;
    // Asset upload tokens belong to a script and expire. Recreate the asset
    // attachment for this Worker, including when replaying an old release.
    let assets: ReturnType<typeof buildAssetMetadata> | undefined;
    if (bindings.some((binding) => binding.type === 'assets')) {
      const assetStartedAt = Date.now();
      // A snapshot binds its deployment's index by digest (design doc 0107);
      // older snapshots list every asset, each in its own object.
      const deployLocal = (originalAssetManifest ?? {}) as Record<string, AssetManifestEntry>;
      const index =
        typeof assetIndex === 'string'
          ? await readDeploymentAssetIndex(
              env.STATIC_ASSETS_R2,
              projectId,
              deploymentId,
              assetIndex,
            )
          : null;
      const assetManifest = index ? assetIndexManifest(index) : deployLocal;
      const locations = index ? assetIndexLocations(index) : new Map<string, AssetLocation>();
      for (const [path, entry] of Object.entries(assetManifest)) {
        const key = isDeployLocalAsset(path)
          ? `worker-bundles/${projectId}/${deploymentId}/durable/assets/${entry.hash}`
          : index
            ? undefined
            : legacyAssetKey(projectId, entry.hash);
        if (key) {
          locations.set(entry.hash, { key, offset: 0, size: entry.size });
        }
      }
      const session = await createAssetUploadSession(
        env.CF_ACCOUNT_ID,
        env.CF_API_TOKEN,
        namespace(env),
        resource.cf_id,
        normalizeForCfAssetSession(assetManifest),
      );
      const hashes = [...new Set(session.buckets.flat())];
      const typeOf = resolveAssetTypes(assetManifest, hashes);
      // The upload reads each bucket as it reaches it. Reads end with the
      // release's budget rather than spending the Worker upload's time.
      const signal = budget?.signal ?? new AbortController().signal;
      const readTimer = assetReadTimer();
      const readBucket = bucketAssetLoader(session.buckets, (bucket, stop) =>
        readTimer.time(readAssetBytes(env.STATIC_ASSETS_R2, locations, bucket, stop)),
      );
      let jwt: string;
      try {
        jwt = await uploadAssetBuckets(
          env.CF_ACCOUNT_ID,
          session.jwt,
          session.buckets,
          async (hash, reads) => ({
            // Once the restore has failed or reached its deadline, nothing new
            // starts, and a late body is cancelled unread.
            bytes: await readBucket(hash, AbortSignal.any([signal, reads])),
            ...typeOf(hash),
          }),
          { readTimer, slots },
        );
      } catch (error) {
        if (signal.aborted) {
          throw new Error(
            'The deployment reached its time limit while reading Durable Object assets.',
            { cause: error },
          );
        }
        throw error;
      }
      timing.assetHashes = hashes.length;
      timing.assetMs = Date.now() - assetStartedAt;
      assets = buildAssetMetadata(
        jwt,
        (originalAssets as ReturnType<typeof buildAssetMetadata>)?.config,
      );
    }
    const metadata = {
      ...base,
      // A saved release keeps the Workers Logs setting it was deployed with;
      // the installation's current setting wins.
      observability: projectObservability(env),
      ...(assets ? { assets } : {}),
      main_module: ENTRY,
      tags: [`void-project:${snapshot.metadata.logProject}`, `void-deployment:${deploymentId}`],
      bindings: [
        ...bindings,
        { type: 'plain_text', name: OWNER, text: marker(env, projectId, resource.binding_name) },
        { type: 'plain_text', name: RELEASE, text: deploymentId },
      ],
    };
    const entry = blobWorkerModule(
      ENTRY,
      new Blob(
        [
          `export {${resource.binding_name}} from ${JSON.stringify('./' + main)};\nexport default {fetch(){return new Response(null,{status:404});}};`,
        ],
        { type: 'application/javascript+module' },
      ),
    );
    // One read of the release pack instead of one per module (design doc 0098).
    const packKey = releasePackKey(projectId, deploymentId);
    const progress: ReleasePackProgress = { reading: false };
    const packed = releasePackModules(env.STATIC_ASSETS_R2, packKey, modules, progress);
    const uploadStartedAt = Date.now();
    timing.modules = modules.length + 1;
    timing.moduleBytes = modules.reduce((sum, module) => sum + module.size, entry.size);
    try {
      await upload(env, resource.cf_id, metadata, [...packed, entry], false, budget, progress);
      timing.pack = progress.fallback ?? 'read';
    } catch (error) {
      if (!(error instanceof ReleasePackError)) {
        throw error;
      }
      // The body stopped before its closing boundary, so Cloudflare saved
      // nothing and the asset token is unused. Replay from the store, with
      // the time a first attempt gets: the pack attempt may have used most of
      // its own.
      console.warn('[durable-objects] release pack failed; replaying from the store', {
        worker: resource.cf_id,
        deploymentId,
        corrupt: error.corrupt,
        err: error.message,
      });
      if (error.corrupt) {
        await env.STATIC_ASSETS_R2.delete(packKey).catch(() => {});
      }
      timing.pack = 'failed';
      await upload(env, resource.cf_id, metadata, [...modules, entry], false, budget);
    }
    timing.uploadMs = Date.now() - uploadStartedAt;
  }
  const published = (after: Array<Binding> | undefined): after is Array<Binding> =>
    after !== undefined &&
    verify(env, projectId, resource, after) === namespaceId &&
    release(after) === deploymentId;
  const pollStartedAt = Date.now();
  const after = await readBindingsUntil(
    env,
    resource.cf_id,
    (value) => {
      try {
        return published(value);
      } catch {
        return false;
      }
    },
    budget,
  );
  if (!published(after)) {
    throw new Error('Durable Object publication could not be verified.');
  }
  console.info('[durable-objects] host released', {
    worker: resource.cf_id,
    deploymentId,
    ...timing,
    pollMs: Date.now() - pollStartedAt,
    durationMs: Date.now() - startedAt,
  });
}

/**
 * Move class hosts for a deploy or rollback. A deploy and the rollback route
 * call it outside the project lock first, with `beforeHost` checking they
 * still own the operation. The cutover fence then calls it under the lock
 * through `reconcileManagedResources`, where only idle hosts are left to
 * write (see `moveDurableObjectHosts`). Captures undo before each provider write.
 * `budget` is what a queued deployment run has left for its host moves (its
 * cutover budget), the uploads that undo this pass included. The recorded undo
 * gets no budget: compensation runs it in the time this pass leaves.
 * `beforeHost` runs before each batch of host moves; a caller moving hosts
 * outside the lock throws from it to stop once it no longer owns the operation.
 * `onlyFrom` limits the pass to hosts that still run that release. A host on
 * any other release belongs to whoever moved it there.
 * `restoreEach` is for a pass that puts hosts back after a failure. A host that
 * cannot be checked or moved does not stop the others: the pass moves every
 * host it can, then throws one error naming those it could not. Otherwise a
 * host that does not match stops the pass before any host moves. Nothing
 * undoes a restore, so its hosts may use all the time left in `budget`.
 */
export async function reconcileManagedDurableObjects(
  env: Env,
  db: Db,
  projectId: string,
  deploymentId: string | null,
  manifest: DeployManifest | null,
  {
    recordUndo,
    budget,
    resources: projectResources,
    beforeHost,
    onlyFrom,
    restoreEach = false,
  }: {
    recordUndo?: (undo: () => Promise<void>) => void;
    budget?: InvocationBudget | undefined;
    /** The project's resources, when the caller has read them. */
    resources?: ReadonlyArray<Resource>;
    beforeHost?: () => Promise<void>;
    onlyFrom?: string;
    restoreEach?: boolean;
  } = {},
): Promise<void> {
  const { moves, failures } = await planHostMoves(env, db, projectId, deploymentId, manifest, {
    resources: projectResources,
    onlyFrom,
    restoreEach,
  });
  // Undoing a move replays a release onto the host again, which takes about as
  // long as the move did. So each batch of a pass that may be undone uses half
  // of what is left in `budget` once the batches this pass already moved
  // are paid for. Hosts in a batch move at once: each move reads its release
  // pack once, so a batch takes about as long as one move, and so does undoing
  // it. The moves share one set of asset upload slots, so a batch holds the
  // asset bytes of at most three buckets, as one move does.
  const slots = assetUploadSlots();
  let movedMs = 0;
  for (let index = 0; index < moves.length; index += HOST_MOVES_AT_ONCE) {
    const batch = moves.slice(index, index + HOST_MOVES_AT_ONCE);
    await beforeHost?.();
    const started = Date.now();
    const hostBudget =
      budget === undefined || restoreEach
        ? budget
        : budget.share((budget.remainingMs() - movedMs) / 2);
    // Write each class's row before its upload can land: a class deletion takes the row's version
    // as proof that the class has not run since it was reviewed. A write after the upload would
    // be skipped when the call fails although Cloudflare applied it, and a retry then finds the
    // host in place and moves nothing.
    await db
      .update(resources)
      .set({ metadata: sql`${resources.metadata}` })
      .where(
        inArray(
          resources.id,
          batch.map(({ resource }) => resource.id),
        ),
      );
    const outcomes = await Promise.allSettled(
      batch.map(async ({ resource, previous, next }) => {
        recordUndo?.(() => restoreObject(env, projectId, resource, previous));
        await restoreObject(env, projectId, resource, next, hostBudget, slots);
      }),
    );
    movedMs += Date.now() - started;
    for (const [position, outcome] of outcomes.entries()) {
      const { resource, next } = batch[position];
      if (outcome.status === 'rejected') {
        failures.push({ resource, error: outcome.reason });
        continue;
      }
      const [deployment] = next
        ? await db.select().from(deployments).where(eq(deployments.id, next))
        : [];
      await db
        .update(resources)
        .set({
          metadata: { ...resource.metadata, proxyTokenGen: deployment?.proxy_token_gen ?? null },
        })
        .where(eq(resources.id, resource.id));
    }
    if (failures.length > 0 && !restoreEach) {
      throw failures[0].error;
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures.map(({ error }) => error),
      `Durable Object hosts could not be restored: ${failures
        .map(({ resource }) => resource.binding_name)
        .join(', ')}.`,
    );
  }
}

/** A class host that is not on the release a pass wants. */
type HostMove = { resource: Resource; previous: string | null; next: string | null };

/**
 * Read every class host and list those not on `deploymentId`'s release, or
 * the idle script for a class `manifest` does not declare. Writes nothing.
 * Without `restoreEach`, a host that does not match throws; with it, it is
 * listed among the failures and the others are still read.
 */
async function planHostMoves(
  env: Env,
  db: Db,
  projectId: string,
  deploymentId: string | null,
  manifest: DeployManifest | null,
  {
    resources: projectResources,
    onlyFrom,
    restoreEach,
  }: { resources?: ReadonlyArray<Resource>; onlyFrom?: string; restoreEach: boolean },
): Promise<{ moves: Array<HostMove>; failures: Array<{ resource: Resource; error: unknown }> }> {
  const desired = new Set(
    manifest?.durableObjects?.bindings.map((binding) => binding.className) ?? [],
  );
  const moves: Array<HostMove> = [];
  const failures: Array<{ resource: Resource; error: unknown }> = [];
  const check = async (resource: Resource) => {
    if (
      resource.cf_id !== (await durableObjectWorkerName(projectId, resource.binding_name)) ||
      resource.metadata.dispatchNamespace !== namespace(env)
    ) {
      throw new Error('Durable Object resource does not belong to this installation.');
    }
    const current = await readBindings(env, resource.cf_id);
    if (!current) {
      // A deploy that ends before it creates a class's Worker leaves only the class's row. The
      // namespace is recorded once the Worker exists, so without one there is nothing to idle.
      if (resource.metadata.namespaceId === undefined && !desired.has(resource.binding_name)) {
        return;
      }
      throw new Error('Durable Object Worker is missing.');
    }
    // Skip a host this pass leaves alone before checking it against
    // `manifest`, so that host cannot stop the pass for the others.
    if (onlyFrom !== undefined && release(current) !== onlyFrom) {
      return;
    }
    const namespaceId = verify(env, projectId, resource, current);
    const expected = manifest?.durableObjects?.runtime?.namespaces[resource.binding_name];
    if (desired.has(resource.binding_name) && expected !== namespaceId) {
      throw new Error('Durable Object release references different storage.');
    }
    const previous = release(current);
    const next = desired.has(resource.binding_name) ? deploymentId : null;
    if (previous !== next) {
      moves.push({ resource, previous, next });
    }
  };
  for (const resource of projectResources ?? (await getProjectResources(db, projectId))) {
    if (resource.type !== 'durable-object') {
      continue;
    }
    if (!restoreEach) {
      await check(resource);
      continue;
    }
    try {
      await check(resource);
    } catch (error) {
      failures.push({ resource, error });
    }
  }
  return { moves, failures };
}

/**
 * A class host is not on the release a locked restore expects. The restore
 * moves it outside the lock and tries again (`finishAfterHostMoves`).
 */
export class DurableObjectHostsNotInPlaceError extends Error {}

/** How many times a restore moves hosts before its locked finish gives up. */
export const HOST_RESTORE_ATTEMPTS = 3;

/** The wait before a restore's second host move; it doubles for the third. */
const HOST_RESTORE_BACKOFF_MS = 250;

/**
 * Move every class host of a project to `target`'s release, idling a class
 * `target` does not declare, or every class for `null`. This is the one way a
 * deployment restore moves hosts: compensation, recovery, admission and a
 * superseded deployment all call it. It is a `restoreEach` pass.
 *
 * Callers run it outside the project lock, under a claim that keeps other
 * deployments out, and throw from `owns` once they have lost it. A restore
 * or rollback writes no host while the lock is held: its locked pass only
 * verifies hosts (see `finishAfterHostMoves`). Hosts are written under the
 * lock only by:
 * - a superseded deployment putting back the hosts it moved. It has lost its
 *   cutover and holds no claim, so only the lock keeps the takeover from going
 *   live meanwhile;
 * - a deploy's cutover fence (`publish-worker.ts`, `publish-static.ts`),
 *   which writes idle scripts; a Worker deploy moves its release hosts
 *   outside the lock first. Idle scripts are small and carry no deployment
 *   identity, so a superseded one must not land after its replacement goes
 *   live;
 * - `prepareManagedDurableObjects` creating the idle host of a new class.
 *
 * Before each batch the project must not be deleting, and `owns` must not
 * throw. Hosts already on their release are only read. `onlyFrom` limits the
 * move to hosts that still run that release.
 */
export async function moveDurableObjectHosts(
  env: Env,
  db: Db,
  projectId: string,
  target: Pick<Deployment, 'id' | 'manifest'> | null,
  {
    budget,
    owns,
    onlyFrom,
  }: { budget: InvocationBudget; owns: () => Promise<void>; onlyFrom?: string },
): Promise<void> {
  if (target && !target.manifest) {
    throw new Error(`deployment ${target.id} has no manifest to restore Durable Object hosts from`);
  }
  await reconcileManagedDurableObjects(
    env,
    db,
    projectId,
    target?.id ?? null,
    target?.manifest ? (JSON.parse(target.manifest) as DeployManifest) : null,
    {
      budget,
      beforeHost: async () => {
        await assertProjectNotDeleting(db, projectId);
        await owns();
      },
      onlyFrom,
      restoreEach: true,
    },
  );
}

/**
 * Run a restore's locked `finish` once `move` has put the hosts in place.
 * The finish's replays only verify hosts and throw
 * `DurableObjectHostsNotInPlaceError` for one that is not in place, which
 * rolls the finish back and runs `move` again outside the lock, up to
 * `HOST_RESTORE_ATTEMPTS` times, after a short wait that ends before
 * `budget`, the moves' own, ends. `finish` learns whether this is its last
 * attempt, after which a host not in place fails it like any other error.
 */
export async function finishAfterHostMoves<T>(
  move: () => Promise<void>,
  finish: (lastAttempt: boolean) => Promise<T>,
  { deploymentId, budget }: { deploymentId: string; budget: InvocationBudget },
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    if (attempt > 1) {
      // Let a brief R2 or provider failure pass before moving again.
      await sleep(Math.min(HOST_RESTORE_BACKOFF_MS * 2 ** (attempt - 2), budget.remainingMs()));
    }
    await move();
    try {
      return await finish(attempt === HOST_RESTORE_ATTEMPTS);
    } catch (error) {
      if (
        !(error instanceof DurableObjectHostsNotInPlaceError) ||
        attempt === HOST_RESTORE_ATTEMPTS
      ) {
        throw error;
      }
      console.warn('[durable-objects] class hosts not in place; moving them again', {
        deploymentId,
        attempt,
        err: error.message,
      });
    }
  }
}

/**
 * Check, without writing, that every class host runs `deploymentId`'s release,
 * or the idle script for a class `manifest` does not declare. Throws
 * `DurableObjectHostsNotInPlaceError` for the first that does not.
 */
export async function verifyManagedDurableObjects(
  env: Env,
  db: Db,
  projectId: string,
  deploymentId: string | null,
  manifest: DeployManifest | null,
  resources?: ReadonlyArray<Resource>,
): Promise<void> {
  const { moves } = await planHostMoves(env, db, projectId, deploymentId, manifest, {
    resources,
    restoreEach: false,
  });
  if (moves.length > 0) {
    const [{ resource, previous, next }] = moves;
    throw new DurableObjectHostsNotInPlaceError(
      `Durable Object host ${resource.cf_id} runs ${previous ?? 'no release'}, not ${next ?? 'no release'}.`,
    );
  }
}

export async function deleteManagedDurableObject(
  env: Env,
  projectId: string,
  resource: Pick<Resource, 'cf_id' | 'binding_name' | 'metadata'>,
): Promise<void> {
  const worker = await durableObjectWorkerName(projectId, resource.binding_name);
  if (worker !== resource.cf_id || resource.metadata.dispatchNamespace !== namespace(env)) {
    throw new Error('Durable Object cleanup ownership differs.');
  }
  const bindings = await readBindings(env, worker);
  if (!bindings) {
    return;
  }
  verify(env, projectId, { ...resource, type: 'durable-object' } as Resource, bindings);
  await deleteDispatchScript(
    platformCloudflareApi(env.CF_API_TOKEN),
    env.CF_ACCOUNT_ID,
    namespace(env),
    worker,
    { force: true },
  );
}

function durableObjectDeletionTarget(projectId: string, worker: string): string {
  return `durable-object-storage:${projectId}:${worker}`;
}

/**
 * Queue the deletion of a class's storage; `finishDurableObjectDeletion` runs it. Call it under
 * the project lock. It replaces a job already queued for the class, which names either the same
 * storage or storage that went when the class was created again.
 *
 * The job has its own kind so an earlier platform release leaves it alone. That release would run
 * a `cf-resource` job without checking whether a deploy has since taken the storage back.
 */
export async function queueDurableObjectDeletion(
  tx: Db,
  projectId: string,
  resource: Pick<Resource, 'cf_id' | 'binding_name' | 'metadata'>,
): Promise<void> {
  const payload = {
    cfId: resource.cf_id,
    className: resource.binding_name,
    metadata: JSON.stringify(resource.metadata),
  };
  await tx
    .insert(projectCleanupJobs)
    .values({
      target: durableObjectDeletionTarget(projectId, resource.cf_id),
      project_id: projectId,
      kind: 'durable-object-storage',
      payload,
    })
    .onConflictDoUpdate({
      target: projectCleanupJobs.target,
      set: { payload, attempts: 0, last_error: null, next_attempt_at: sql`now()` },
    });
}

/**
 * How a class deletion ended: Cloudflare no longer has the storage, or an earlier platform release
 * deployed the class again first and so kept it.
 */
export type DurableObjectDeletionOutcome = 'deleted' | 'canceled';

/**
 * Run the recorded deletion of a class's storage, if it is still unfinished. The command that
 * deleted the class, the hourly retry and a deploy that adds the class back all come here. The
 * project lock keeps a retry from deleting the storage a deploy just created under the same name.
 *
 * The job goes only once the storage is certainly gone, or belongs to the app again. A failure
 * keeps it. The outcome is about `storageId`, the storage the caller means, and is decided under
 * the lock, so nothing that happens to the class afterwards changes it. Without a `storageId`,
 * it is about whatever the job names.
 */
export async function finishDurableObjectDeletion(
  env: Env,
  db: Db,
  projectId: string,
  worker: string,
  storageId?: string | null,
): Promise<DurableObjectDeletionOutcome> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
    const isJob = eq(projectCleanupJobs.target, durableObjectDeletionTarget(projectId, worker));
    const [job] = await tx.select().from(projectCleanupJobs).where(isJob);
    const metadata = job
      ? (JSON.parse(job.payload.metadata) as Record<string, unknown>)
      : undefined;
    // A deploy creates a class only after this has finished, so an earlier platform release
    // deployed this one. It took the storage back, or made new storage after ours was gone.
    const created = (await getProjectResources(tx, projectId)).find(
      (resource) =>
        resource.type === 'durable-object' &&
        resource.cf_id === worker &&
        isCreatedDurableObjectClass(resource),
    );
    if (!metadata || (storageId !== undefined && storageId !== (metadata.namespaceId ?? null))) {
      // Another run finished this deletion. A job left now is about storage made since.
      return created && created.metadata.namespaceId === storageId ? 'canceled' : 'deleted';
    }
    await tx.delete(projectCleanupJobs).where(isJob);
    const { className } = job.payload;
    if (created) {
      if (
        metadata.namespaceId === undefined ||
        metadata.namespaceId === created.metadata.namespaceId
      ) {
        await recordProjectAuditEvent(tx, {
          projectId,
          actor: SYSTEM_ACTOR,
          action: 'durable_object_deletion_canceled',
          details: { className },
        });
        return 'canceled';
      }
      return 'deleted';
    }
    const held = (await readBindings(env, worker))?.find(
      (binding) => binding.type === 'durable_object_namespace' && binding.class_name === className,
    )?.namespace_id;
    if (held !== undefined && metadata.namespaceId !== undefined && held !== metadata.namespaceId) {
      // The script was created again, so the storage it held before went with the old one.
      return 'deleted';
    }
    await deleteManagedDurableObject(env, projectId, {
      cf_id: worker,
      binding_name: className,
      metadata,
    });
    // An empty list is no proof: Cloudflare can hide the bindings of a Worker that is still there,
    // and a deploy would bind its storage once they show again.
    if (
      (await readBindingsUntil(env, worker, (bindings) => bindings === undefined)) !== undefined
    ) {
      throw new Error('Cloudflare is still deleting the Durable Object storage. Try again.');
    }
    return 'deleted';
  });
}
