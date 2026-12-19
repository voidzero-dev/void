import { apiPath, ensureVectorizeIndex } from '@void/deploy-cloudflare/api';
import type { DeployResource, R2LocationHint } from '@void/deploy-core';
import { platformCloudflareApi } from '../cloudflare-client.ts';
import { getProjectQueueName } from '../naming.ts';
import type { Resource } from '../types.ts';
import {
  createAiSearchNamespace,
  createD1Database,
  createKVNamespace,
  createQueue,
  createR2Bucket,
  deleteAiSearchNamespace,
  deleteD1Database,
  deleteFlagshipApp,
  deleteKVNamespace,
  deleteQueue,
  deleteR2Bucket,
  ensureFlagshipApp,
  getD1DatabaseByName,
  getKVNamespaceByTitle,
  getQueueByName,
  setD1ReadReplication,
} from './cloudflare-api.ts';
import { deleteProjectPipeline, ensureProjectPipeline } from './pipelines.ts';
import type { WorkerBinding } from './provision.ts';

/**
 * Resource kinds a deploy ensures from the manifest: it adopts the project's row, or creates the
 * Cloudflare object and records it. Hyperdrive, containers, Durable Objects and Workflows have
 * their own provisioners.
 */
export type EnsuredResourceKind = Extract<
  Resource['type'],
  'd1' | 'kv' | 'r2' | 'queue' | 'flagship' | 'artifacts' | 'ai-search' | 'vectorize' | 'pipeline'
>;

export type EnsuredDeployResources = {
  [Kind in EnsuredResourceKind]: Extract<DeployResource, { type: Kind }>;
};

type CloudflareAccount = Readonly<{ accountId: string; apiToken: string }>;

/** A deploy's account, project and deployment-wide settings. */
export type ResourceProvisioning = CloudflareAccount &
  Readonly<{
    projectId: string;
    /** The deployment's validated R2 location hint. */
    locationHint: R2LocationHint | undefined;
    /** Where the project's pipeline writes its files. Set only for a pipeline. */
    pipelineStorage?: Parameters<typeof ensureProjectPipeline>[2];
  }>;

type ResourceDriver<Kind extends EnsuredResourceKind> = Readonly<{
  /** The `binding_name` of the kind's `resources` row; the Cloudflare name derives from it. */
  rowName(resource: EnsuredDeployResources[Kind]): string;
  /** Creates the Cloudflare object; `created` is false when it adopted one it doesn't own. */
  create(
    provisioning: ResourceProvisioning,
    resourceName: string,
    resource: EnsuredDeployResources[Kind],
  ): Promise<{ id: string; created: boolean }>;
  /**
   * Finds the object a create reported as already existing. Null when create already adopts
   * existing objects, so an already-exists error is a real failure.
   */
  lookup: ((provisioning: ResourceProvisioning, resourceName: string) => Promise<string>) | null;
  /** Brings an adopted object (an existing row or an already-exists lookup) in line with the plan. */
  reconcile?: (
    provisioning: ResourceProvisioning,
    cfId: string,
    resource: EnsuredDeployResources[Kind],
  ) => Promise<void>;
  /** Deletes the object: rollback when the row fails to persist, and teardown cleanup. */
  delete(account: CloudflareAccount, cfId: string): Promise<void>;
  binding(
    row: Resource,
    resource: EnsuredDeployResources[Kind],
    provisioning: ResourceProvisioning,
  ): WorkerBinding;
}>;

type ResourceDriverTable = { readonly [Kind in EnsuredResourceKind]: ResourceDriver<Kind> };

const AI_SEARCH_RESOURCE = 'ai-search';

/** `proj-a1b2c3d4e5f6`: Cloudflare allows 28 lowercase letters, digits and hyphens. */
function aiSearchNamespaceName(projectId: string): string {
  return projectId.replace('_', '-');
}

function ensureProjectVectorizeIndex(
  { accountId, apiToken }: CloudflareAccount,
  indexName: string,
  {
    indexName: configuredName,
    dimensions,
    metric,
    metadataIndexes,
  }: EnsuredDeployResources['vectorize'],
) {
  return ensureVectorizeIndex(platformCloudflareApi(apiToken), accountId, {
    indexName,
    configuredName,
    dimensions,
    metric,
    ...(metadataIndexes ? { metadataIndexes } : {}),
  });
}

const byBindingName = (resource: { bindingName: string }) => resource.bindingName;

/** How a deploy ensures, binds and deletes each ensured resource kind. */
export const RESOURCE_DRIVERS: ResourceDriverTable = {
  d1: {
    rowName: byBindingName,
    async create({ accountId, apiToken }, resourceName, { readReplication }) {
      const result = await createD1Database(accountId, apiToken, resourceName, { readReplication });
      return { id: result.uuid, created: true };
    },
    async lookup({ accountId, apiToken }, resourceName) {
      return (await getD1DatabaseByName(accountId, apiToken, resourceName)).uuid;
    },
    async reconcile({ accountId, apiToken }, cfId, { readReplication }) {
      if (readReplication !== undefined) {
        await setD1ReadReplication(accountId, apiToken, cfId, readReplication);
      }
    },
    delete: ({ accountId, apiToken }, cfId) => deleteD1Database(accountId, apiToken, cfId),
    binding: (row, { bindingName }) => ({ type: 'd1', name: bindingName, id: row.cf_id }),
  },
  kv: {
    rowName: byBindingName,
    async create({ accountId, apiToken }, resourceName) {
      const result = await createKVNamespace(accountId, apiToken, resourceName);
      return { id: result.id, created: true };
    },
    async lookup({ accountId, apiToken }, resourceName) {
      return (await getKVNamespaceByTitle(accountId, apiToken, resourceName)).id;
    },
    delete: ({ accountId, apiToken }, cfId) => deleteKVNamespace(accountId, apiToken, cfId),
    binding: (row, { bindingName }) => ({
      type: 'kv_namespace',
      name: bindingName,
      namespace_id: row.cf_id,
    }),
  },
  r2: {
    rowName: byBindingName,
    async create({ accountId, apiToken, locationHint }, resourceName) {
      const result = await createR2Bucket(accountId, apiToken, resourceName, locationHint);
      return { id: result.name, created: true };
    },
    // The bucket name is its cf_id, so there is nothing to look up.
    lookup: (_provisioning, resourceName) => Promise.resolve(resourceName),
    delete: ({ accountId, apiToken }, cfId) => deleteR2Bucket(accountId, apiToken, cfId),
    binding: (row, { bindingName }) => ({
      type: 'r2_bucket',
      name: bindingName,
      bucket_name: row.cf_id,
    }),
  },
  queue: {
    // Queues are keyed by queue name; the binding name is only how the Worker reaches it.
    rowName: (resource) => resource.resourceName,
    async create({ accountId, apiToken }, resourceName) {
      const result = await createQueue(accountId, apiToken, resourceName);
      return { id: result.queue_id, created: true };
    },
    async lookup({ accountId, apiToken }, resourceName) {
      return (await getQueueByName(accountId, apiToken, resourceName)).queue_id;
    },
    delete: ({ accountId, apiToken }, cfId) => deleteQueue(accountId, apiToken, cfId),
    binding: (row, { bindingName, resourceName }, { projectId }) => ({
      type: 'queue',
      name: bindingName,
      queue_name: getProjectQueueName(projectId, resourceName),
      queue_id: row.cf_id,
    }),
  },
  flagship: {
    rowName: byBindingName,
    create: ({ accountId, apiToken }, resourceName) =>
      ensureFlagshipApp(accountId, apiToken, resourceName),
    lookup: null,
    delete: ({ accountId, apiToken }, cfId) => deleteFlagshipApp(accountId, apiToken, cfId),
    binding: (row, { bindingName }) => ({ type: 'flagship', name: bindingName, app_id: row.cf_id }),
  },
  artifacts: {
    rowName: byBindingName,
    // Cloudflare creates the namespace with its first repository, and each project's name is
    // its own, so recording the row is the whole provisioning step. Nothing to roll back.
    // validateManifestShape limits binding names to ones whose namespace Cloudflare accepts.
    create: (_provisioning, resourceName) => Promise.resolve({ id: resourceName, created: false }),
    lookup: null,
    // Deleting a namespace revokes its tokens and deletes its repositories in bounded steps.
    delete() {
      throw new Error('Artifacts namespaces are deleted by artifacts-namespace cleanup jobs.');
    },
    binding: (row, { bindingName }) => ({
      type: 'artifacts',
      name: bindingName,
      namespace: row.cf_id,
    }),
  },
  'ai-search': {
    // One namespace per project, whatever the app calls its binding, so renaming the binding keeps
    // the project's indexes. An account has only 100 namespaces.
    rowName: () => AI_SEARCH_RESOURCE,
    async create({ accountId, apiToken, projectId }) {
      const namespace = aiSearchNamespaceName(projectId);
      await createAiSearchNamespace(accountId, apiToken, namespace, projectId);
      return { id: namespace, created: true };
    },
    lookup: ({ projectId }) => Promise.resolve(aiSearchNamespaceName(projectId)),
    // Rolls back a namespace this deploy just created, so it is still empty. Teardown empties a
    // used one with ai-search-namespace cleanup jobs.
    delete: ({ accountId, apiToken }, cfId) => deleteAiSearchNamespace(accountId, apiToken, cfId),
    binding: (row, { bindingName }) => ({
      type: 'ai_search_namespace',
      name: bindingName,
      namespace: row.cf_id,
    }),
  },
  pipeline: {
    // One per project, whatever the app calls its binding. An account has only 20.
    rowName: () => 'pipeline',
    create({ pipelineStorage, projectId, ...account }) {
      if (!pipelineStorage) {
        throw new Error('A pipeline needs the project’s R2 bucket.');
      }
      return ensureProjectPipeline(account, projectId, pipelineStorage);
    },
    // Finds its parts by the project's name, so there is nothing to look up.
    lookup: null,
    delete: deleteProjectPipeline,
    binding: (row, { bindingName }) => ({
      type: 'pipelines',
      name: bindingName,
      stream: row.cf_id,
    }),
  },
  vectorize: {
    // Keyed by the app's index name, so renaming the binding keeps the vectors.
    rowName: (resource) => resource.indexName,
    async create(provisioning, resourceName, resource) {
      const { created } = await ensureProjectVectorizeIndex(provisioning, resourceName, resource);
      return { id: resourceName, created };
    },
    lookup: null,
    // Adds metadata indexes, and refuses new dimensions or another metric.
    async reconcile(provisioning, cfId, resource) {
      await ensureProjectVectorizeIndex(provisioning, cfId, resource);
    },
    async delete({ accountId, apiToken }, cfId) {
      await platformCloudflareApi(apiToken).request(
        'DELETE',
        apiPath`/accounts/${accountId}/vectorize/v2/indexes/${cfId}`,
      );
    },
    binding: (row, { bindingName }) => ({
      type: 'vectorize',
      name: bindingName,
      index_name: row.cf_id,
    }),
  },
};
