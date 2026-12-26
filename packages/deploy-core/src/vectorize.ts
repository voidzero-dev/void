import { isRecord } from './is-record.ts';

const METRICS = ['cosine', 'euclidean', 'dot-product'] as const;
const METADATA_TYPES = ['string', 'number', 'boolean'] as const;
const MIN_DIMENSIONS = 32;
const MAX_DIMENSIONS = 1536;
/** How many metadata indexes Cloudflare allows on one index. */
export const MAX_VECTORIZE_METADATA_INDEXES = 10;

/** What a Vectorize index is created with. Cloudflare fixes the first two for its lifetime. */
export type VectorizeIndexSettings = {
  dimensions: number;
  metric: (typeof METRICS)[number];
  /** Metadata properties that queries can filter by, with their types. */
  metadataIndexes?: Record<string, (typeof METADATA_TYPES)[number]>;
};

/** Cloudflare allows 64 characters, and a platform puts the project's ID in front. */
export const MAX_PLATFORM_VECTORIZE_INDEX_NAME = 46;

/** Whether Cloudflare can create an index with this name. */
export function isVectorizeIndexName(name: unknown, maxLength = 64): name is string {
  return (
    typeof name === 'string' && name.length <= maxLength && /^[a-z][a-z0-9_-]*[a-z0-9]$/.test(name)
  );
}

/** Why Cloudflare could not create an index from these settings, or `undefined` when it can. */
export function vectorizeSettingsProblem(
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Reads settings before their shape is validated.
  settings: Readonly<Record<keyof VectorizeIndexSettings, unknown>>,
): string | undefined {
  const { dimensions, metric, metadataIndexes } = settings;
  if (
    !Number.isInteger(dimensions) ||
    Number(dimensions) < MIN_DIMENSIONS ||
    Number(dimensions) > MAX_DIMENSIONS
  ) {
    return `\`dimensions\` must be a whole number from ${MIN_DIMENSIONS} to ${MAX_DIMENSIONS}`;
  }
  if (!METRICS.some((name) => name === metric)) {
    return `\`metric\` must be ${METRICS.map((name) => `"${name}"`).join(', ')}`;
  }
  if (metadataIndexes === undefined) {
    return undefined;
  }
  const properties = isRecord(metadataIndexes) ? Object.values(metadataIndexes) : undefined;
  const names = isRecord(metadataIndexes) ? Object.keys(metadataIndexes) : [];
  if (
    !properties ||
    properties.length > MAX_VECTORIZE_METADATA_INDEXES ||
    !properties.every((type) => METADATA_TYPES.some((name) => name === type))
  ) {
    return `\`metadata_indexes\` must map at most ${MAX_VECTORIZE_METADATA_INDEXES} property names to ${METADATA_TYPES.map((name) => `"${name}"`).join(', ')}`;
  }
  // Cloudflare's rules for metadata keys. A dot reaches into a nested object, so it's allowed here.
  if (names.some((name) => !name || name.startsWith('$') || name.includes('"'))) {
    return '`metadata_indexes` needs property names that aren\'t empty, don\'t start with "$" and have no double quotes';
  }
  return undefined;
}
