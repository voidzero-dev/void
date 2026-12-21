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

/** Creates an empty index. One that another deploy created meanwhile will do as well. */
export async function createVectorizeIndex(
  api: CloudflareApi,
  accountId: string,
  { indexName, dimensions, metric }: RequiredVectorizeIndex,
): Promise<void> {
  try {
    await api.request('POST', apiPath`/accounts/${accountId}/vectorize/v2/indexes`, {
      json: { name: indexName, config: { dimensions, metric } },
    });
  } catch (error) {
    if (!isCloudflareAlreadyExists(error)) {
      throw error;
    }
  }
}

/**
 * Adds the metadata indexes an existing index lacks. Queries only filter by a property indexed
 * before its vectors were added. An index whose fixed settings differ is an error.
 */
export async function updateVectorizeIndex(
  api: CloudflareApi,
  accountId: string,
  { indexName, configuredName, dimensions, metric, metadataIndexes = {} }: RequiredVectorizeIndex,
): Promise<void> {
  const path = indexPath(accountId, indexName);
  const { config } = await api.request<StoredVectorizeIndex>('GET', path);
  if (config.dimensions !== dimensions || config.metric !== metric) {
    throw new Error(
      `The Vectorize index "${configuredName}" was created with ${describe(config.dimensions, config.metric)}, but void.config.ts asks for ${describe(dimensions, metric)}. Cloudflare can't change them. Set a new \`index_name\` to start an empty index, or restore the old settings.`,
    );
  }
  const wanted = Object.entries(metadataIndexes);
  if (wanted.length === 0) {
    return;
  }
  const list = await api.request<StoredMetadataIndexes>('GET', `${path}/metadata_index/list`);
  const existing = new Map(
    list.metadataIndexes.map(({ propertyName, indexType }) => [
      propertyName,
      indexType.toLowerCase(),
    ]),
  );
  for (const [propertyName, indexType] of wanted) {
    const current = existing.get(propertyName);
    if (current === undefined) {
      try {
        await api.request('POST', `${path}/metadata_index/create`, {
          json: { propertyName, indexType },
        });
      } catch (error) {
        // Another deploy added it after the list was read.
        if (!isCloudflareAlreadyExists(error)) {
          throw error;
        }
      }
    } else if (current !== indexType) {
      throw new Error(
        `The Vectorize index "${configuredName}" already indexes the metadata property "${propertyName}" as a ${current}, but void.config.ts asks for a ${indexType}. Delete that metadata index first, or restore the old type.`,
      );
    }
  }
}

export async function vectorizeIndexExists(
  api: CloudflareApi,
  accountId: string,
  indexName: string,
): Promise<boolean> {
  try {
    await api.request('GET', indexPath(accountId, indexName));
    return true;
  } catch (error) {
    if (isCloudflareNotFound(error)) {
      return false;
    }
    throw error;
  }
}

/** Creates a Vectorize index and its metadata indexes where they don't exist yet. */
export async function ensureVectorizeIndex(
  api: CloudflareApi,
  accountId: string,
  index: RequiredVectorizeIndex,
): Promise<void> {
  try {
    await updateVectorizeIndex(api, accountId, index);
  } catch (error) {
    if (!isCloudflareNotFound(error)) {
      throw error;
    }
    await createVectorizeIndex(api, accountId, index);
    await updateVectorizeIndex(api, accountId, index);
  }
}

export async function deleteVectorizeIndex(
  api: CloudflareApi,
  accountId: string,
  indexName: string,
): Promise<void> {
  await api.request('DELETE', indexPath(accountId, indexName));
}
