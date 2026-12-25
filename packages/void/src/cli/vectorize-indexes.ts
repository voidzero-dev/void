import {
  addVectorizeMetadataIndexes,
  CloudflareApiError,
  createVectorizeIndex,
  inspectVectorizeIndex,
} from '@void/deploy-cloudflare/api';
import type {
  CloudflareApi,
  InspectedVectorizeIndex,
  RequiredVectorizeIndex,
} from '@void/deploy-cloudflare/api';
import {
  isRecord,
  MAX_VECTORIZE_METADATA_INDEXES,
  vectorizeSettingsProblem,
} from '@void/deploy-core';
import type { VectorizeIndexSettings } from '@void/deploy-core';
import { configuredBindingEntries } from './binding-entries.ts';

type WranglerSettings = Readonly<Record<string, unknown>>;

/** The fields Void adds to Wrangler's `vectorize` entries, which name an index that must exist. */
const INDEX_FIELDS = ['dimensions', 'metric', 'metadata_indexes'] as const;

export type ConfiguredVectorizeIndex = Readonly<{
  binding: string;
  indexName: string;
  /** Absent when the config leaves creating the index to the user. */
  settings?: VectorizeIndexSettings;
}>;

/**
 * The `vectorize` entries of a Cloudflare config, with the settings to create each index from.
 * Entries that name the same index get the same, combined settings.
 */
export function configuredVectorizeIndexes(
  config: WranglerSettings,
): ReadonlyArray<ConfiguredVectorizeIndex> {
  const indexes = configuredBindingEntries(config, 'vectorize').map(
    (entry): ConfiguredVectorizeIndex => {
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
        ...(entry.metadata_indexes === undefined
          ? {}
          : { metadataIndexes: entry.metadata_indexes }),
      };
      const problem = vectorizeSettingsProblem({ metadataIndexes: undefined, ...settings });
      if (problem) {
        throw new Error(
          `deploy: In cloudflare.vectorize in void.config.ts, ${problem} for the index "${index.indexName}".`,
        );
      }
      // Checked by vectorizeSettingsProblem().
      return { ...index, settings: settings as VectorizeIndexSettings };
    },
  );
  return indexes.map((index) => {
    const same = indexes.flatMap(({ indexName, settings }) =>
      settings && indexName === index.indexName ? [settings] : [],
    );
    return same.length > 0
      ? { ...index, settings: combinedSettings(index.indexName, same) }
      : index;
  });
}

/** Cloudflare creates an index once, so entries that name it have to agree. Their metadata adds up. */
function combinedSettings(
  indexName: string,
  requests: ReadonlyArray<VectorizeIndexSettings>,
): VectorizeIndexSettings {
  const [{ dimensions, metric }] = requests;
  // A Map, because a property can be named like one that every object has.
  const metadata = new Map<string, 'string' | 'number' | 'boolean'>();
  const refuse = (problem: string): never => {
    throw new Error(
      `deploy: In cloudflare.vectorize in void.config.ts, "${indexName}" has entries with ${problem}.`,
    );
  };
  for (const request of requests) {
    if (request.dimensions !== dimensions || request.metric !== metric) {
      return refuse(`different \`${request.metric === metric ? 'dimensions' : 'metric'}\``);
    }
    for (const [property, type] of Object.entries(request.metadataIndexes ?? {})) {
      if ((metadata.get(property) ?? type) !== type) {
        return refuse('different `metadata_indexes`');
      }
      metadata.set(property, type);
    }
  }
  if (metadata.size > MAX_VECTORIZE_METADATA_INDEXES) {
    return refuse(`more than ${MAX_VECTORIZE_METADATA_INDEXES} \`metadata_indexes\` together`);
  }
  return metadata.size > 0
    ? { dimensions, metric, metadataIndexes: Object.fromEntries(metadata) }
    : { dimensions, metric };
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
 * Checks the indexes a direct deploy's config describes, without changing anything, so a deploy can
 * refuse before its first write. Without settings, nothing is asked. Returns the step that creates
 * what is missing.
 */
export async function checkVectorizeIndexes(
  api: CloudflareApi,
  accountId: string,
  indexes: ReadonlyArray<ConfiguredVectorizeIndex> = [],
): Promise<() => Promise<void>> {
  const checked: Array<{ index: RequiredVectorizeIndex; found: InspectedVectorizeIndex }> = [];
  // Entries for the same index have the same settings.
  for (const { indexName, settings } of new Map(indexes.map((i) => [i.indexName, i])).values()) {
    if (settings) {
      const index: RequiredVectorizeIndex = { ...settings, indexName, configuredName: indexName };
      const found = await withVectorizePermission(indexName, () =>
        inspectVectorizeIndex(api, accountId, index),
      );
      checked.push({ index, found });
    }
  }
  return async () => {
    for (const { index, found } of checked) {
      await withVectorizePermission(index.indexName, async () => {
        const missing =
          found.state === 'active'
            ? found.missingMetadata
            : await createVectorizeIndex(api, accountId, index);
        await addVectorizeMetadataIndexes(api, accountId, index.indexName, missing);
      });
    }
  };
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
