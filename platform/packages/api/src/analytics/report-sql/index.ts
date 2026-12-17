// Tier 2 custom reports: compiles the Void SQL dialect over the fixed
// `requests` table into one Analytics Engine SQL query.
//
//   source (≤ 8 KiB) → lexer → parser (AST) → checker (typed IR) → emitter
//
// The compiler is the security boundary; approval is only a cost gate. The
// emitted query always has this shape:
//
//   SELECT <e1> AS c1 , … FROM <dataset>
//   WHERE blob1 = '<project>' AND blob2 != 'browser'
//     AND timestamp >= toDateTime ( '<from>' ) AND timestamp < toDateTime ( '<to>' )
//     [AND double10 = 0]            (unless the report reads is_preview)
//     [AND ( <user WHERE> )]        (one parenthesised group, after the forced predicates)
//   [GROUP BY …] [HAVING …] [ORDER BY cN …] LIMIT <n> FORMAT JSON

import { isProjectId } from '../../id.ts';
import { formatAnalyticsDate } from '../../routes/usage.ts';
import { checkReportQuery } from './check.ts';
import type { CheckedColumn } from './check.ts';
import {
  ReportSqlEmitError,
  assertBalanced,
  assertEmittedSql,
  emitIr,
  stringLiteralToken,
} from './emit.ts';
import { ReportSqlError, lexReportSql } from './lexer.ts';
import { parseReportSql } from './parser.ts';

export { CACHE_STATUS_NAMES, CONTENT_CLASS_NAMES, REPORT_COLUMNS } from './columns.ts';
export type { ReportValueType } from './columns.ts';
export { REPORT_SQL_DEFAULT_LIMIT, REPORT_SQL_MAX_LIMIT } from './check.ts';
export { REPORT_SQL_MAX_BYTES, REPORT_SQL_MAX_TOKENS } from './lexer.ts';
export { REPORT_SQL_MAX_DEPTH, REPORT_SQL_MAX_IN_ITEMS } from './parser.ts';

/** The longest window one run may read (AE keeps about 90 days). */
export const REPORT_SQL_MAX_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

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

export type ReportColumnInfo = CheckedColumn;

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

export interface ReportCompileError {
  message: string;
  /** Offset in the source, in UTF-16 code units. */
  offset: number;
}

export interface ReportCompileFailure {
  ok: false;
  errors: Array<ReportCompileError>;
}

export type CompileReportResult = CompiledReport | ReportCompileFailure;

function isDatasetName(value: string): boolean {
  if (value.length === 0 || value.length > 64) {
    return false;
  }
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    const lower = code >= 97 && code <= 122;
    const digit = code >= 48 && code <= 57;
    if (!(lower || code === 95 || (digit && index > 0))) {
      return false;
    }
  }
  return true;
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
  let checked;
  try {
    checked = checkReportQuery(parseReportSql(lexReportSql(source)), {
      minimal: options.minimal,
      maxRows,
    });
  } catch (error) {
    if (error instanceof ReportSqlError) {
      return { ok: false, errors: [{ message: error.message, offset: error.offset }] };
    }
    throw error;
  }

  const estimate = options.shape === 'estimate';
  try {
    const tokens: Array<string> = ['SELECT'];
    if (estimate) {
      tokens.push(
        'count',
        '(',
        ')',
        'AS',
        'c1',
        ',',
        'SUM',
        '(',
        '_sample_interval',
        ')',
        'AS',
        'c2',
      );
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
    if (estimate) {
      tokens.push('LIMIT', '1', 'FORMAT', 'JSON');
      const sql = tokens.join(' ');
      assertEmittedSql(tokens, sql);
      return {
        ok: true,
        sql,
        columns: [
          { name: 'stored_rows', alias: 'c1', type: 'number' },
          { name: 'represented', alias: 'c2', type: 'number' },
        ],
        sensitive: checked.sensitiveColumns.length > 0,
        sensitiveColumns: checked.sensitiveColumns,
        includesPreview: checked.includesPreview,
        limit: 1,
        aggregated: true,
      };
    }
    if (checked.groupBy.length > 0) {
      tokens.push('GROUP', 'BY');
      checked.groupBy.forEach((key, index) => {
        if (index > 0) {
          tokens.push(',');
        }
        emitIr(key, tokens);
      });
    }
    if (checked.having) {
      tokens.push('HAVING', '(');
      emitIr(checked.having, tokens);
      tokens.push(')');
    }
    if (checked.orderBy.length > 0) {
      tokens.push('ORDER', 'BY');
      checked.orderBy.forEach((term, index) => {
        if (index > 0) {
          tokens.push(',');
        }
        tokens.push(term.alias, term.descending ? 'DESC' : 'ASC');
      });
    }
    tokens.push('LIMIT', String(checked.limit), 'FORMAT', 'JSON');
    const sql = tokens.join(' ');
    assertEmittedSql(tokens, sql);
    return {
      ok: true,
      sql,
      columns: checked.select.map((item) => item.column),
      sensitive: checked.sensitiveColumns.length > 0,
      sensitiveColumns: checked.sensitiveColumns,
      includesPreview: checked.includesPreview,
      limit: checked.limit,
      aggregated: checked.aggregated,
    };
  } catch (error) {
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
