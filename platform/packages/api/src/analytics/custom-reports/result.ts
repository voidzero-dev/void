import { INSIGHT_TIER_MINUTES } from '../insights/capacity.ts';
import type { InsightTier } from '../insights/capacity.ts';
import { MINUTE_MS, TICK_MS } from '../insights/plan.ts';
/**
 * Tier 2 results: Analytics Engine rows → stored snapshots, CSV and JSON
 * exports, and the hash-offset run schedule.
 */
import { CACHE_STATUS_NAMES, CONTENT_CLASS_NAMES } from '../report-sql/index.ts';
import type { ReportColumnInfo } from '../report-sql/index.ts';

/** The type of a result column as the API shows it; `content` and `cache` come back as names. */
export type ReportResultType = 'string' | 'number' | 'bool' | 'time';
export type ReportResultColumn = { name: string; type: ReportResultType };
export type ReportResultCell = string | number | boolean | null;
export type ReportSnapshot = {
  columns: Array<ReportResultColumn>;
  rows: Array<Array<ReportResultCell>>;
};

/** A stored snapshot is at most 1 MiB of JSON; rows are trimmed from the end. */
export const SNAPSHOT_MAX_BYTES = 1024 * 1024;

const encoder = new TextEncoder();

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

export function resultColumns(columns: ReadonlyArray<ReportColumnInfo>): Array<ReportResultColumn> {
  return columns.map((column) => ({
    name: column.name,
    type:
      column.type === 'number' || column.type === 'bool' || column.type === 'time'
        ? column.type
        : 'string',
  }));
}

function numberOf(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function cellOf(column: ReportColumnInfo, value: unknown): ReportResultCell {
  if (value === null || value === undefined) {
    return null;
  }
  switch (column.type) {
    case 'number':
      return numberOf(value);
    case 'bool': {
      const parsed = typeof value === 'boolean' ? (value ? 1 : 0) : numberOf(value);
      return parsed === null ? null : parsed > 0;
    }
    case 'content':
    case 'cache': {
      const names = column.type === 'content' ? CONTENT_CLASS_NAMES : CACHE_STATUS_NAMES;
      const code = numberOf(value);
      return code !== null && Number.isInteger(code) && code >= 0 && code < names.length
        ? names[code]
        : String(value);
    }
    default:
      return typeof value === 'string' ? value : String(value);
  }
}

export type SnapshotResult = Readonly<{
  snapshot: ReportSnapshot;
  /** Rows were dropped from the end to fit `maxBytes`. */
  truncated: boolean;
  bytes: number;
}>;

/**
 * Turns Analytics Engine rows (keyed `c1`…`cN`) into a snapshot: coded
 * columns become names, numbers become numbers. Keeps whole rows while the
 * JSON stays within `maxBytes`.
 */
export function buildSnapshot(
  columns: ReadonlyArray<ReportColumnInfo>,
  data: ReadonlyArray<unknown>,
  maxBytes = SNAPSHOT_MAX_BYTES,
): SnapshotResult {
  const shown = resultColumns(columns);
  const head = `{"columns":${JSON.stringify(shown)},"rows":[`;
  let bytes = byteLength(head) + 2;
  const rows: Array<Array<ReportResultCell>> = [];
  let truncated = false;
  for (const entry of data) {
    const record =
      entry !== null && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
    const row = columns.map((column) => cellOf(column, record[column.alias]));
    const size = byteLength(JSON.stringify(row)) + (rows.length > 0 ? 1 : 0);
    if (bytes + size > maxBytes) {
      truncated = true;
      break;
    }
    bytes += size;
    rows.push(row);
  }
  return { snapshot: { columns: shown, rows }, truncated, bytes };
}

/** Reads a stored `result` back; anything malformed reads as no result. */
export function readSnapshot(value: unknown): ReportSnapshot | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const { columns, rows } = value as { columns?: unknown; rows?: unknown };
  if (!Array.isArray(columns) || !Array.isArray(rows)) {
    return null;
  }
  return {
    columns: columns as Array<ReportResultColumn>,
    rows: rows as Array<Array<ReportResultCell>>,
  };
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/** Characters a spreadsheet may read as the start of a formula. */
function startsLikeFormula(text: string): boolean {
  const first = text.charAt(0);
  return (
    first === '=' ||
    first === '+' ||
    first === '-' ||
    first === '@' ||
    first === '\t' ||
    first === '\r'
  );
}

function csvField(text: string): string {
  let quote = false;
  for (const char of text) {
    if (char === ',' || char === '"' || char === '\n' || char === '\r') {
      quote = true;
      break;
    }
  }
  return quote ? `"${text.replaceAll('"', '""')}"` : text;
}

/**
 * RFC 4180 CSV with a header row and CRLF line ends. Only string cells (by
 * column type) that start with `=`, `+`, `-`, `@`, tab or CR get a `'`
 * prefix, so a spreadsheet shows them as text; numbers stay as they are.
 */
export function snapshotCsv(snapshot: ReportSnapshot): string {
  const lines = [
    snapshot.columns
      .map((column) => csvField(startsLikeFormula(column.name) ? `'${column.name}` : column.name))
      .join(','),
  ];
  for (const row of snapshot.rows) {
    lines.push(
      snapshot.columns
        .map((column, index) => {
          const cell = row[index];
          if (cell === null || cell === undefined) {
            return '';
          }
          const text = String(cell);
          const guarded =
            column.type === 'string' && typeof cell === 'string' && startsLikeFormula(text)
              ? `'${text}`
              : text;
          return csvField(guarded);
        })
        .join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

/** `name.csv` / `name.json` for Content-Disposition: letters, digits, `-` and `_` only. */
export function exportFileName(reportName: string, extension: 'csv' | 'json'): string {
  let safe = '';
  for (const char of reportName) {
    const code = char.charCodeAt(0);
    const ok =
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      char === '-' ||
      char === '_';
    safe += ok ? char : '-';
  }
  return `${safe.slice(0, 80) || 'report'}.${extension}`;
}

// ---------------------------------------------------------------------------
// Schedule
// ---------------------------------------------------------------------------

/** FNV-1a, 32 bit. */
function hash(text: string): number {
  let value = 0x81_1c_9d_c5;
  for (let index = 0; index < text.length; index++) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 0x01_00_01_93) >>> 0;
  }
  return value;
}

/** A report's fixed offset inside its tier period, on a 5-minute boundary. */
export function runOffsetMs(reportId: string, tier: InsightTier): number {
  const period = INSIGHT_TIER_MINUTES[tier] * MINUTE_MS;
  const slots = Math.max(1, Math.floor(period / TICK_MS));
  return (hash(reportId) % slots) * TICK_MS;
}

/**
 * The first run time after `after`: `k × period + offset`. The offset spreads
 * reports of one tier over the period, so they do not all run at :00.
 */
export function nextRunAt(reportId: string, tier: InsightTier, after: number): number {
  const period = INSIGHT_TIER_MINUTES[tier] * MINUTE_MS;
  const offset = runOffsetMs(reportId, tier);
  let at = Math.floor((after - offset) / period) * period + offset;
  while (at <= after) {
    at += period;
  }
  return at;
}

export function tierPeriodMs(tier: InsightTier): number {
  return INSIGHT_TIER_MINUTES[tier] * MINUTE_MS;
}
