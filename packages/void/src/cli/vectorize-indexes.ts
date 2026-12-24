import {
  addVectorizeMetadataIndexes,
  CloudflareApiError,
  createVectorizeIndex,
  inspectVectorizeIndex,
} from '@void/deploy-cloudflare/api';
import type { CloudflareApi, RequiredVectorizeIndex } from '@void/deploy-cloudflare/api';
import { isRecord, vectorizeSettingsProblem } from '@void/deploy-core';
import type { VectorizeIndexSettings } from '@void/deploy-core';

type WranglerSettings = Readonly<Record<string, unknown>>;

/** The fields Void adds to Wrangler's `vectorize` entries, which name an index that must exist. */
const INDEX_FIELDS = ['dimensions', 'metric', 'metadata_indexes'] as const;

export type ConfiguredVectorizeIndex = Readonly<{
  binding: string;
  indexName: string;
  /** Absent when the config leaves creating the index to the user. */
  settings?: VectorizeIndexSettings;
}>;

/** The `vectorize` entries of a Cloudflare config, with the settings to create each index from. */
export function configuredVectorizeIndexes(
  config: WranglerSettings,
): ReadonlyArray<ConfiguredVectorizeIndex> {
  const entries: unknown = config.vectorize ?? [];
  if (!Array.isArray(entries)) {
    throw new Error('deploy: cloudflare.vectorize in void.config.ts must be an array.');
  }
  // A skipped entry would leave the app's binding undefined in production.
  return entries.map((entry: unknown, position) => {
    if (!isRecord(entry) || typeof entry.binding !== 'string' || !entry.binding) {
      throw new Error(
        `deploy: In cloudflare.vectorize in void.config.ts, entry ${position + 1} needs a \`binding\`, the name your code reads it by.`,
      );
    }
    if (typeof entry.index_name !== 'string' || !entry.index_name) {
      throw new Error(
        `deploy: In cloudflare.vectorize in void.config.ts, "${entry.binding}" needs an \`index_name\`. If it comes from an environment variable, check that it's set.`,
      );
    }
    const index = { binding: entry.binding, indexName: entry.index_name };
    if (INDEX_FIELDS.every((field) => entry[field] === undefined)) {
      return index;
    }
    const settings = {
      dimensions: entry.dimensions,
      metric: entry.metric,
      ...(entry.metadata_indexes === undefined ? {} : { metadataIndexes: entry.metadata_indexes }),
    };
    const problem = vectorizeSettingsProblem({ metadataIndexes: undefined, ...settings });
    if (problem) {
      throw new Error(
        `deploy: In cloudflare.vectorize in void.config.ts, ${problem} for the index "${index.indexName}".`,
      );
    }
    // Checked by vectorizeSettingsProblem().
    return { ...index, settings: settings as VectorizeIndexSettings };
  });
}

/** A config that Wrangler and cf accept: neither knows the fields Void adds. */
export function withoutVectorizeSettings<Config extends WranglerSettings>(config: Config): Config {
  if (!Array.isArray(config.vectorize)) {
    return config;
  }
  return {
    ...config,
    vectorize: config.vectorize.map((entry: unknown) =>
      isRecord(entry)
        ? Object.fromEntries(
            Object.entries(entry).filter(([key]) => !INDEX_FIELDS.some((field) => field === key)),
          )
        : entry,
    ),
  };
}

/**
 * Creates the indexes a direct deploy's config describes. Without settings, nothing is asked. Every
 * index is checked before the first change, so a refused deploy leaves nothing behind.
 */
export async function ensureConfiguredVectorizeIndexes(
  api: CloudflareApi,
  accountId: string,
  indexes: ReadonlyArray<ConfiguredVectorizeIndex>,
): Promise<void> {
  const checked = [];
  for (const { indexName, settings } of indexes) {
    if (settings) {
      const index: RequiredVectorizeIndex = { ...settings, indexName, configuredName: indexName };
      const found = await withVectorizePermission(indexName, () =>
        inspectVectorizeIndex(api, accountId, index),
      );
      checked.push({ index, found });
    }
  }
  for (const { index, found } of checked) {
    await withVectorizePermission(index.indexName, async () => {
      const missing =
        found.state === 'active'
          ? found.missingMetadata
          : await createVectorizeIndex(api, accountId, index);
      await addVectorizeMetadataIndexes(api, accountId, index.indexName, missing);
    });
  }
}

async function withVectorizePermission<T>(indexName: string, ask: () => Promise<T>): Promise<T> {
  try {
    return await ask();
  } catch (error) {
    if (error instanceof CloudflareApiError && (error.status === 401 || error.status === 403)) {
      throw new Error(
        `deploy: This Cloudflare credential could not check or create the Vectorize index "${indexName}". Grant it Account → Vectorize → Write, then deploy again. To create the index yourself, leave \`dimensions\`, \`metric\` and \`metadata_indexes\` out of void.config.ts.\n${error.message}`,
        { cause: error },
      );
    }
    throw error;
  }
}
