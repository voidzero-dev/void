/**
 * `void project reports`: custom Tier 2 reports on a Void platform. Every
 * string from the platform (names, SQL, cells, notes, errors) goes through
 * cleanLine or cleanBlock before it reaches the terminal.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'pathslash';
import { PlatformApiError } from './client.ts';
import type { PlatformClient } from './client.ts';
import { cleanBlock, cleanLine, formatRelativeTime } from './output.ts';
import type { ProjectReportsArgs } from './project-reports-args.ts';
import { print, resolveTarget } from './project-security.ts';
import type {
  ReportCell,
  ReportRunBody,
  ReportRunSummary,
  ReportSqlError,
  ReportSummary,
  ReportUsage,
} from './reports-api-types.ts';
import { displayWidth, fit, tableRow } from './text-width.ts';

const CELL_WIDTH = 48;
/** Rows a terminal table shows; export gives all of them. */
const TABLE_ROWS = 50;
/** The platform takes at most 8 KiB of SQL. */
const MAX_SQL_BYTES = 8 * 1024;

function cellText(cell: ReportCell): string {
  if (cell === null) {
    return '-';
  }
  if (typeof cell === 'number') {
    return Number.isInteger(cell) ? cell.toLocaleString('en-US') : String(cell);
  }
  return cleanLine(cell);
}

/** A plain table: one header row, cells cut to 48 columns, numbers on the right. */
export function resultTable(
  columns: ReadonlyArray<{ name: string; type: string }>,
  rows: ReadonlyArray<ReadonlyArray<ReportCell>>,
  limit: number = TABLE_ROWS,
): Array<string> {
  if (columns.length === 0) {
    return ['(no columns)'];
  }
  const shown = rows
    .slice(0, limit)
    .map((row) => columns.map((_, index) => fit(cellText(row[index] ?? null), CELL_WIDTH)));
  const header = columns.map((column) => fit(cleanLine(column.name), CELL_WIDTH));
  const widths = header.map((text, index) =>
    Math.max(displayWidth(text), ...shown.map((row) => displayWidth(row[index]))),
  );
  const line = (cells: ReadonlyArray<string>) =>
    tableRow(cells, widths, (index) => columns[index].type === 'number');
  const lines = [line(header), ...shown.map(line)];
  if (rows.length === 0) {
    lines.push('(no rows)');
  } else if (rows.length > limit) {
    lines.push(`… ${rows.length - limit} more rows. Use \`export\` for all of them.`);
  }
  return lines;
}

function stateText(report: ReportSummary): string {
  if (report.state === 'paused' && report.pausedReason) {
    const why =
      report.pausedReason === 'over_cap'
        ? 'over the plan limits'
        : report.pausedReason === 'failing'
          ? 'failed 5 times in a row'
          : `by ${report.pausedReason === 'admin' ? 'an administrator' : 'the owner'}`;
    return `paused (${why})`;
  }
  return report.state;
}

function runText(run: ReportRunSummary | null): string {
  if (!run) {
    return '-';
  }
  const when = formatRelativeTime(run.finishedAt ?? run.startedAt);
  if (run.hidden === 'not_recorded') {
    return `${when}, not shown (minimal logs)`;
  }
  return run.status === 'ok' || run.status === 'truncated'
    ? `${when}, ${run.rows.toLocaleString('en-US')} rows${run.truncated ? ' (cut)' : ''}`
    : `${when}, ${run.status}`;
}

/** "left 9/10", or "no limit" when the platform administrator set none (0). */
function leftText(left: number | null, limit: number): string {
  return left === null || limit === 0 ? 'no limit' : `left ${left}/${limit}`;
}

function usageLine(usage: ReportUsage): string {
  const reports = usage.reports === 0 ? 'no report limit' : `${usage.reports} reports`;
  const runs =
    usage.runsPerDay === 0
      ? 'no limit on runs a day'
      : `${usage.runsPerDay.toLocaleString('en-US')} runs a day`;
  return cleanLine(
    `Plan ${usage.plan}: ${reports} at ${usage.tiers.join(', ')} · ${runs} · previews ${leftText(usage.previewsLeft, usage.previewsPerHour)} this hour · submits ${leftText(usage.submitsLeft, usage.submitsPerHour)}`,
  );
}

function sqlErrorLines(file: string, errors: ReadonlyArray<ReportSqlError>): Array<string> {
  return errors.map(
    (error) => `${cleanLine(file)}:${error.line}:${error.column}: ${cleanLine(error.message)}`,
  );
}

/** The `errors` of a 422 compile refusal, or null. */
function compileErrors(error: unknown): Array<ReportSqlError> | null {
  if (!(error instanceof PlatformApiError) || error.status !== 422) {
    return null;
  }
  try {
    const body = JSON.parse(error.body) as { errors?: unknown };
    if (!Array.isArray(body.errors)) {
      return null;
    }
    return body.errors.filter(
      (entry: Partial<ReportSqlError> | null): entry is ReportSqlError =>
        typeof entry?.message === 'string' &&
        typeof entry.line === 'number' &&
        typeof entry.column === 'number',
    );
  } catch {
    return null;
  }
}

function readSqlFile(root: string, file: string): string {
  const path = resolve(root, file);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new Error(`project: Cannot read ${file}.`);
  }
  if (text.trim() === '') {
    throw new Error(`project: ${file} is empty.`);
  }
  if (new TextEncoder().encode(text).length > MAX_SQL_BYTES) {
    throw new Error(`project: ${file} is larger than 8 KiB, the most a report may hold.`);
  }
  return text;
}

async function findByName(
  client: PlatformClient,
  projectId: string,
  name: string,
): Promise<ReportSummary> {
  const { reports } = await client.listReports(projectId);
  const report = reports.find((entry) => entry.name === name);
  if (!report) {
    throw new Error(
      `project: No report named ${cleanLine(name)}. Run \`void project reports\` to list them.`,
    );
  }
  return report;
}

/** Saves through `save`; a compile refusal prints every error with its line and column. */
async function saveWith<T>(file: string, save: () => Promise<T>): Promise<T> {
  try {
    return await save();
  } catch (error) {
    const errors = compileErrors(error);
    if (errors && errors.length > 0) {
      throw new Error(
        ['project: The report SQL does not compile:', ...sqlErrorLines(file, errors)].join('\n'),
        { cause: error },
      );
    }
    throw error;
  }
}

function runLines(body: ReportRunBody): Array<string> {
  const { run } = body;
  const head = `${cleanLine(body.report.name)} · ${run.kind} · ${run.window.from} to ${run.window.to}`;
  if (run.hidden === 'not_recorded' || body.message) {
    return [head, cleanLine(body.message ?? 'Not recorded on this platform.')];
  }
  if (run.status === 'failed' || run.status === 'skipped') {
    return [head, `${run.status}: ${cleanLine(run.error ?? 'no detail')}`];
  }
  const notes: Array<string> = [];
  if (run.estimated) {
    notes.push('Numbers are estimates: Analytics Engine samples busy traffic.');
  }
  if (run.truncated) {
    notes.push('The result was cut to fit the 1 MiB stored result.');
  }
  return [
    head,
    '',
    ...resultTable(body.columns, body.rows),
    ...(notes.length ? ['', ...notes] : []),
  ];
}

export async function runProjectReportsCommand(
  root: string,
  args: ProjectReportsArgs,
): Promise<void> {
  const { client, projectId, slug } = await resolveTarget(root, args);

  if (args.action === '' || args.action === 'list') {
    const body = await client.listReports(projectId);
    const rows = body.reports.map((report) => [
      cleanLine(report.name),
      stateText(report),
      report.tier ? `${report.tier} / ${report.window ?? '-'}` : '-',
      runText(report.lastRun),
      report.nextRunAt && report.state === 'active'
        ? formatRelativeTimeAhead(report.nextRunAt)
        : '-',
    ]);
    const lines =
      rows.length === 0
        ? [
            `No custom reports in ${cleanLine(slug)}.`,
            'Create one: void project reports create <name> --file query.sql',
            'Built-in reports: void project analytics --report <name>',
          ]
        : resultTable(
            ['Report', 'State', 'Every / window', 'Last result', 'Next run'].map((name) => ({
              name,
              type: 'string',
            })),
            rows,
            Number.POSITIVE_INFINITY,
          );
    print(args, body, [...lines, '', usageLine(body.usage)]);
    return;
  }

  if (args.action === 'check') {
    const sql = readSqlFile(root, args.file);
    const body = await client.checkReport(projectId, {
      sql,
      ...(args.window ? { window: args.window } : {}),
    });
    // SQL that does not compile fails the command in either output format.
    if (!body.ok) {
      process.exitCode = 1;
    }
    if (args.json) {
      print(args, body, []);
    } else if (body.ok) {
      const lines = [
        `${cleanLine(args.file)} compiles.`,
        `Columns: ${body.columns.map((column) => `${cleanLine(column.name)} (${cleanLine(column.type)})`).join(', ')}`,
      ];
      if (body.sensitiveColumns.length > 0) {
        lines.push(
          `Reads ${body.sensitiveColumns.map(cleanLine).join(', ')}: hidden when the platform keeps minimal logs.`,
        );
      }
      if (body.estimated) {
        lines.push('Grouped numbers are estimates: Analytics Engine samples busy traffic.');
      }
      print(args, body, lines);
    } else {
      print(args, body, [
        'The report SQL does not compile:',
        ...sqlErrorLines(args.file, body.errors),
      ]);
    }
    return;
  }

  if (args.action === 'create') {
    const sql = readSqlFile(root, args.file);
    const body = await saveWith(args.file, () =>
      client.createReport(projectId, {
        name: args.name,
        sql,
        ...(args.tier ? { tier: args.tier } : {}),
        ...(args.window ? { window: args.window } : {}),
      }),
    );
    print(args, body, [
      `Saved ${cleanLine(body.report.name)} as a draft.`,
      `Next: void project reports preview ${cleanLine(body.report.name)}, then submit.`,
    ]);
    return;
  }

  if (!('name' in args)) {
    return;
  }
  const report = await findByName(client, projectId, args.name);

  switch (args.action) {
    case 'show': {
      const detail = await client.getReport(projectId, report.id);
      const revision = detail.currentRevision;
      const lines = [
        `${cleanLine(report.name)} · ${stateText(detail.report)}`,
        detail.report.tier
          ? `Runs every ${detail.report.tier} over the last ${detail.report.window ?? '-'}, up to ${detail.report.rowCap ?? '-'} rows`
          : 'Not approved yet.',
      ];
      if (revision) {
        lines.push(`Asked for: every ${revision.tier} over ${revision.window}`);
        if (revision.estimate) {
          const rows = revision.estimate.storedRows;
          lines.push(
            `Estimate: ${revision.estimate.runsPerDay} runs a day${rows === null ? '' : `, ${rows.toLocaleString('en-US')} stored rows in the window`}${revision.estimate.error ? ` (${cleanLine(revision.estimate.error)})` : ''}`,
          );
        }
        if (revision.decision === 'rejected' && revision.note) {
          lines.push(`Rejected: ${cleanLine(revision.note)}`);
        }
        lines.push('', cleanBlock(revision.sql).trimEnd());
      }
      let latest: ReportRunBody | null = null;
      try {
        latest = await client.getReportRun(projectId, report.id, 'latest');
      } catch (error) {
        if (!(error instanceof PlatformApiError && error.status === 404)) {
          throw error;
        }
      }
      lines.push('', ...(latest ? runLines(latest) : ['No result in the last 91 days.']));
      print(args, { ...detail, latest }, lines);
      return;
    }
    case 'edit': {
      const sql = args.file ? readSqlFile(root, args.file) : undefined;
      const body = await saveWith(args.file ?? args.name, () =>
        client.updateReport(projectId, report.id, {
          ...(sql === undefined ? {} : { sql }),
          ...(args.tier ? { tier: args.tier } : {}),
          ...(args.window ? { window: args.window } : {}),
          ...(args.rename ? { name: args.rename } : {}),
        }),
      );
      print(args, body, [
        body.revision
          ? `Saved a new draft of ${cleanLine(body.report.name)}. Submit it to run it; the approved version keeps running until then.`
          : `Renamed to ${cleanLine(body.report.name)}.`,
      ]);
      return;
    }
    case 'preview': {
      const body = await client.previewReport(
        projectId,
        report.id,
        args.window ? { window: args.window } : {},
      );
      print(args, body, [
        ...runLines(body),
        '',
        body.reused
          ? `Reused the preview made ${formatRelativeTime(body.run.startedAt)}: no new read, not counted toward the hourly limit.`
          : 'A preview reads at most 100 rows and counts toward the hourly limit.',
      ]);
      return;
    }
    case 'submit': {
      const body = await client.changeReport(projectId, report.id, 'submit');
      print(args, body, [
        `Submitted ${cleanLine(body.report.name)}.`,
        'The platform estimates its cost within about 5 minutes, then starts it or asks an administrator to approve it.',
      ]);
      return;
    }
    case 'pause':
    case 'resume': {
      const body = await client.changeReport(projectId, report.id, args.action);
      print(args, body, [`${cleanLine(body.report.name)} is ${stateText(body.report)}.`]);
      return;
    }
    case 'delete': {
      if (!args.yes) {
        throw new Error(
          `project: Deleting ${cleanLine(report.name)} removes its SQL and every stored result. Add --yes to delete it.`,
        );
      }
      const body = await client.deleteReport(projectId, report.id);
      print(args, body, [`Deleted ${cleanLine(report.name)}.`]);
      return;
    }
    case 'export': {
      const text = await client.exportReportRun(
        projectId,
        report.id,
        args.run ?? 'latest',
        args.format,
      );
      if (args.out) {
        writeFileSync(resolve(root, args.out), text);
        console.log(`Wrote ${cleanLine(args.out)}.`);
      } else if (process.stdout.isTTY) {
        // A terminal gets no escape sequences from the cells; a pipe gets the file as is.
        process.stdout.write(cleanBlock(text));
      } else {
        process.stdout.write(text);
      }
      return;
    }
  }
}

function formatRelativeTimeAhead(iso: string): string {
  const diff = Date.parse(iso) - Date.now();
  if (!Number.isFinite(diff) || diff <= 60_000) {
    return 'soon';
  }
  const minutes = Math.round(diff / 60_000);
  return minutes < 120 ? `in ${minutes} min` : `in ${Math.round(minutes / 60)} h`;
}
