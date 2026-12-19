import { CloudflareApiError, ensureVectorizeIndex } from '@void/deploy-cloudflare/api';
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
  const entries: unknown = config.vectorize;
  return (Array.isArray(entries) ? entries : []).flatMap((entry: unknown) => {
    if (
      !isRecord(entry) ||
      typeof entry.binding !== 'string' ||
      typeof entry.index_name !== 'string'
    ) {
      return [];
    }
    const index = { binding: entry.binding, indexName: entry.index_name };
    if (INDEX_FIELDS.every((field) => entry[field] === undefined)) {
      return [index];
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
    return [{ ...index, settings: settings as VectorizeIndexSettings }];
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

/** Creates the indexes a direct deploy's config describes. Without settings, nothing is asked. */
export async function ensureConfiguredVectorizeIndexes(
  api: CloudflareApi,
  accountId: string,
  indexes: ReadonlyArray<ConfiguredVectorizeIndex>,
): Promise<void> {
  for (const { indexName, settings } of indexes) {
    if (!settings) {
      continue;
    }
    const index: RequiredVectorizeIndex = { ...settings, indexName, configuredName: indexName };
    try {
      await ensureVectorizeIndex(api, accountId, index);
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
}
