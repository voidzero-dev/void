/**
 * The per-project content-addressed Worker module store (design doc 0097).
 *
 * `worker-modules/{projectId}/{sha256}` holds bytes whose SHA-256 is the key.
 * CLIs upload missing modules there directly; a run promotes modules that
 * arrived any other way. Deployments reference store objects through a plain
 * `modules.json` beside their bundle, admitted operations through their input
 * payload. A collector holding the project lock deletes the rest.
 *
 * Admission checks the store before its transaction, so no R2 call holds the
 * project lock or a database transaction open. Before it starts, admission
 * counts a check and the collector counts a collection on the project row,
 * outside the lock. For a collection and an admission's check:
 *
 * - A collection holding the lock when admission counts makes the count wait,
 *   so its deletions land before admission's check reads the store.
 * - A collection counted before admission's check, but locking after it,
 *   finds the check count moved and deletes nothing.
 * - A collection counted after admission's check either waits for the lock
 *   until admission has committed the references that protect its modules,
 *   or moves the collection count, which admission finds under the lock. It
 *   then checks the store again outside the transaction and retries.
 *
 * A collection's count commits before it deletes anything, so one whose
 * transaction fails after deleting still moves it.
 */
import { and, eq, inArray, notInArray, or, sql } from 'drizzle-orm';
import { PENDING_UPLOAD_PROTECTION_SECONDS, paginatedR2Delete } from './assets.ts';
import { R2_CONCURRENCY, uploadPool } from './concurrency.ts';
import type { Db } from './db.ts';
import { TERMINAL_DEPLOYMENT_STATUSES } from './db/deployments.ts';
import { deploymentOperations, deployments, projects } from './schema.ts';
import { getR2Object, streamSha256 } from './worker-upload.ts';

const STORE_ROOT = 'worker-modules/';
const SHA256_HEX = /^[0-9a-f]{64}$/;
const R2_DELETE_BATCH = 1000;

/** Store objects this recent are never collected: they may await admission. */
export const WORKER_MODULE_PROTECTION_MS = PENDING_UPLOAD_PROTECTION_SECONDS * 1000;

export function workerModulePrefix(projectId: string): string {
  return `${STORE_ROOT}${projectId}/`;
}

export function workerModuleKey(projectId: string, sha256: string): string {
  return `${workerModulePrefix(projectId)}${sha256}`;
}

/** Whether a key is in some project's module store. */
export function isWorkerModuleStoreKey(key: string): boolean {
  return key.startsWith(STORE_ROOT);
}

/** The store hash a key names, or null for a key outside this project's store. */
export function workerModuleKeyHash(projectId: string, key: string): string | null {
  const prefix = workerModulePrefix(projectId);
  if (!key.startsWith(prefix)) {
    return null;
  }
  const hash = key.slice(prefix.length);
  return SHA256_HEX.test(hash) ? hash : null;
}

/**
 * The module index of a deployment. It sits under the deployment's bundle
 * prefix, so every path that deletes that prefix also drops its references.
 */
export function workerModuleIndexKey(projectId: string, deploymentId: string): string {
  return `worker-bundles/${projectId}/${deploymentId}/modules.json`;
}

type WorkerModuleIndex = { version: 1; modules: Array<string>; originalSources?: string };

/**
 * Record the store hashes a deployment references. Write it before anything
 * relies on those objects outliving the deployment's admitted operation.
 */
export async function writeWorkerModuleIndex(
  r2: Pick<R2Bucket, 'put'>,
  projectId: string,
  deploymentId: string,
  hashes: Iterable<string>,
  originalSources?: string,
): Promise<void> {
  const referenced = new Set(hashes);
  if (originalSources) {
    referenced.add(originalSources);
  }
  const index: WorkerModuleIndex = { version: 1, modules: [...referenced].sort(), originalSources };
  await r2.put(workerModuleIndexKey(projectId, deploymentId), JSON.stringify(index), {
    httpMetadata: { contentType: 'application/json' },
  });
}

/** Older deployments can have no index; null means an existing index is unreadable. */
async function readWorkerModuleIndex(
  r2: Pick<R2Bucket, 'get'>,
  projectId: string,
  deploymentId: string,
): Promise<WorkerModuleIndex | null> {
  const object = await r2.get(workerModuleIndexKey(projectId, deploymentId));
  if (!object) {
    return { version: 1, modules: [] };
  }
  try {
    const index = JSON.parse(await object.text()) as Partial<WorkerModuleIndex>;
    if (
      index.version !== 1 ||
      !Array.isArray(index.modules) ||
      !index.modules.every((hash) => typeof hash === 'string' && SHA256_HEX.test(hash)) ||
      (index.originalSources !== undefined && !index.modules.includes(index.originalSources))
    ) {
      return null;
    }
    return { version: 1, modules: index.modules, originalSources: index.originalSources };
  } catch {
    return null;
  }
}

export async function retainedOriginalSourcesHash(
  r2: Pick<R2Bucket, 'get'>,
  projectId: string,
  deploymentId: string,
  modules: ReadonlyArray<{ sha256?: string }>,
): Promise<string | undefined> {
  const index = await readWorkerModuleIndex(r2, projectId, deploymentId);
  if (!index) {
    throw new Error('The deployment module index is unreadable.');
  }
  if (index.originalSources !== undefined) {
    return index.originalSources;
  }
  // Older indexes included the original sources as the only hash outside the Worker bundle.
  const workerHashes = new Set(modules.map((module) => module.sha256));
  const remaining = index.modules.filter((hash) => !workerHashes.has(hash));
  if (remaining.length > 1) {
    throw new Error('The deployment module index has multiple unidentified objects.');
  }
  return remaining[0];
}

/**
 * One store object as a listing reports it. Store objects are written in one
 * part, so `etag` is the hex MD5 of their bytes.
 */
export type StoredWorkerModule = Readonly<{
  key: string;
  size: number;
  etag: string;
  uploaded: Date;
}>;

/**
 * Every object in a project's store, by hash, from paginated listings. The
 * listing grows with the store, so it logs its pages and time under `purpose`.
 * Only the collector needs it; everything else asks for the hashes it names.
 */
async function listStoredWorkerModules(
  r2: Pick<R2Bucket, 'list'>,
  projectId: string,
  purpose: string,
): Promise<Map<string, StoredWorkerModule>> {
  const prefix = workerModulePrefix(projectId);
  const stored = new Map<string, StoredWorkerModule>();
  const startedAt = Date.now();
  let pages = 0;
  let cursor: string | undefined;
  do {
    pages++;
    const page = await r2.list({ prefix, ...(cursor ? { cursor } : {}) });
    for (const object of page.objects) {
      const hash = workerModuleKeyHash(projectId, object.key);
      if (hash) {
        stored.set(hash, {
          key: object.key,
          size: object.size,
          etag: object.etag,
          uploaded: object.uploaded,
        });
      }
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  console.info('[worker-modules] store listed', {
    projectId,
    purpose,
    pages,
    keys: stored.size,
    durationMs: Date.now() - startedAt,
  });
  return stored;
}

/**
 * The objects of a project's store that `hashes` name. The sorted hashes are
 * split into a few runs listed at once. Each listing of a run starts just
 * before the first hash it has not settled and settles every hash up to its
 * last key, so it costs at most one call per hash and never more than a
 * listing of the whole store, plus one call per run.
 */
export async function findStoredWorkerModules(
  r2: Pick<R2Bucket, 'list'>,
  projectId: string,
  hashes: Iterable<string>,
  purpose: string,
): Promise<Map<string, StoredWorkerModule>> {
  const prefix = workerModulePrefix(projectId);
  const wanted = [...new Set(hashes)].sort();
  const wantedSet = new Set(wanted);
  const runCount = Math.min(R2_CONCURRENCY, wanted.length);
  const runs = Array.from({ length: runCount }, (_, run) =>
    wanted.slice(
      Math.floor((run * wanted.length) / runCount),
      Math.floor(((run + 1) * wanted.length) / runCount),
    ),
  );
  const stored = new Map<string, StoredWorkerModule>();
  const startedAt = Date.now();
  let calls = 0;
  await uploadPool(runs, R2_CONCURRENCY, async (run) => {
    let next = 0;
    let cursor: string | undefined;
    while (next < run.length) {
      calls++;
      // Keys are hashes, so dropping the last character of one sorts just before it.
      const page = await r2.list(
        cursor ? { prefix, cursor } : { prefix, startAfter: `${prefix}${run[next].slice(0, -1)}` },
      );
      for (const object of page.objects) {
        const hash = workerModuleKeyHash(projectId, object.key);
        if (hash && wantedSet.has(hash)) {
          stored.set(hash, {
            key: object.key,
            size: object.size,
            etag: object.etag,
            uploaded: object.uploaded,
          });
        }
      }
      if (!page.truncated) {
        return;
      }
      const last = page.objects.at(-1)?.key;
      // R2 may cut a page short; one with no keys settles nothing, so follow its cursor.
      cursor = last === undefined ? page.cursor : undefined;
      while (last !== undefined && next < run.length && `${prefix}${run[next]}` <= last) {
        next++;
      }
    }
  });
  console.info('[worker-modules] store searched', {
    projectId,
    purpose,
    hashes: wanted.length,
    found: stored.size,
    calls,
    durationMs: Date.now() - startedAt,
  });
  return stored;
}

/** The hashes of `objects` the store lacks, or holds at another size. */
export async function missingWorkerModules(
  r2: Pick<R2Bucket, 'list'>,
  projectId: string,
  objects: ReadonlyArray<{ sha256: string; size: number }>,
  purpose: string,
): Promise<Array<string>> {
  const stored = await findStoredWorkerModules(
    r2,
    projectId,
    objects.map((object) => object.sha256),
    purpose,
  );
  return [
    ...new Set(
      objects.flatMap((object) =>
        stored.get(object.sha256)?.size === object.size ? [] : [object.sha256],
      ),
    ),
  ];
}

/**
 * Count a store check admission is about to make, and return the project's
 * collection count to compare under the lock, or null for a project that is
 * gone. The update waits for a collection holding the project lock.
 */
export async function beginWorkerModuleCheck(db: Db, projectId: string): Promise<number | null> {
  const [row] = await db
    .update(projects)
    .set({ worker_module_checks: sql`${projects.worker_module_checks} + 1` })
    .where(eq(projects.id, projectId))
    .returning({ collections: projects.worker_module_collections });
  return row?.collections ?? null;
}

/**
 * Read a store object whose listing disagrees with what a deployer described.
 * Returns the ETag to replace when its bytes do not hash to its key, 'intact'
 * when they do, and 'missing' when it is gone. A request alone never earns
 * an overwrite of good bytes that retained releases share.
 *
 * An object larger than `maxSize` is wrong without a read: no release can
 * hold a module that big. A read that `signal` stops first, or that would
 * start after it aborted, is 'unknown', and the caller must not replace it.
 */
export async function checkStoredWorkerModule(
  r2: Pick<R2Bucket, 'get'>,
  sha256: string,
  listed: Pick<StoredWorkerModule, 'key' | 'size' | 'etag'>,
  maxSize: number,
  signal: AbortSignal,
): Promise<'missing' | 'intact' | 'unknown' | Readonly<{ replace: string }>> {
  if (listed.size > maxSize) {
    return { replace: listed.etag };
  }
  let object: R2ObjectBody | null;
  try {
    object = await getR2Object(r2, listed.key, signal);
  } catch (error) {
    if (signal.aborted) {
      return 'unknown';
    }
    throw error;
  }
  if (!object) {
    return 'missing';
  }
  const body = object.body as ReadableStream<Uint8Array>;
  if (object.size > maxSize) {
    body.cancel().catch(() => {});
    return { replace: object.etag };
  }
  let digest: string;
  try {
    digest = await streamSha256(body, signal);
  } catch (error) {
    if (signal.aborted) {
      return 'unknown';
    }
    throw error;
  }
  return digest === sha256 ? 'intact' : { replace: object.etag };
}

/**
 * Delete store objects nothing references. Holds the project row lock, which
 * admission holds while it records its references, so an admitted operation's
 * modules stay until its input is released. Gives way to an admission that
 * began a store check since this began (see the top of this file). Returns the
 * number deleted; a reference that cannot be read stops the collection.
 */
export async function collectWorkerModules(
  db: Db,
  r2: Pick<R2Bucket, 'get' | 'list' | 'delete'>,
  projectId: string,
  now = Date.now(),
): Promise<number> {
  const [counted] = await db
    .update(projects)
    .set({ worker_module_collections: sql`${projects.worker_module_collections} + 1` })
    .where(eq(projects.id, projectId))
    .returning({ checks: projects.worker_module_checks });
  if (!counted) {
    return 0;
  }
  return await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
    const [project] = await tx
      .select({
        status: projects.status,
        active: projects.active_deployment_id,
        checks: projects.worker_module_checks,
      })
      .from(projects)
      .where(eq(projects.id, projectId));
    // A new check can be an admission whose modules nothing references yet.
    if (!project || project.status === 'deleting' || project.checks !== counted.checks) {
      return 0;
    }
    const referencing = await tx
      .select({ id: deployments.id })
      .from(deployments)
      .where(
        and(
          eq(deployments.project_id, projectId),
          or(
            eq(deployments.retained, true),
            eq(deployments.bundle_stored, true),
            notInArray(deployments.status, TERMINAL_DEPLOYMENT_STATUSES),
            project.active ? eq(deployments.id, project.active) : undefined,
          ),
        ),
      );
    // Read the indexes a few at a time: the project lock is held until this returns.
    const referenced = new Set<string>();
    let unreadable = false;
    await uploadPool(referencing, R2_CONCURRENCY, async ({ id }) => {
      const index = await readWorkerModuleIndex(r2, projectId, id);
      if (index === null) {
        unreadable = true;
        return;
      }
      for (const hash of index.modules) {
        referenced.add(hash);
      }
    });
    if (unreadable) {
      return 0;
    }
    // Queued and running operations, and inputs a security scan still holds.
    const operations = await tx
      .select({ payload: deploymentOperations.payload })
      .from(deploymentOperations)
      .where(
        and(
          eq(deploymentOperations.project_id, projectId),
          eq(deploymentOperations.inputs_deleted, false),
        ),
      );
    for (const { payload } of operations) {
      for (const module of [
        ...(payload.modules ?? []),
        ...(payload.originalSources ? [payload.originalSources] : []),
      ]) {
        const hash = workerModuleKeyHash(projectId, module.key);
        if (hash) {
          referenced.add(hash);
        }
      }
    }
    const unreferenced: Array<string> = [];
    for (const [hash, object] of await listStoredWorkerModules(r2, projectId, 'collect')) {
      if (!referenced.has(hash) && object.uploaded.getTime() < now - WORKER_MODULE_PROTECTION_MS) {
        unreferenced.push(object.key);
      }
    }
    for (let index = 0; index < unreferenced.length; index += R2_DELETE_BATCH) {
      await r2.delete(unreferenced.slice(index, index + R2_DELETE_BATCH));
    }
    return unreferenced.length;
  });
}

/**
 * Remove the stores of projects that no longer exist: a presigned PUT can land
 * after teardown deleted its project's store. Walks one page of project
 * prefixes per call.
 */
export async function sweepOrphanWorkerModuleStores(
  r2: R2Bucket,
  kv: Pick<KVNamespace, 'get' | 'put' | 'delete'>,
  db: Db,
): Promise<number> {
  const sweepKey = 'worker-module-store-sweep:v1';
  const cursor = await kv.get(sweepKey);
  const page = await r2.list({
    prefix: STORE_ROOT,
    delimiter: '/',
    limit: 100,
    ...(cursor ? { cursor } : {}),
  });
  const projectIds = page.delimitedPrefixes.map((prefix) => prefix.slice(STORE_ROOT.length, -1));
  let removed = 0;
  if (projectIds.length > 0) {
    const existing = new Set(
      (
        await db.select({ id: projects.id }).from(projects).where(inArray(projects.id, projectIds))
      ).map((project) => project.id),
    );
    for (const projectId of projectIds) {
      if (existing.has(projectId)) {
        continue;
      }
      removed += await paginatedR2Delete(r2, workerModulePrefix(projectId));
    }
  }
  if (page.truncated) {
    await kv.put(sweepKey, page.cursor);
  } else if (cursor) {
    await kv.delete(sweepKey);
  }
  return removed;
}
