// The fixed `requests` table of the Void SQL dialect. Every friendly column
// maps to a fixed Analytics Engine expression from the dispatch row layout
// (platform/packages/dispatch/README.md, "Request rows", plus row v2). User
// text never names an AE slot: the emitter writes these token lists.

import { isDigits } from './lexer.ts';

/** The type the checker gives an expression. `content` and `cache` are coded labels. */
export type ReportValueType = 'string' | 'number' | 'bool' | 'time' | 'content' | 'cache';

interface ReportColumn {
  /** Emitted tokens, one per entry. */
  readonly tokens: ReadonlyArray<string>;
  readonly type: ReportValueType;
  /** Path, referrer or user agent: blank in minimal mode and tracked per revision. */
  readonly sensitive: boolean;
}

/**
 * The text slot behind `status`. Analytics Engine refuses `toUInt32 ( blob4 )` in WHERE
 * with a type error, so the checker compares status codes there as text.
 */
export const STATUS_TEXT_SLOT = 'blob4';

function column(
  tokens: ReadonlyArray<string>,
  type: ReportValueType,
  sensitive = false,
): ReportColumn {
  return { tokens, type, sensitive };
}

const REPORT_COLUMNS = {
  time: column(['timestamp'], 'time'),
  type: column(['blob2'], 'string'),
  method: column(['blob3'], 'string'),
  status: column(['toUInt32', '(', STATUS_TEXT_SLOT, ')'], 'number'),
  failure: column(['blob6'], 'string'),
  view_kind: column(['blob7'], 'string'),
  page_path: column(['blob8'], 'string', true),
  referrer_host: column(['blob10'], 'string', true),
  country: column(['blob11'], 'string'),
  device: column(['blob12'], 'string'),
  browser: column(['blob13'], 'string'),
  bot: column(['blob14'], 'string'),
  bot_group: column(['blob15'], 'string'),
  user_agent: column(['blob16'], 'string', true),
  path: column(['blob17'], 'string', true),
  host: column(['blob18'], 'string'),
  deploy: column(['blob19'], 'string'),
  bytes: column(['double2'], 'number'),
  duration_ms: column(['double3'], 'number'),
  content: column(['double7'], 'content'),
  cache: column(['double8'], 'cache'),
  is_view: column(['(', 'double5', '>', '0', ')'], 'bool'),
  is_visit: column(['(', 'double9', '>', '0', ')'], 'bool'),
  is_preview: column(['(', 'double10', '>', '0', ')'], 'bool'),
} satisfies Readonly<Record<string, ReportColumn>>;

export function reportColumn(name: string): ReportColumn | undefined {
  return Object.hasOwn(REPORT_COLUMNS, name)
    ? REPORT_COLUMNS[name as keyof typeof REPORT_COLUMNS]
    : undefined;
}

/**
 * Row v2 content class (double7). The index is the stored code; 0 is a row
 * written before row v2. The API maps codes in results back to these names.
 */
export const CONTENT_CLASS_NAMES: ReadonlyArray<string> =
  'old page markdown llms robots api data asset other'.split(' ');

/** Row v2 cache status (double8). The index is the stored code. */
export const CACHE_STATUS_NAMES: ReadonlyArray<string> =
  'unknown dynamic hit stale miss bypass storage'.split(' ');

export function codedLabels(type: 'content' | 'cache'): ReadonlyArray<string> {
  return type === 'content' ? CONTENT_CLASS_NAMES : CACHE_STATUS_NAMES;
}

/** Cloudflare analytics names users bring along, in lower case, and the column to use instead. */
const CLOUDFLARE_COLUMNS = {
  clientrequestpath: 'path',
  clientrequesthttphost: 'host',
  useragent: 'user_agent',
  clientrequestuseragent: 'user_agent',
  edgeresponsestatus: 'status',
  clientrequestmethod: 'method',
  edgeresponsebytes: 'bytes',
  edgeresponsecontenttypename: 'content',
  clientcountryname: 'country',
  clientdevicetype: 'device',
  datetime: 'time',
} satisfies Readonly<Record<string, keyof typeof REPORT_COLUMNS>>;

/** A hint for a Cloudflare column name, in the user's spelling; null for any other name. */
export function cloudflareColumnHint(name: string): string | null {
  const lower = name.toLowerCase();
  if (lower === 'sampleinterval' || lower === '_sample_interval') {
    return 'count() and sum() already weight rows by sampling, so leave it out.';
  }
  return Object.hasOwn(CLOUDFLARE_COLUMNS, lower)
    ? `Use "${CLOUDFLARE_COLUMNS[lower as keyof typeof CLOUDFLARE_COLUMNS]}" here (Cloudflare calls it ${name}).`
    : null;
}

/**
 * Raw AE names a user may try. They are never columns of `requests`; the
 * checker names them in its error so the message is clear.
 */
export function isRawSlotName(name: string): boolean {
  if (name === 'timestamp' || name === '_sample_interval' || name === 'index1') {
    return true;
  }
  return ['blob', 'double'].some(
    (prefix) =>
      name.startsWith(prefix) && name.length > prefix.length && isDigits(name.slice(prefix.length)),
  );
}

const TEXT: ReadonlyArray<ReadonlyArray<ReportValueType>> = [['string']];
const TIME: ReadonlyArray<ReadonlyArray<ReportValueType>> = [['time']];

// Scalar functions with plain typed arguments: [min args, max args, argument
// types (the last entry repeats), result type, error text after the name].
// With `if` and `toStartOfInterval`, which the checker types by hand, these
// are the allowed scalar functions.
export const SCALAR_SIGNATURES = {
  lower: [1, 1, TEXT, 'string', 'needs text'],
  upper: [1, 1, TEXT, 'string', 'needs text'],
  lowerUTF8: [1, 1, TEXT, 'string', 'needs text'],
  upperUTF8: [1, 1, TEXT, 'string', 'needs text'],
  length: [1, 1, TEXT, 'number', 'needs text'],
  empty: [1, 1, TEXT, 'bool', 'needs text'],
  startsWith: [2, 2, TEXT, 'bool', 'needs text'],
  endsWith: [2, 2, TEXT, 'bool', 'needs text'],
  position: [2, 2, TEXT, 'number', 'needs text'],
  substring: [2, 3, [['string'], ['number']], 'string', 'takes (text, start[, length])'],
  toStartOfFiveMinutes: [1, 1, TIME, 'time', 'needs a time'],
  toStartOfFifteenMinutes: [1, 1, TIME, 'time', 'needs a time'],
  toStartOfHour: [1, 1, TIME, 'time', 'needs a time'],
  toStartOfDay: [1, 1, TIME, 'time', 'needs a time'],
  toStartOfWeek: [1, 1, TIME, 'time', 'needs a time'],
  toStartOfMonth: [1, 1, TIME, 'time', 'needs a time'],
  toHour: [1, 1, TIME, 'number', 'needs a time'],
  toDayOfWeek: [1, 1, TIME, 'number', 'needs a time'],
} satisfies Record<
  string,
  readonly [number, number, ReadonlyArray<ReadonlyArray<ReportValueType>>, ReportValueType, string]
>;

const SCALAR_FUNCTIONS = [
  ...(Object.keys(SCALAR_SIGNATURES) as Array<keyof typeof SCALAR_SIGNATURES>),
  'if',
  'toStartOfInterval',
] as const;

const AGGREGATE_FUNCTIONS = [
  'count',
  'countIf',
  'sum',
  'sumIf',
  'avg',
  'avgIf',
  'min',
  'max',
  'quantile',
] as const;

/** Allowed function names, matched without case. The emitter writes the canonical name. */
export function canonicalFunction(
  name: string,
):
  | { kind: 'scalar'; name: (typeof SCALAR_FUNCTIONS)[number] }
  | { kind: 'aggregate'; name: (typeof AGGREGATE_FUNCTIONS)[number] }
  | undefined {
  const lower = name.toLowerCase();
  const scalar = SCALAR_FUNCTIONS.find((candidate) => candidate.toLowerCase() === lower);
  if (scalar) {
    return { kind: 'scalar', name: scalar };
  }
  const aggregate = AGGREGATE_FUNCTIONS.find((candidate) => candidate.toLowerCase() === lower);
  return aggregate ? { kind: 'aggregate', name: aggregate } : undefined;
}

/** `toStartOfInterval(time, INTERVAL n UNIT)` units. */
export const INTERVAL_UNITS: ReadonlyArray<string> = ['MINUTE', 'HOUR', 'DAY'];
