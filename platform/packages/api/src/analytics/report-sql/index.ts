// Tier 2 custom reports: compiles the Void SQL dialect over the fixed
// `requests` table into one Analytics Engine SQL query.
//
//   source (≤ 8 KiB) → lexer → parser (AST) → checker (typed IR) → emitter (≤ 64 KiB)
//
// The compiler is the security boundary; approval is only a cost gate. The
// emitted query always has this shape:
//
//   SELECT <e1> AS c1 , … FROM <dataset>
//   WHERE blob1 = '<project>' AND blob2 != 'browser'
//     AND timestamp >= toDateTime ( '<from>' ) AND timestamp < toDateTime ( '<to>' )
//     [AND double10 = 0]            (unless the report reads is_preview)
//     [AND ( <user WHERE> )]        (one parenthesised group, after the forced predicates)
//   [GROUP BY cN or column , …] [HAVING …] [ORDER BY cN …] LIMIT <n> FORMAT JSON
//
// AE takes only aliases and column names in GROUP BY and ORDER BY, and only
// text comparisons of status in WHERE; check.ts holds those rules.

import { isProjectId } from '../../id.ts';
import { formatAnalyticsDate } from '../../routes/usage.ts';
import { checkReportQuery } from './check.ts';
import type { ReportColumnInfo } from './check.ts';
import {
  ReportSqlEmitError,
  assertBalanced,
  assertEmittedSql,
  emitIr,
  stringLiteralToken,
} from './emit.ts';
import { ReportSqlError, lexReportSql } from './lexer.ts';
import { parseReportSql } from './parser.ts';

export { CACHE_STATUS_NAMES, CONTENT_CLASS_NAMES } from './columns.ts';
export { REPORT_SQL_MAX_LIMIT } from './check.ts';
export type { ReportColumnInfo } from './check.ts';
export { REPORT_SQL_MAX_BYTES } from './lexer.ts';

/**
 * The longest SQL one report may compile to. HAVING writes the whole
 * expression of an alias at each use (AE is not known to take aliases there),
 * so a short source that reuses a long alias can grow about 300 times. Without
 * that reuse, the largest reports compile to about 15 KB.
 */
export const REPORT_SQL_MAX_COMPILED_BYTES = 64 * 1024;

/** The longest window one run may read (AE keeps about 90 days). */
const REPORT_SQL_MAX_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

export interface CompileReportOptions {
  /** The AE dataset (`getRequestsDataset(env)`). */
  dataset: string;
  projectId: string;
  /** Window start, inclusive. From the report settings, never from the SQL. */
  from: Date;
  /** Window end, exclusive. */
  to: Date;
  /** `PLATFORM_RUNTIME_LOGS=minimal`: sensitive columns fail to compile. */
  minimal: boolean;
  /** Row cap for this run (admin row cap, or 100 for a preview). Defaults to 10,000. */
  maxRows?: number;
  /**
   * `estimate`: the scan-size query of the submit-time estimate. It keeps the
   * forced predicates and the user WHERE and selects only
   * `count() AS c1 , SUM ( _sample_interval ) AS c2` (rows stored, requests
   * they stand for); GROUP BY, HAVING and ORDER BY are dropped.
   */
  shape?: 'report' | 'estimate';
}

export interface CompiledReport {
  ok: true;
  sql: string;
  /** Output columns in order. `alias` is the name in the AE result; `name` is the user's. */
  columns: Array<ReportColumnInfo>;
  /** Whether the report reads path, page_path, referrer_host or user_agent. */
  sensitive: boolean;
  sensitiveColumns: Array<string>;
  /** The report reads is_preview, so preview requests are not filtered out. */
  includesPreview: boolean;
  /** The LIMIT the SQL carries. */
  limit: number;
  /** Grouped or aggregated: the numbers are sample weighted estimates. */
  aggregated: boolean;
}

export type CompileReportResult =
  | CompiledReport
  /** `offset` is in the source, in UTF-16 code units. */
  | { ok: false; errors: Array<{ message: string; offset: number }> };

function isDatasetName(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 64 &&
    Array.from(value).every(
      (char, index) =>
        (char >= 'a' && char <= 'z') || char === '_' || (index > 0 && char >= '0' && char <= '9'),
    )
  );
}

function checkOptions(options: CompileReportOptions): number {
  if (!isDatasetName(options.dataset)) {
    throw new TypeError('compileReport: dataset must be a lowercase AE dataset name.');
  }
  if (!isProjectId(options.projectId)) {
    throw new TypeError('compileReport: projectId is not a project ID.');
  }
  const from = options.from.getTime();
  const to = options.to.getTime();
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
    throw new RangeError('compileReport: the window needs from < to.');
  }
  if (to - from > REPORT_SQL_MAX_WINDOW_MS) {
    throw new RangeError('compileReport: the window is longer than 90 days.');
  }
  const maxRows = options.maxRows ?? 10_000;
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > 10_000) {
    throw new RangeError('compileReport: maxRows must be a whole number from 1 to 10000.');
  }
  return maxRows;
}

/**
 * Compiles one report. User mistakes come back as `{ ok: false, errors }`
 * with a source offset; invalid options (from the platform, not the user) throw.
 */
export function compileReport(source: string, options: CompileReportOptions): CompileReportResult {
  const maxRows = checkOptions(options);
  const estimate = options.shape === 'estimate';
  try {
    const checked = checkReportQuery(parseReportSql(lexReportSql(source)), {
      minimal: options.minimal,
      maxRows,
    });
    const tokens: Array<string> = ['SELECT'];
    if (estimate) {
      tokens.push(...'count ( ) AS c1 , SUM ( _sample_interval ) AS c2'.split(' '));
    } else {
      checked.select.forEach((item, index) => {
        if (index > 0) {
          tokens.push(',');
        }
        emitIr(item.ir, tokens);
        tokens.push('AS', item.column.alias);
      });
    }
    // The forced predicates, always first.
    tokens.push(
      'FROM',
      options.dataset,
      'WHERE',
      'blob1',
      '=',
      stringLiteralToken(options.projectId),
      'AND',
      'blob2',
      '!=',
      stringLiteralToken('browser'),
      'AND',
      'timestamp',
      '>=',
      'toDateTime',
      '(',
      stringLiteralToken(formatAnalyticsDate(options.from)),
      ')',
      'AND',
      'timestamp',
      '<',
      'toDateTime',
      '(',
      stringLiteralToken(formatAnalyticsDate(options.to)),
      ')',
    );
    if (!checked.includesPreview) {
      tokens.push('AND', 'double10', '=', '0');
    }
    if (checked.where) {
      const group: Array<string> = ['('];
      emitIr(checked.where, group);
      group.push(')');
      assertBalanced(group, true);
      tokens.push('AND', ...group);
    }
    if (!estimate && checked.groupBy.length > 0) {
      tokens.push('GROUP', 'BY');
      checked.groupBy.forEach((term, index) => {
        if (index > 0) {
          tokens.push(',');
        }
        tokens.push(term);
      });
    }
    if (!estimate && checked.having) {
      tokens.push('HAVING', '(');
      emitIr(checked.having, tokens);
      tokens.push(')');
    }
    if (!estimate && checked.orderBy.length > 0) {
      tokens.push('ORDER', 'BY');
      checked.orderBy.forEach((term, index) => {
        if (index > 0) {
          tokens.push(',');
        }
        tokens.push(term.alias, term.descending ? 'DESC' : 'ASC');
      });
    }
    const limit = estimate ? 1 : checked.limit;
    tokens.push('LIMIT', String(limit), 'FORMAT', 'JSON');
    const sql = tokens.join(' ');
    // The SQL is printable ASCII (asserted next), so its length is its size in bytes.
    if (sql.length > REPORT_SQL_MAX_COMPILED_BYTES) {
      throw new ReportSqlError(
        `The compiled query is longer than ${REPORT_SQL_MAX_COMPILED_BYTES} bytes. HAVING writes out the expression of a name from AS each time it is used; use long ones fewer times.`,
        0,
      );
    }
    assertEmittedSql(tokens, sql);
    return {
      ok: true,
      sql,
      columns: estimate
        ? [
            { name: 'stored_rows', alias: 'c1', type: 'number' },
            { name: 'represented', alias: 'c2', type: 'number' },
          ]
        : checked.select.map((item) => item.column),
      sensitive: checked.sensitiveColumns.length > 0,
      sensitiveColumns: checked.sensitiveColumns,
      includesPreview: checked.includesPreview,
      limit,
      aggregated: estimate || checked.aggregated,
    };
  } catch (error) {
    if (error instanceof ReportSqlError) {
      return { ok: false, errors: [{ message: error.message, offset: error.offset }] };
    }
    if (error instanceof ReportSqlEmitError) {
      // Never reached by a valid AST; refusing is the safe answer.
      return {
        ok: false,
        errors: [
          { message: `The report could not be compiled safely: ${error.message}`, offset: 0 },
        ],
      };
    }
    throw error;
  }
}
