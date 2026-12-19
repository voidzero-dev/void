import type { VectorizeIndexSettings } from '@void/deploy-core';
import { apiPath } from './client.ts';
import type { CloudflareApi } from './client.ts';
import { CloudflareApiError } from './errors.ts';

type StoredVectorizeIndex = Readonly<{ config: { dimensions: number; metric: string } }>;
type StoredMetadataIndexes = Readonly<{
  metadataIndexes: ReadonlyArray<{ propertyName: string; indexType: string }>;
}>;

/** An index to create, under its name on Cloudflare and the name the app's config gives it. */
export type RequiredVectorizeIndex = VectorizeIndexSettings &
  Readonly<{ indexName: string; configuredName: string }>;

const describe = (dimensions: number, metric: string) =>
  `${dimensions} dimensions and the ${metric} metric`;

/**
 * Creates a Vectorize index and its metadata indexes where they don't exist yet. A Worker can't
 * bind a missing index, and queries only filter by a property indexed before its vectors were
 * added. Never deletes an index that already existed: one whose fixed settings differ is an error.
 */
export async function ensureVectorizeIndex(
  api: CloudflareApi,
  accountId: string,
  index: RequiredVectorizeIndex,
): Promise<Readonly<{ created: boolean }>> {
  const { indexName, configuredName, dimensions, metric, metadataIndexes = {} } = index;
  const path = apiPath`/accounts/${accountId}/vectorize/v2/indexes/${indexName}`;
  const read = () => api.request<StoredVectorizeIndex>('GET', path);
  let created = false;
  let stored: StoredVectorizeIndex | undefined;
  try {
    stored = await read();
  } catch (error) {
    if (!(error instanceof CloudflareApiError) || !error.isNotFound()) {
      throw error;
    }
    try {
      await api.request('POST', apiPath`/accounts/${accountId}/vectorize/v2/indexes`, {
        json: { name: indexName, config: { dimensions, metric } },
      });
      created = true;
    } catch (createError) {
      if (!(createError instanceof CloudflareApiError) || !createError.isAlreadyExists()) {
        throw createError;
      }
      // Another deploy created it meanwhile, maybe with other settings.
      stored = await read();
    }
  }
  if (stored && (stored.config.dimensions !== dimensions || stored.config.metric !== metric)) {
    throw new Error(
      `The Vectorize index "${configuredName}" was created with ${describe(stored.config.dimensions, stored.config.metric)}, but void.config.ts asks for ${describe(dimensions, metric)}. Cloudflare can't change them. Set a new \`index_name\` to start an empty index, or restore the old settings.`,
    );
  }
  const wanted = Object.entries(metadataIndexes);
  if (wanted.length === 0) {
    return { created };
  }
  const existing = new Map<string, string>();
  if (!created) {
    const list = await api.request<StoredMetadataIndexes>('GET', `${path}/metadata_index/list`);
    for (const { propertyName, indexType } of list.metadataIndexes) {
      existing.set(propertyName, indexType.toLowerCase());
    }
  }
  for (const [propertyName, indexType] of wanted) {
    const current = existing.get(propertyName);
    if (current === undefined) {
      try {
        await api.request('POST', `${path}/metadata_index/create`, {
          json: { propertyName, indexType },
        });
      } catch (error) {
        // The caller hasn't recorded the index yet, so nothing else would ever delete it. It has no
        // vectors: this call just created it.
        if (created) {
          await api.request('DELETE', path).catch(() => {});
        }
        throw error;
      }
    } else if (current !== indexType) {
      throw new Error(
        `The Vectorize index "${configuredName}" already indexes the metadata property "${propertyName}" as a ${current}, but void.config.ts asks for a ${indexType}. Delete that metadata index first, or restore the old type.`,
      );
    }
  }
  return { created };
}
