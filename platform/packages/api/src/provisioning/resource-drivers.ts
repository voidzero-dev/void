import {
  addVectorizeMetadataIndexes,
  createVectorizeIndex,
  inspectVectorizeIndex,
} from '@void/deploy-cloudflare/api';
import type { DeployResource, R2LocationHint } from '@void/deploy-core';
import { platformCloudflareApi } from '../cloudflare-client.ts';
import { getProjectQueueName } from '../naming.ts';
import type { Resource } from '../types.ts';
import {
  aiSearchNamespaceExists,
  createAiSearchNamespace,
  createD1Database,
  createKVNamespace,
  createQueue,
  createR2Bucket,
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
import { createPipelineStream, finishProjectPipeline, pipelineStreamExists } from './pipelines.ts';
import type { PipelineStorage } from './pipelines.ts';
import type { WorkerBinding } from './provision.ts';

/**
 * These drivers adopt the project's row or create the Cloudflare object and then record it.
 * Kinds named after the project use `RESERVED_RESOURCE_DRIVERS`. Hyperdrive, containers, Durable
 * Objects and Workflows have their own provisioners.
 */
export type EnsuredResourceKind = Extract<
  Resource['type'],
  'd1' | 'kv' | 'r2' | 'queue' | 'flagship' | 'artifacts'
>;

export type EnsuredDeployResources = {
  [Kind in EnsuredResourceKind]: Extract<DeployResource, { type: Kind }>;
};

/**
 * Resource kinds whose Cloudflare name follows from the project. A deploy saves the row before it
 * creates the object, so the next deploy or a project deletion finds one whose create reply was lost.
 */
export type ReservedResourceKind = Extract<
  Resource['type'],
  'ai-search' | 'vectorize' | 'pipeline'
>;

export type ReservedDeployResources = {
  [Kind in ReservedResourceKind]: Extract<DeployResource, { type: Kind }>;
};

type CloudflareAccount = Readonly<{ accountId: string; apiToken: string }>;

/** A deploy's account, project and deployment-wide settings. */
export type ResourceProvisioning = CloudflareAccount &
  Readonly<{
    projectId: string;
    /** The deployment's validated R2 location hint. */
    locationHint: R2LocationHint | undefined;
    /** Where the project's pipeline writes its files. Set only for a pipeline. */
    pipelineStorage?: PipelineStorage;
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

/** Makes the changes an object still needs to match the plan. */
export type FinishReservedResource = () => Promise<void>;

const nothingToFinish: FinishReservedResource = () => Promise.resolve();

type ReservedResourceDriver<Kind extends ReservedResourceKind> = Readonly<{
  /** The `binding_name` of the kind's `resources` row. */
  rowName(resource: ReservedDeployResources[Kind]): string;
  /** The row's `cf_id`, and the object's name on Cloudflare. */
  cloudflareName(projectId: string, resource: ReservedDeployResources[Kind]): string;
  /**
   * Compares a saved row's object with the plan, before the deploy creates anything. Throws when it
   * can't follow the plan. Returns undefined for an object whose first create never took effect.
   */
  inspect(
    provisioning: ResourceProvisioning,
    row: Resource,
    resource: ReservedDeployResources[Kind],
  ): Promise<FinishReservedResource | undefined>;
  /** Creates the object and nothing else, so a refusal means that nothing exists. */
  create(
    provisioning: ResourceProvisioning,
    cloudflareName: string,
    resource: ReservedDeployResources[Kind],
  ): Promise<FinishReservedResource>;
  /**
   * Creates the other objects this one needs, while the project can't be deleted. Runs again until it
   * succeeds. The row's metadata keeps what it returns.
   */
  createParts?: (
    provisioning: ResourceProvisioning,
    cloudflareName: string,
  ) => Promise<Readonly<Record<string, string>>>;
  binding(row: Resource, resource: ReservedDeployResources[Kind]): WorkerBinding;
}>;

type ReservedResourceDriverTable = {
  readonly [Kind in ReservedResourceKind]: ReservedResourceDriver<Kind>;
};

/** R2 bucket names only allow lowercase letters, digits and hyphens, so every kind's do. */
export function projectResourceName(projectId: string, rowName: string): string {
  return `${projectId}-${rowName}`.toLowerCase().replaceAll('_', '-');
}

function requiredVectorizeIndex(
  indexName: string,
  {
    indexName: configuredName,
    dimensions,
    metric,
    metadataIndexes,
  }: ReservedDeployResources['vectorize'],
) {
  return {
    indexName,
    configuredName,
    dimensions,
    metric,
    ...(metadataIndexes ? { metadataIndexes } : {}),
  };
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
};

/** How a deploy names, creates and binds each reserved resource kind. */
export const RESERVED_RESOURCE_DRIVERS: ReservedResourceDriverTable = {
  'ai-search': {
    // One namespace per project, whatever the app calls its binding, so renaming the binding keeps
    // the project's indexes. An account has only 100 namespaces.
    rowName: () => 'ai-search',
    // `proj-a1b2c3d4e5f6`: Cloudflare allows 28 lowercase letters, digits and hyphens.
    cloudflareName: (projectId) => projectId.replace('_', '-'),
    inspect: async ({ accountId, apiToken }, row) =>
      row.metadata.ready === true || (await aiSearchNamespaceExists(accountId, apiToken, row.cf_id))
        ? nothingToFinish
        : undefined,
    async create({ accountId, apiToken, projectId }, name) {
      await createAiSearchNamespace(accountId, apiToken, name, projectId);
      return nothingToFinish;
    },
    binding: (row, { bindingName }) => ({
      type: 'ai_search_namespace',
      name: bindingName,
      namespace: row.cf_id,
    }),
  },
  pipeline: {
    // One per project, whatever the app calls its binding. An account has only 20.
    rowName: () => 'pipeline',
    cloudflareName: (projectId) => projectId,
    inspect: async (account, row) =>
      row.metadata.ready === true || (await pipelineStreamExists(account, row.cf_id))
        ? nothingToFinish
        : undefined,
    async create(account, project) {
      await createPipelineStream(account, project);
      return nothingToFinish;
    },
    createParts(provisioning, project) {
      if (!provisioning.pipelineStorage) {
        throw new Error('A pipeline needs the project’s R2 bucket.');
      }
      return finishProjectPipeline(provisioning, project, provisioning.pipelineStorage);
    },
    binding: (row, { bindingName }) => ({
      type: 'pipelines',
      name: bindingName,
      stream: String(row.metadata.stream),
    }),
  },
  vectorize: {
    // Keyed by the app's index name, so renaming the binding keeps the vectors.
    rowName: (resource) => resource.indexName,
    cloudflareName: (projectId, resource) => projectResourceName(projectId, resource.indexName),
    // Refuses new dimensions or another metric. Never brings back a deleted index: the project may
    // have been deleted since, or an administrator removed it.
    async inspect({ accountId, apiToken }, row, resource) {
      const api = platformCloudflareApi(apiToken);
      const index = requiredVectorizeIndex(row.cf_id, resource);
      const found = await inspectVectorizeIndex(api, accountId, index);
      if (found.state === 'missing' && row.metadata.ready !== true) {
        return undefined;
      }
      if (found.state !== 'active') {
        throw new Error(
          `The Vectorize index "${resource.indexName}" was deleted from the platform’s Cloudflare account. Set a new \`index_name\` in void.config.ts to start an empty index.`,
        );
      }
      return () => addVectorizeMetadataIndexes(api, accountId, row.cf_id, found.missingMetadata);
    },
    async create({ accountId, apiToken }, name, resource) {
      const api = platformCloudflareApi(apiToken);
      const index = requiredVectorizeIndex(name, resource);
      const missing = await createVectorizeIndex(api, accountId, index);
      return () => addVectorizeMetadataIndexes(api, accountId, name, missing);
    },
    binding: (row, { bindingName }) => ({
      type: 'vectorize',
      name: bindingName,
      index_name: row.cf_id,
    }),
  },
};
