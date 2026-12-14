// The fixed `requests` table of the Void SQL dialect. Every friendly column
// maps to a fixed Analytics Engine expression from the dispatch row layout
// (platform/packages/dispatch/README.md, "Request rows", plus row v2). User
// text never names an AE slot: the emitter writes these token lists.

/** The type the checker gives an expression. `content` and `cache` are coded labels. */
export type ReportValueType = 'string' | 'number' | 'bool' | 'time' | 'content' | 'cache';

export interface ReportColumn {
  /** Emitted tokens, one per entry. */
  readonly tokens: ReadonlyArray<string>;
  readonly type: ReportValueType;
  /** Path, referrer or user agent: blank in minimal mode and tracked per revision. */
  readonly sensitive: boolean;
}

function column(
  tokens: ReadonlyArray<string>,
  type: ReportValueType,
  sensitive = false,
): ReportColumn {
  return { tokens, type, sensitive };
}

export const REPORT_COLUMNS = {
  time: column(['timestamp'], 'time'),
  type: column(['blob2'], 'string'),
  method: column(['blob3'], 'string'),
  status: column(['toUInt32', '(', 'blob4', ')'], 'number'),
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

export type ReportColumnName = keyof typeof REPORT_COLUMNS;

export function reportColumn(name: string): ReportColumn | undefined {
  return Object.hasOwn(REPORT_COLUMNS, name) ? REPORT_COLUMNS[name as ReportColumnName] : undefined;
}

/**
 * Row v2 content class (double7). The index is the stored code; 0 is a row
 * written before row v2. The API maps codes in results back to these names.
 */
export const CONTENT_CLASS_NAMES: ReadonlyArray<string> = [
  'old',
  'page',
  'markdown',
  'llms',
  'robots',
  'api',
  'data',
  'asset',
  'other',
];

/** Row v2 cache status (double8). The index is the stored code. */
export const CACHE_STATUS_NAMES: ReadonlyArray<string> = [
  'unknown',
  'dynamic',
  'hit',
  'stale',
  'miss',
  'bypass',
  'storage',
];

export function codedLabels(type: 'content' | 'cache'): ReadonlyArray<string> {
  return type === 'content' ? CONTENT_CLASS_NAMES : CACHE_STATUS_NAMES;
}

/**
 * Raw AE names a user may try. They are never columns of `requests`; the
 * checker names them in its error so the message is clear.
 */
export function isRawSlotName(name: string): boolean {
  if (name === 'timestamp' || name === '_sample_interval' || name === 'index1') {
    return true;
  }
  for (const prefix of ['blob', 'double']) {
    if (name.startsWith(prefix) && name.length > prefix.length) {
      let digits = true;
      for (let index = prefix.length; index < name.length; index++) {
        const code = name.charCodeAt(index);
        if (code < 48 || code > 57) {
          digits = false;
          break;
        }
      }
      if (digits) {
        return true;
      }
    }
  }
  return false;
}

export type ScalarFunctionName =
  | 'lower'
  | 'upper'
  | 'lowerUTF8'
  | 'upperUTF8'
  | 'length'
  | 'empty'
  | 'startsWith'
  | 'endsWith'
  | 'position'
  | 'substring'
  | 'if'
  | 'toStartOfInterval'
  | 'toStartOfFiveMinutes'
  | 'toStartOfFifteenMinutes'
  | 'toStartOfHour'
  | 'toStartOfDay'
  | 'toStartOfWeek'
  | 'toStartOfMonth'
  | 'toHour'
  | 'toDayOfWeek';

export type AggregateFunctionName =
  | 'count'
  | 'countIf'
  | 'sum'
  | 'sumIf'
  | 'avg'
  | 'avgIf'
  | 'min'
  | 'max'
  | 'quantile';

const SCALAR_FUNCTIONS: ReadonlyArray<ScalarFunctionName> = [
  'lower',
  'upper',
  'lowerUTF8',
  'upperUTF8',
  'length',
  'empty',
  'startsWith',
  'endsWith',
  'position',
  'substring',
  'if',
  'toStartOfInterval',
  'toStartOfFiveMinutes',
  'toStartOfFifteenMinutes',
  'toStartOfHour',
  'toStartOfDay',
  'toStartOfWeek',
  'toStartOfMonth',
  'toHour',
  'toDayOfWeek',
];

const AGGREGATE_FUNCTIONS: ReadonlyArray<AggregateFunctionName> = [
  'count',
  'countIf',
  'sum',
  'sumIf',
  'avg',
  'avgIf',
  'min',
  'max',
  'quantile',
];

/** Allowed function names, matched without case. The emitter writes the canonical name. */
export function canonicalFunction(
  name: string,
):
  | { kind: 'scalar'; name: ScalarFunctionName }
  | { kind: 'aggregate'; name: AggregateFunctionName }
  | undefined {
  const lower = name.toLowerCase();
  for (const candidate of SCALAR_FUNCTIONS) {
    if (candidate.toLowerCase() === lower) {
      return { kind: 'scalar', name: candidate };
    }
  }
  for (const candidate of AGGREGATE_FUNCTIONS) {
    if (candidate.toLowerCase() === lower) {
      return { kind: 'aggregate', name: candidate };
    }
  }
  return undefined;
}

/** `toStartOfInterval(time, INTERVAL n UNIT)` units. */
export const INTERVAL_UNITS: ReadonlyArray<string> = ['MINUTE', 'HOUR', 'DAY'];
