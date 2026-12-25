import { MAX_VECTORIZE_METADATA_INDEXES } from '@void/deploy-core';
import type { VectorizeIndexSettings } from '@void/deploy-core';
import { apiPath } from './client.ts';
import type { CloudflareApi } from './client.ts';
import { isCloudflareAlreadyExists, isCloudflareNotFound } from './errors.ts';

type StoredVectorizeIndex = Readonly<{ config: { dimensions: number; metric: string } }>;
type StoredMetadataIndexes = Readonly<{
  metadataIndexes: ReadonlyArray<{ propertyName: string; indexType: string }>;
}>;

/** An index to create, under its name on Cloudflare and the name the app's config gives it. */
export type RequiredVectorizeIndex = VectorizeIndexSettings &
  Readonly<{ indexName: string; configuredName: string }>;

const describe = (dimensions: number, metric: string) =>
  `${dimensions} dimensions and the ${metric} metric`;

const indexPath = (accountId: string, indexName: string) =>
  apiPath`/accounts/${accountId}/vectorize/v2/indexes/${indexName}`;

/** A Map, because a property can be named like one that every object has. */
type MetadataIndexes = ReadonlyMap<string, string>;

/**
 * An index as Cloudflare has it. A `deleted` one existed under this name. Cloudflare doesn't say how
 * long it answers so before the name reads as `missing`, and it lets the name be used again.
 */
export type InspectedVectorizeIndex =
  | Readonly<{ state: 'missing' | 'deleted' }>
  | Readonly<{ state: 'active'; missingMetadata: MetadataIndexes }>;

/**
 * Reads an index and works out which metadata indexes it lacks. Changes nothing, and throws when the
 * config asks for something Cloudflare can't change, so callers can check every index first.
 */
export async function inspectVectorizeIndex(
  api: CloudflareApi,
  accountId: string,
  { indexName, configuredName, dimensions, metric, metadataIndexes = {} }: RequiredVectorizeIndex,
): Promise<InspectedVectorizeIndex> {
  const path = indexPath(accountId, indexName);
  let config: StoredVectorizeIndex['config'];
  try {
    ({ config } = await api.request<StoredVectorizeIndex>('GET', path));
  } catch (error) {
    if (!isCloudflareNotFound(error)) {
      throw error;
    }
    return { state: error.status === 410 ? 'deleted' : 'missing' };
  }
  if (config.dimensions !== dimensions || config.metric !== metric) {
    throw new Error(
      `The Vectorize index "${configuredName}" was created with ${describe(config.dimensions, config.metric)}, but void.config.ts asks for ${describe(dimensions, metric)}. Cloudflare can't change them. Set a new \`index_name\` to start an empty index, or restore the old settings.`,
    );
  }
  const missingMetadata = new Map<string, string>(Object.entries(metadataIndexes));
  if (missingMetadata.size === 0) {
    return { state: 'active', missingMetadata };
  }
  const list = await api.request<StoredMetadataIndexes>('GET', `${path}/metadata_index/list`);
  for (const { propertyName, indexType } of list.metadataIndexes) {
    const current = indexType.toLowerCase();
    const wanted = missingMetadata.get(propertyName);
    if (wanted !== undefined && wanted !== current) {
      throw new Error(
        `The Vectorize index "${configuredName}" already indexes the metadata property "${propertyName}" as a ${current}, but void.config.ts asks for a ${wanted}. Use another property name, restore the old type, or set a new \`index_name\` to start an empty index.`,
      );
    }
    missingMetadata.delete(propertyName);
  }
  const total = list.metadataIndexes.length + missingMetadata.size;
  if (total > MAX_VECTORIZE_METADATA_INDEXES) {
    throw new Error(
      `The Vectorize index "${configuredName}" would have ${total} metadata indexes, and Cloudflare allows ${MAX_VECTORIZE_METADATA_INDEXES}. Properties removed from void.config.ts still count. Set a new \`index_name\` to start an empty index, or leave out the new properties.`,
    );
  }
  return { state: 'active', missingMetadata };
}

/** Creates an empty index. Returns the metadata indexes it still lacks. */
export async function createVectorizeIndex(
  api: CloudflareApi,
  accountId: string,
  index: RequiredVectorizeIndex,
): Promise<MetadataIndexes> {
  const { indexName, dimensions, metric, metadataIndexes = {} } = index;
  try {
    await api.request('POST', apiPath`/accounts/${accountId}/vectorize/v2/indexes`, {
      json: { name: indexName, config: { dimensions, metric } },
    });
    return new Map(Object.entries(metadataIndexes));
  } catch (error) {
    if (!isCloudflareAlreadyExists(error)) {
      throw error;
    }
    // Another deploy created it meanwhile, maybe with other settings.
    const found = await inspectVectorizeIndex(api, accountId, index);
    if (found.state !== 'active') {
      throw error;
    }
    return found.missingMetadata;
  }
}

/** Queries only filter by a property that was indexed before its vectors were added. */
export async function addVectorizeMetadataIndexes(
  api: CloudflareApi,
  accountId: string,
  indexName: string,
  metadataIndexes: MetadataIndexes,
): Promise<void> {
  for (const [propertyName, indexType] of metadataIndexes) {
    await api.request('POST', `${indexPath(accountId, indexName)}/metadata_index/create`, {
      json: { propertyName, indexType },
    });
  }
}

export async function deleteVectorizeIndex(
  api: CloudflareApi,
  accountId: string,
  indexName: string,
): Promise<void> {
  await api.request('DELETE', indexPath(accountId, indexName));
}
