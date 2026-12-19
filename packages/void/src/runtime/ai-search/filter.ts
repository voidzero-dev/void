import type { StoredSearchItem } from './local-store.ts';

/**
 * An error as an app sees it from Cloudflare's binding: the class name arrives in the message,
 * because the error crosses RPC.
 */
export function searchError(
  kind: 'AiSearchError' | 'AiSearchNotFoundError',
  detail: string,
): Error {
  return new Error(`${kind}: ${detail}`);
}

/** Keyword search on Cloudflare refuses a longer `$in` list. */
export const MAX_IN_VALUES = 40;
/** Vectorize needs a filter whose compact JSON is shorter than this. */
const MAX_FILTER_BYTES = 2048;
const FILTERABLE_BYTES = 64;
const COMPARISONS = ['$eq', '$ne', '$in', '$nin', '$lt', '$lte', '$gt', '$gte'] as const;
const BUILT_IN_FIELDS: ReadonlyMap<string, string> = new Map([
  ['filename', 'text'],
  ['folder', 'text'],
  ['timestamp', 'datetime'],
]);

export type SearchMetadataValue = string | number | boolean;

type FilterScalar = SearchMetadataValue | null;
type FilterComparison = (typeof COMPARISONS)[number];
type FilterCondition = Readonly<{
  field: string;
  comparison: FilterComparison;
  /** One value, or the list of `$in` and `$nin`. */
  values: ReadonlyArray<FilterScalar>;
}>;

function invalid(detail: string): never {
  throw searchError('AiSearchError', detail);
}

/** Cloudflare indexes only the first 64 UTF-8 bytes of a string, cut at a whole character. */
function indexed(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value;
  }
  const bytes = new TextEncoder().encode(value);
  if (bytes.length <= FILTERABLE_BYTES) {
    return value;
  }
  return new TextDecoder().decode(bytes.subarray(0, FILTERABLE_BYTES), { stream: true });
}

/**
 * Checks a metadata filter against Cloudflare's limits and the index's own fields. The dev index
 * throws where Cloudflare returns fewer results without saying so.
 */
export function parseMetadataFilter(
  filter: unknown,
  /** The index's custom fields and their types. */
  declaredFields: ReadonlyMap<string, string>,
): ReadonlyArray<FilterCondition> {
  if (filter === undefined) {
    return [];
  }
  if (typeof filter !== 'object' || filter === null || Array.isArray(filter)) {
    return invalid('a filter must be an object.');
  }
  const size = new TextEncoder().encode(JSON.stringify(filter)).length;
  if (size >= MAX_FILTER_BYTES) {
    invalid(`the filter is ${size} bytes of JSON, and Cloudflare needs fewer than 2,048.`);
  }
  const conditions: Array<FilterCondition> = [];
  for (const [name, condition] of Object.entries(filter)) {
    const field = name.toLowerCase();
    const type = BUILT_IN_FIELDS.get(field) ?? declaredFields.get(field);
    if (type === undefined) {
      return invalid(
        `metadata_filter_unknown_field. "${name}" is not in this index's custom_metadata.`,
      );
    }
    const comparisons =
      typeof condition === 'object' && condition !== null
        ? Object.entries(condition as Record<string, unknown>)
        : [['$eq', condition] as const];
    for (const [comparison, value] of comparisons) {
      if (!(COMPARISONS as ReadonlyArray<string>).includes(comparison)) {
        invalid(`"${comparison}" is not an operator.`);
      }
      const isList = comparison === '$in' || comparison === '$nin';
      if (isList !== Array.isArray(value)) {
        invalid(`"${comparison}" on "${name}" needs ${isList ? 'an array' : 'one value'}.`);
      }
      const values = (isList ? value : [value]) as ReadonlyArray<FilterScalar>;
      // Checked against the deployed service: it drops the condition, so everything matches.
      if (values.some((entry) => entry === undefined || entry === null)) {
        invalid(
          `"${name}" has no value. On Cloudflare the search would ignore this condition and return items it should leave out.`,
        );
      }
      for (const entry of values) {
        if (
          typeof entry === 'string' &&
          new TextEncoder().encode(entry).length > FILTERABLE_BYTES
        ) {
          invalid(`"${name}": String must contain at most ${FILTERABLE_BYTES} UTF-8 byte(s)`);
        }
      }
      if (comparison === '$in' && values.length > MAX_IN_VALUES) {
        invalid(
          `metadata filter "${name}" $in has ${values.length} values, the maximum is ${MAX_IN_VALUES}. On Cloudflare a keyword search fails and a hybrid search silently drops its keyword matches. Run one search for every ${MAX_IN_VALUES} values.`,
        );
      }
      // Checked against the deployed service: equality with a number finds nothing by keyword.
      if (
        (type === 'number' || type === 'text') &&
        ['$eq', '$ne', '$in', '$nin'].includes(comparison) &&
        values.some((entry) => typeof entry === 'number')
      ) {
        invalid(
          `"${name}" is compared with a number. On Cloudflare a keyword search then finds nothing, without an error. Send the value as a string.`,
        );
      }
      conditions.push({
        field,
        comparison: comparison as FilterComparison,
        // Cloudflare compares a date with ISO text or milliseconds, and a number with its text.
        values: values.map((entry) => typedMetadataValue(String(entry), type)),
      });
    }
  }
  return conditions;
}

/** A metadata string as Cloudflare indexes it for the field's type, or null when it can't. */
export function typedMetadataValue(value: string, type: string): SearchMetadataValue | null {
  switch (type) {
    case 'number': {
      const number = Number.parseFloat(value);
      return Number.isNaN(number) ? null : number;
    }
    case 'boolean':
      return ['true', '1', 'yes'].includes(value.toLowerCase());
    case 'datetime': {
      const time = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
      return Number.isNaN(time) ? null : time;
    }
    default:
      return value;
  }
}

function holds(stored: unknown, { comparison, values }: FilterCondition): boolean {
  // An item without the field matches nothing, not even `$ne` or `$nin`.
  if (stored === undefined) {
    return false;
  }
  const [value] = values;
  switch (comparison) {
    case '$eq':
      return stored === value;
    case '$ne':
      return stored !== value;
    case '$in':
      return values.includes(stored as FilterScalar);
    case '$nin':
      return !values.includes(stored as FilterScalar);
    default:
      break;
  }
  if (typeof stored !== typeof value || (typeof value !== 'string' && typeof value !== 'number')) {
    return false;
  }
  const other = stored as typeof value;
  switch (comparison) {
    case '$lt':
      return other < value;
    case '$lte':
      return other <= value;
    case '$gt':
      return other > value;
    case '$gte':
      return other >= value;
  }
}

/** Whether an item meets every condition. */
export function matchesMetadataFilter(
  item: Pick<StoredSearchItem, 'metadata'>,
  conditions: ReadonlyArray<FilterCondition>,
): boolean {
  return conditions.every((condition) => holds(indexed(item.metadata[condition.field]), condition));
}
