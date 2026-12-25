import {
  isCloudflareAlreadyExists,
  isDefinitiveCloudflareRefusal,
} from '@void/deploy-cloudflare/api';
import { createDeployIntent, isR2LocationHint } from '@void/deploy-core';
import type { DeployResource } from '@void/deploy-core';
import { ACCESS_IDENTITY_BINDING } from '@void/edge';
import type { AppCallBindingProps } from '@void/edge/app-call';
import { ACCESS_IDENTITY_DISPATCH_STRIPS } from '@void/edge/void-header-strip';
import { eq } from 'drizzle-orm';
import { getProjectResources, createResource } from '../db.ts';
import type { Db } from '../db.ts';
import { projects, resources } from '../schema.ts';
import type { DeployManifest, Resource } from '../types.ts';
import { ensureHyperdriveCachingDisabled } from './cloudflare-api.ts';
import { pipelineStorageBinding } from './pipelines.ts';
import type { PipelineStorageKey } from './pipelines.ts';
import { RESERVED_RESOURCE_DRIVERS, RESOURCE_DRIVERS } from './resource-drivers.ts';
import type {
  EnsuredDeployResources,
  EnsuredResourceKind,
  FinishReservedResource,
  ReservedDeployResources,
  ReservedResourceKind,
  ResourceProvisioning,
} from './resource-drivers.ts';

export type WorkerBinding = Readonly<{
  type:
    | 'd1'
    | 'kv_namespace'
    | 'r2_bucket'
    | 'queue'
    | 'service'
    | 'plain_text'
    | 'hyperdrive'
    | 'flagship'
    | 'artifacts'
    | 'ai_search_namespace'
    | 'vectorize'
    | 'pipelines';
  name: string;
  id?: string;
  namespace_id?: string;
  app_id?: string;
  /** Artifacts or AI Search namespace. Cloudflare creates an Artifacts one with its first repository. */
  namespace?: string;
  bucket_name?: string;
  index_name?: string;
  /** The ID of a Basin Pipelines stream. */
  stream?: string;
  queue_name?: string;
  queue_id?: string;
  service?: string;
  /** Named `WorkerEntrypoint` export of `service`. */
  entrypoint?: string;
  /** Identity Cloudflare fixes on a service binding; the callee reads it as `ctx.props`. */
  props?: Readonly<Record<string, string>> | AppCallBindingProps;
  text?: string;
}>;

export async function provisionBindings(
  db: Db,
  accountId: string,
  apiToken: string,
  projectId: string,
  manifest: DeployManifest,
  aiProxyService: string,
  /**
   * Per-project platform identity injected into every worker. Grouped into
   * an object rather than two more trailing strings — `projectId`,
   * `accountId`, `apiToken` and `projectSlug` are all bare strings, and a
   * transposed pair would provision against the wrong project silently.
   */
  platform: {
    /** Project slug. Framework reads it as `__VOID_PROJECT_SLUG`. */
    projectSlug: string;
    /** Token the Worker presents to the proxy. Framework reads it as `__VOID_PROXY_TOKEN`. */
    proxyToken: string;
    /** Immutable deployment identity for signed inbound email receipts. */
    deploymentId?: string;
    /**
     * Platform mail domain for this environment (`EMAIL_SENDER_DOMAIN` on
     * the api worker — `mail.void.cloud` in production,
     * `mail.voidcloud.dev` in staging). Never hard-coded: the proxy
     * validates outbound senders against its own copy of the same value,
     * so a baked-in production domain would make staging unsendable.
     *
     * Optional so a deployment environment with email unconfigured still
     * deploys. When absent the binding is omitted entirely rather than
     * injected empty — the framework's `sendEmail`/`replyEmail` then fail
     * naming `__VOID_EMAIL_DOMAIN`, which is a far better error than a
     * malformed `slug+noreply@` the proxy rejects for a different reason.
     */
    emailSenderDomain?: string;
    storageLocationHint?: string;
    /** The platform's R2 key, which Cloudflare needs to write a pipeline's files. */
    storageKey?: PipelineStorageKey;
  },
): Promise<ReadonlyArray<WorkerBinding>> {
  const existing = await getProjectResources(db, projectId);
  const plan = createDeployIntent(manifest).resourcePlan;
  const locationHint = plan.resources.some((resource) => resource.type === 'r2')
    ? (manifest.storage?.locationHint ?? platform.storageLocationHint)
    : undefined;
  if (locationHint !== undefined && !isR2LocationHint(locationHint)) {
    throw new Error('Invalid R2 storage location hint.');
  }

  const provisioning: ResourceProvisioning = { accountId, apiToken, projectId, locationHint };
  const tasks: Array<Promise<WorkerBinding>> = [];
  let bucket: Promise<WorkerBinding> | undefined;
  // Checked before anything is created.
  const pipelineStorage = plan.resources.some((resource) => resource.type === 'pipeline')
    ? await pipelineStorageBinding(
        db,
        projectId,
        existing,
        // Names that differ only in case share a bucket.
        plan.resources.flatMap(({ type, bindingName: name }) => {
          const row = existing.find((entry) => entry.type === 'r2' && entry.binding_name === name);
          return type === 'r2'
            ? [{ name, bucket: row?.cf_id ?? projectResourceName(projectId, name) }]
            : [];
        }),
      )
    : undefined;

  // Check every saved one before anything is created, so a refused deploy leaves nothing behind.
  const saved = await inspectReservedResources(provisioning, existing, plan.resources);
  // Several bindings can name one Vectorize index, which is provisioned once.
  const reserved = new Map<string, Promise<Resource>>();
  const bindReserved = async <Kind extends ReservedResourceKind>(
    kind: Kind,
    resource: ReservedDeployResources[Kind],
    withStorage = provisioning,
  ): Promise<WorkerBinding> => {
    const driver = RESERVED_RESOURCE_DRIVERS[kind];
    const key = `${kind}:${driver.rowName(resource)}`;
    const row = reserved.get(key) ?? ensureReservedResource(db, withStorage, saved, kind, resource);
    reserved.set(key, row);
    return driver.binding(await row, resource);
  };

  for (const resource of plan.resources) {
    if (resource.type === 'ai-search' || resource.type === 'vectorize') {
      tasks.push(bindReserved(resource.type, resource));
      continue;
    }
    // The database endpoint provisions Hyperdrive (`void db set-url`); a deploy only binds it.
    if (resource.type === 'hyperdrive') {
      const found = existing.find(
        (r) => r.type === 'hyperdrive' && r.binding_name === resource.bindingName,
      );
      if (!found) {
        const missing = `Hyperdrive not provisioned for binding "${resource.bindingName}". Run \`void db set-url\` first.`;
        tasks.push(Promise.reject(new Error(missing)));
        continue;
      }
      tasks.push(
        ensureHyperdriveCachingDisabled(accountId, apiToken, found.cf_id).then(
          (): WorkerBinding => ({
            type: 'hyperdrive',
            name: resource.bindingName,
            id: found.cf_id,
          }),
        ),
      );
      continue;
    }
    if (resource.type === 'pipeline') {
      // Its files go to the project's bucket, which this deploy may still be creating.
      tasks.push(
        (async () => {
          const storage = await bucket;
          if (!storage?.bucket_name || !platform.storageKey) {
            throw new Error('A pipeline needs the project’s R2 bucket.');
          }
          return bindReserved(resource.type, resource, {
            ...provisioning,
            pipelineStorage: { ...platform.storageKey, bucket: storage.bucket_name },
          });
        })(),
      );
      continue;
    }
    const task = ensureResource(db, provisioning, existing, resource.type, resource);
    if (resource.type === 'r2' && resource.bindingName === pipelineStorage) {
      bucket = task;
    }
    tasks.push(task);
  }

  // Wait for every task, also after one failed. The deploy gives up its lease when this throws, and a
  // task still running could change what a newer deploy has made live.
  await Promise.allSettled(tasks);
  const bindings = await Promise.all(tasks);

  // Always inject proxy bindings — used by AI, revalidation, email, and future
  // platform features. The AI-specific usage limit check stays in the proxy
  // (/ai/* middleware).
  bindings.push(
    { type: 'service', name: '__VOID_PROXY', service: aiProxyService },
    { type: 'plain_text', name: '__PROJECT_ID', text: projectId },
    { type: 'plain_text', name: '__VOID_PROXY_TOKEN', text: platform.proxyToken },
    // Tells the SDK that dispatch verifies the Access token, keeps it from the Worker and sets
    // the identity headers, and (`'2'`) that it strips every client `Void-*` header first. A
    // Worker without it ignores those headers and strips them itself. Older SDKs only check
    // that it is set.
    { type: 'plain_text', name: ACCESS_IDENTITY_BINDING, text: ACCESS_IDENTITY_DISPATCH_STRIPS },
    // Project slug — the SINGLE producer of `__VOID_PROJECT_SLUG`. `void/email`
    // needs it on every worker to default an outbound `from` to
    // `<slug>+noreply@<domain>`, and the sandbox runtime reads the same name.
    // Emitted after the user's vars in the upload array, so it cannot be
    // shadowed — see `reserved-bindings.ts`.
    { type: 'plain_text', name: '__VOID_PROJECT_SLUG', text: platform.projectSlug },
  );
  if (manifest.emailProtocolVersion === 1) {
    if (!platform.deploymentId) {
      throw new Error('email delivery requires a deployment identity');
    }
    bindings.push({
      type: 'plain_text',
      name: '__VOID_EMAIL_DEPLOYMENT_ID',
      text: platform.deploymentId,
    });
  }
  if (platform.emailSenderDomain) {
    bindings.push({
      type: 'plain_text',
      name: '__VOID_EMAIL_DOMAIN',
      text: platform.emailSenderDomain,
    });
  }

  // The app's Browser Run binding is the proxy's metered BrowserRun entrypoint.
  // The platform account's native binding, whose session APIs and concurrency
  // span every tenant, never reaches tenant code.
  if (manifest.bindings.browser) {
    bindings.push({
      type: 'service',
      name: manifest.bindings.browser,
      service: aiProxyService,
      entrypoint: 'BrowserRun',
      props: { projectId },
    });
    if (manifest.bindings.browser !== 'BROWSER') {
      bindings.push({
        type: 'plain_text',
        name: '__VOID_BROWSER_BINDING',
        text: manifest.bindings.browser,
      });
    }
  }

  // A named Workers AI binding is the proxy's WorkersAi entrypoint, which runs each call
  // through the project-tagged platform gateway, like `void/ai`.
  if (manifest.bindings.workersAi) {
    bindings.push({
      type: 'service',
      name: manifest.bindings.workersAi,
      service: aiProxyService,
      entrypoint: 'WorkersAi',
      props: { projectId },
    });
  }

  // Images works the same way: the proxy's Images entrypoint holds the account binding.
  if (manifest.bindings.images) {
    bindings.push({
      type: 'service',
      name: manifest.bindings.images,
      service: aiProxyService,
      entrypoint: 'Images',
      props: { projectId },
    });
  }

  return bindings;
}

type SavedReservedResource = Readonly<{
  row: Resource;
  /** Undefined when an earlier deploy saved the row but never created the object. */
  finish: FinishReservedResource | undefined;
}>;

async function inspectReservedResources(
  provisioning: ResourceProvisioning,
  existing: ReadonlyArray<Resource>,
  planned: ReadonlyArray<DeployResource>,
): Promise<ReadonlyArray<SavedReservedResource>> {
  const inspect = async <Kind extends ReservedResourceKind>(
    kind: Kind,
    resource: ReservedDeployResources[Kind],
  ) => {
    const driver = RESERVED_RESOURCE_DRIVERS[kind];
    const rowName = driver.rowName(resource);
    const row = existing.find((entry) => entry.type === kind && entry.binding_name === rowName);
    return row ? [{ row, finish: await driver.inspect(provisioning, row, resource) }] : [];
  };
  const found = await Promise.all(
    planned.map((resource) =>
      resource.type === 'ai-search' || resource.type === 'vectorize' || resource.type === 'pipeline'
        ? inspect(resource.type, resource)
        : [],
    ),
  );
  return found.flat();
}

/**
 * Saves the row of a resource named after the project before Cloudflare can create it. Teardown and
 * the next deploy can then find it even if the create reply never arrives.
 */
async function ensureReservedResource<Kind extends ReservedResourceKind>(
  db: Db,
  provisioning: ResourceProvisioning,
  saved: ReadonlyArray<SavedReservedResource>,
  kind: Kind,
  resource: ReservedDeployResources[Kind],
): Promise<Resource> {
  const driver = RESERVED_RESOURCE_DRIVERS[kind];
  const { projectId } = provisioning;
  const rowName = driver.rowName(resource);
  const found = saved.find(({ row }) => row.type === kind && row.binding_name === rowName);
  let finish = found?.finish;
  let row =
    found?.row ??
    (await createResource(
      db,
      projectId,
      kind,
      driver.cloudflareName(projectId, resource),
      rowName,
    ));

  // Deploys that never went live left the pipeline with other storage. It has to be finished again.
  if (row.metadata.ready === true && row.metadata.bucket !== provisioning.pipelineStorage?.bucket) {
    [row] = await db
      .update(resources)
      .set({ metadata: {} })
      .where(eq(resources.id, row.id))
      .returning();
  }
  if (row.metadata.ready !== true) {
    // Serialize the first create with project deletion. A lost commit leaves either a ready
    // row or a reservation that the next deploy inspects before trying to create again.
    const refusal = await db.transaction(async (tx) => {
      const [project] = await tx
        .select({ status: projects.status })
        .from(projects)
        .where(eq(projects.id, projectId))
        .for('share');
      if (project?.status !== 'active') {
        throw new Error('Deployment canceled.');
      }
      // This deploy may have lost its lease, and a newer one may have finished the resource.
      const [current] = await tx
        .select({ metadata: resources.metadata })
        .from(resources)
        .where(eq(resources.id, row.id))
        .for('update');
      if (JSON.stringify(current?.metadata) !== JSON.stringify(row.metadata)) {
        throw new Error('Another deployment changed this project’s resources. Deploy again.');
      }
      if (!finish) {
        try {
          finish = await driver.create(provisioning, row.cf_id, resource);
        } catch (error) {
          // Only a definitive refusal of the first attempt proves there is nothing to clean up.
          if (
            !found &&
            error instanceof Error &&
            (isDefinitiveCloudflareRefusal(error) || isDefinitiveCloudflareRefusal(error.cause))
          ) {
            await tx.delete(resources).where(eq(resources.id, row.id));
            return error;
          }
          throw error;
        }
      }
      const details = await driver.createParts?.(provisioning, row.cf_id);
      [row] = await tx
        .update(resources)
        .set({ metadata: { ...row.metadata, ...details, ready: true } })
        .where(eq(resources.id, row.id))
        .returning();
    });
    if (refusal) {
      throw refusal;
    }
  }
  await finish?.();
  return row;
}

/** R2 bucket names only allow lowercase letters, digits and hyphens, so every kind's do. */
function projectResourceName(projectId: string, rowName: string): string {
  return `${projectId}-${rowName}`.toLowerCase().replaceAll('_', '-');
}

async function ensureResource<Kind extends EnsuredResourceKind>(
  db: Db,
  provisioning: ResourceProvisioning,
  existing: ReadonlyArray<Resource>,
  kind: Kind,
  resource: EnsuredDeployResources[Kind],
): Promise<WorkerBinding> {
  const driver = RESOURCE_DRIVERS[kind];
  const { projectId } = provisioning;
  const bindingName = driver.rowName(resource);
  const resourceName = projectResourceName(projectId, bindingName);

  const found = existing.find((r) => r.type === kind && r.binding_name === bindingName);
  if (found) {
    await driver.reconcile?.(provisioning, found.cf_id, resource);
    return driver.binding(found, resource, provisioning);
  }
  let cfId: string;
  // Track whether WE created the CF object. Only a self-created object is safe to
  // roll back below — an already-exists lookup may be adopting a pre-existing
  // resource we don't own.
  let createdByUs = false;

  try {
    ({ id: cfId, created: createdByUs } = await driver.create(
      provisioning,
      resourceName,
      resource,
    ));
  } catch (err) {
    if (driver.lookup && isCloudflareAlreadyExists(err)) {
      cfId = await driver.lookup(provisioning, resourceName);
      await driver.reconcile?.(provisioning, cfId, resource);
    } else {
      throw err;
    }
  }

  let row: Resource;
  try {
    row = await createResource(db, projectId, kind, cfId, bindingName);
  } catch (err) {
    // The CF object exists but its `resources` row did not persist — most often a
    // FK violation because teardown deleted the project concurrently (the project
    // FOR UPDATE in deleteProjectCascade serializes against this INSERT's FK FOR
    // KEY SHARE). Without the row there is no durable handle, and teardown's
    // cascade-capture sweep can't see it, so it would orphan the CF object. Delete
    // what we just created before rethrowing. Best-effort: a failure here only
    // falls back to the same orphan we're trying to avoid. (Pre-existing objects
    // adopted via the already-exists lookup are left alone — not ours to delete.)
    if (createdByUs) {
      await driver.delete(provisioning, cfId).catch(() => {});
    }
    throw err;
  }
  return driver.binding(row, resource, provisioning);
}
