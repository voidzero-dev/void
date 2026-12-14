import { VISIT_RANGES } from '@void/edge/visit-analytics';
import type {
  ProjectAnalyticsBody,
  ProjectAnalyticsBreakdownBody,
  VisitTraffic,
} from './analytics-api-types.ts';
import type { CloudflareAnalyticsBody, CloudflareBreakdownBody } from './analytics-cloudflare.ts';
import { freshnessLine, reportLines } from './analytics-reports.ts';
import { aboutMinutes } from './client.ts';
import type { CloudflareOperationRunner } from './cloudflare-operations.ts';
import { cleanLine, dim, printSuccess } from './output.ts';
import type { ProjectAnalyticsArgs } from './project-args.ts';
import { resolveTarget } from './project-security.ts';
import { readDeploymentPlatform } from './project.ts';
import { displayWidth, fit, padEnd } from './text-width.ts';

/** Space between side-by-side tables. */
const TABLE_GAP = 3;
/** Longest label a side-by-side table shows before it is cut with "…". */
const SIDE_LABEL_MAX = 32;
/** Narrowest label a stacked table cuts to, whatever the terminal width. */
const STACKED_LABEL_MIN = 12;
const SPARK_BARS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];

export async function runAnalyticsCommand(
  root: string,
  args: ProjectAnalyticsArgs,
  deps: CloudflareAnalyticsDeps = {},
): Promise<void> {
  const platform = readDeploymentPlatform(root);
  if (platform === 'cloudflare') {
    return runCloudflareAnalytics(root, args, deps);
  }
  if (platform === 'none') {
    throw new Error('project: Deployment is disabled. Run `void init` to choose a platform.');
  }
  return runHostedAnalytics(root, args);
}

/** Test seams for a direct Cloudflare deploy. */
export interface CloudflareAnalyticsDeps {
  runner?: CloudflareOperationRunner;
  fetchImpl?: typeof fetch;
  readBearer?: () => Promise<string | null>;
  now?: () => Date;
}

/** A direct Cloudflare deploy has no Void platform to ask; its numbers live in the Cloudflare zone. */
async function runCloudflareAnalytics(
  root: string,
  args: ProjectAnalyticsArgs,
  deps: CloudflareAnalyticsDeps,
): Promise<void> {
  if (args.action !== 'show') {
    throw new Error(
      'project: No switch for direct Cloudflare deploys: Cloudflare zone analytics are always on.',
    );
  }
  if (args.projectSlug) {
    throw new Error('project: --project is not used with direct Cloudflare deploys.');
  }
  if (args.report !== null) {
    throw new Error(
      'project: Insights reports need a Void platform. For a direct Cloudflare deploy, open your zone in the Cloudflare dashboard (Analytics & Logs), or run `void project analytics` without --report for zone page loads.',
    );
  }
  const { range } = args;
  const { isCloudflareAnalyticsRange, readCloudflareAnalytics, readCloudflareBreakdown } =
    await import('./analytics-cloudflare.ts');
  if (!isCloudflareAnalyticsRange(range)) {
    throw new Error(
      `project: --range ${range} is not available for direct Cloudflare deploys: Cloudflare keeps 31 days of zone analytics. Use 24h, 7d or 30d.`,
    );
  }
  const { resolveCloudflareOperationContext } = await import('./cloudflare-operations.ts');
  const { readWranglerCustomDomains, readWranglerZoneRouteHosts } = await import('./wrangler.ts');
  const context = resolveCloudflareOperationContext(root, deps.runner);
  const routes = readWranglerZoneRouteHosts(root);
  const input = {
    ...context,
    customDomains: [
      ...readWranglerCustomDomains(root).domains.map((domain) => domain.pattern),
      ...routes.customDomains,
    ],
    routeHosts: routes.hosts,
    partialRoutes: routes.partial,
    wildcardRoutes: routes.wildcards,
    range,
    host: args.host,
    path: args.path,
    traffic: args.traffic,
    fetchImpl: deps.fetchImpl,
    now: deps.now?.() ?? new Date(),
    readBearer: deps.readBearer,
  };
  const columns = process.stdout.columns || 80;
  if (args.by.length > 0) {
    const breakdown = await readCloudflareBreakdown({ ...input, by: args.by, limit: args.limit });
    if (args.json) {
      console.log(JSON.stringify(breakdown));
      return;
    }
    console.log(['', ...cloudflareBreakdownLines(breakdown, { columns }), ''].join('\n'));
    return;
  }
  const body = await readCloudflareAnalytics(input);
  if (args.json) {
    console.log(JSON.stringify(body));
    return;
  }
  const lines = cloudflareAnalyticsLines(body, { columns });
  console.log(['', ...lines, ''].join('\n'));
}

/** The terminal view of zone analytics: the hosted layout, marked as page loads only. */
export function cloudflareAnalyticsLines(
  body: CloudflareAnalyticsBody,
  options: { columns: number },
): Array<string> {
  const lines = analyticsLines(toRenderBody(body), { ...options, source: 'cloudflare' });
  lines.push(...skippedLines(body));
  if (body.bots.uncheckedViews > 0) {
    lines.push(
      dim(
        `Note: ≈${number(body.bots.uncheckedViews)} page loads from less common user agents were not checked for bots and count as human.`,
      ),
    );
  }
  lines.push(zoneHostNote());
  return lines;
}

/** `--by` for a direct Cloudflare deploy: the hosted table, marked as page loads only. */
export function cloudflareBreakdownLines(
  body: CloudflareBreakdownBody,
  options: { columns: number },
): Array<string> {
  const render: ProjectAnalyticsBreakdownBody = {
    projectId: body.workerName,
    range: body.range,
    from: body.from,
    to: body.to,
    by: body.by,
    limit: body.limit,
    estimated: true,
    enabled: true,
    pathsHidden: false,
    hosts: body.hosts,
    filter: body.filter,
    rows: body.rows,
  };
  return [
    ...breakdownLines(render, { ...options, source: 'cloudflare' }),
    ...skippedLines(body),
    ...(body.partial ? [dim(MERGED_ZONES_NOTE)] : []),
    zoneHostNote(),
  ];
}

// Each zone sends its top 1,000 rows (`MERGE_TOP_LIMIT` in analytics-cloudflare.ts).
const MERGED_ZONES_NOTE =
  "Note: counts merge each domain's top 1,000; a path or user agent outside one domain's top 1,000 may be missing or undercounted.";

function skippedLines(body: { skipped: ReadonlyArray<{ host: string; reason: string }> }) {
  return body.skipped.map((entry) =>
    dim(`Skipped ${cleanLine(entry.host)}: ${cleanLine(entry.reason)}.`),
  );
}

// Zone analytics filter by host. A more specific route on the same host can send some paths
// to another Worker (or to none), and the zone still counts them here.
function zoneHostNote(): string {
  return dim(
    'Note: counts every page load on these hosts, also paths another Worker serves; numbers are not comparable with Void hosting.',
  );
}

/** The hosted renderer's shape for a native body: no referrers, no client navigations. */
function toRenderBody(body: CloudflareAnalyticsBody): ProjectAnalyticsBody {
  return {
    projectId: body.workerName,
    range: body.range,
    from: body.from,
    to: body.to,
    bucketSeconds: body.bucketSeconds,
    estimated: true,
    enabled: true,
    pathsHidden: false,
    hosts: body.hosts,
    filter: body.filter,
    totals: { ...body.totals, documentViews: body.totals.views, navViews: 0 },
    series: body.series.map((point) => ({ ...point, botViews: 0 })),
    bots: { labels: body.bots.labels, series: [] },
    topPages: body.topPages,
    referrers: null,
    countries: body.countries,
    devices: body.devices,
    browsers: body.browsers,
  };
}

async function runHostedAnalytics(root: string, args: ProjectAnalyticsArgs): Promise<void> {
  const { client, projectId, slug } = await resolveTarget(root, args);
  if (args.action !== 'show') {
    const result = await client.setProjectAnalytics(projectId, args.action === 'on');
    if (args.json) {
      console.log(JSON.stringify(result));
      return;
    }
    printSuccess(settingMessage(cleanLine(slug), result.enabled));
    return;
  }
  const { range, host, path, traffic } = args;
  const columns = process.stdout.columns || 80;
  if (args.report !== null) {
    const report = await client.getProjectAnalyticsReport(projectId, {
      range,
      host,
      traffic,
      report: args.report,
    });
    if (args.json) {
      console.log(JSON.stringify(report));
      return;
    }
    console.log(['', ...reportLines(report, { columns }), ''].join('\n'));
    return;
  }
  if (args.by.length > 0) {
    const breakdown = await client.getProjectAnalyticsBreakdown(projectId, {
      range,
      host,
      path,
      traffic,
      by: args.by,
      limit: args.limit,
    });
    if (args.json) {
      console.log(JSON.stringify(breakdown));
      return;
    }
    console.log(['', ...breakdownLines(breakdown, { columns }), ''].join('\n'));
    return;
  }
  const body = await client.getProjectAnalytics(projectId, { range, host, path, traffic });
  if (args.json) {
    console.log(JSON.stringify(body));
    return;
  }
  const lines = analyticsLines(body, { columns });
  console.log(['', ...lines, ''].join('\n'));
}

function settingMessage(slug: string, enabled: boolean): string {
  return enabled
    ? `Analytics is on for ${slug}. New page views show up within a couple of minutes.`
    : `Analytics is off for ${slug}. Old data stays about 90 days.`;
}

const number = (value: number) => Math.round(value).toLocaleString('en-US');

/**
 * The terminal view of one analytics reply. Every string a visitor can set goes through
 * `cleanLine`. `source: 'cloudflare'` marks zone data: every count is an estimate, and
 * `--traffic` can drop only the bots Cloudflare verified from the lists.
 */
export function analyticsLines(
  body: ProjectAnalyticsBody,
  options: { columns: number; source?: 'void' | 'cloudflare'; now?: Date },
): Array<string> {
  const columns = Math.max(options.columns, 20);
  const zone = options.source === 'cloudflare';
  const lines = statusLines(body, options.now);
  // Bodies from the Insights rollups say how fresh they are; the live --path read does not.
  const freshness = zone ? null : freshnessLine(body, options.now);
  if (freshness) {
    lines.push(freshness);
  }
  if (body.pathsHidden) {
    lines.push(dim('This platform does not record page paths or referrers.'));
  }

  const scope = scopeText(body);
  const { totals } = body;
  const approx = body.estimated ? '≈' : '';
  const split = zone
    ? `human ${approx}${number(totals.humanViews)}   AI & bots ${approx}${number(totals.botViews)}   (Cloudflare zone data, page loads only)`
    : `human ${number(totals.humanViews)}   AI & bots ${number(totals.botViews)}`;
  lines.push(`Views (${scope})  ${approx}${number(totals.views)}   ${split}`);
  if (totals.views === 0) {
    lines.push(`No page views in the ${VISIT_RANGES[body.range].label.toLowerCase()}.`);
    return lines;
  }
  lines.push(
    sparkline(
      body.series.map((point) => point.views),
      columns - 1,
    ),
  );

  const traffic = trafficNote(body.filter.traffic, zone, 'lists');
  if (traffic) {
    lines.push(traffic);
  }
  const tables: Array<Table> = [];
  if (body.topPages !== null) {
    tables.push(table('Top pages', body.topPages, (row) => row.path || '/'));
  }
  if (body.referrers !== null) {
    tables.push(table('Referrers', body.referrers, (row) => row.host || '(direct)'));
  }
  tables.push(table('Countries', body.countries, (row) => row.code || '(unknown)'));
  lines.push(
    ...tableLines(tables, columns),
    ...inlineList(
      'Devices',
      body.devices.map((row) => [row.device || 'unknown', row.views]),
      columns,
    ),
    ...inlineList(
      'Browsers',
      body.browsers.map((row) => [row.browser || 'Other', row.views]),
      columns,
    ),
    ...inlineList(
      'AI & bots',
      body.bots.labels.map((label) => [label.key === 'other' ? 'other' : label.name, label.views]),
      columns,
    ),
  );
  return lines;
}

/** Shown when a `--by` user agent is empty: an older view or a request without the header. */
const AGENT_NOT_RECORDED = '(not recorded)';

/**
 * The terminal view of `--by`: one row per path, user agent, or pair, most viewed first.
 * Visitor strings go through `cleanLine` and are cut to fit `columns`.
 */
export function breakdownLines(
  body: ProjectAnalyticsBreakdownBody,
  options: { columns: number; source?: 'void' | 'cloudflare'; now?: Date },
): Array<string> {
  const columns = Math.max(options.columns, 20);
  const zone = options.source === 'cloudflare';
  const lines = statusLines(body, options.now);
  if (body.pathsHidden) {
    lines.push(dim('This platform does not record page paths or user agents.'));
  }
  const what = body.by.map((column) => (column === 'path' ? 'path' : 'user agent')).join(' and ');
  const source = zone ? '   (Cloudflare zone data, page loads only)' : '';
  lines.push(`Views by ${what} (${scopeText(body)})${source}`);
  if (body.rows === null) {
    return lines;
  }
  if (body.rows.length === 0) {
    lines.push(`No page views in the ${VISIT_RANGES[body.range].label.toLowerCase()}.`);
    return lines;
  }
  const traffic = trafficNote(body.filter.traffic, zone, 'table');
  if (traffic) {
    lines.push(traffic);
  }

  const approx = body.estimated ? '≈' : '';
  const byPath = body.by.includes('path');
  const byAgent = body.by.includes('userAgent');
  // A native row with no user agent had no header; a hosted one predates stored user agents.
  const noAgent = zone ? '(none)' : AGENT_NOT_RECORDED;
  const rows = body.rows.map((row) => ({
    views: `${approx}${number(row.views)}`,
    path: cleanLine(row.path) || '(not recorded)',
    agent: cleanLine(row.userAgent) || noAgent,
  }));
  const viewsWidth = Math.max('Views'.length, ...rows.map((row) => row.views.length));
  const room = columns - viewsWidth - 2;
  let pathWidth = Math.max(STACKED_LABEL_MIN, room);
  let agentWidth = pathWidth;
  if (byPath && byAgent) {
    // The path keeps what the user agents do not need, and at most half goes to them.
    const usable = Math.max(2 * STACKED_LABEL_MIN, room - 2);
    const agentNeeds = Math.min(
      widest(
        'User agent',
        rows.map((row) => row.agent),
      ),
      Math.ceil(usable / 2),
    );
    pathWidth = Math.min(
      widest(
        'Path',
        rows.map((row) => row.path),
      ),
      Math.max(STACKED_LABEL_MIN, usable - agentNeeds),
    );
    agentWidth = Math.max(STACKED_LABEL_MIN, usable - pathWidth);
  }
  const cells = (views: string, path: string, agent: string) => {
    const parts = [views.padStart(viewsWidth)];
    if (byPath) {
      parts.push(byAgent ? padEnd(fit(path, pathWidth), pathWidth) : fit(path, pathWidth));
    }
    if (byAgent) {
      parts.push(fit(agent, agentWidth));
    }
    return parts.join('  ').trimEnd();
  };
  lines.push(cells('Views', 'Path', 'User agent'));
  for (const row of rows) {
    lines.push(cells(row.views, row.path, row.agent));
  }
  if (byAgent && !zone && body.rows.some((row) => !row.userAgent)) {
    lines.push(
      dim(
        `${AGENT_NOT_RECORDED}: no user agent was stored, as for views from before the platform kept them.`,
      ),
    );
  }
  if (body.truncated) {
    lines.push(
      dim(
        `Showing the top ${number(body.rows.length)}: more rows did not fit in one response. Use --path or --host to narrow it.`,
      ),
    );
  } else if (body.rows.length >= body.limit) {
    lines.push(dim(`Showing the top ${number(body.limit)}. Use --limit to change it.`));
  }
  return lines;
}

/** Columns of the widest of a column title and its values. */
function widest(title: string, values: ReadonlyArray<string>): number {
  return Math.max(displayWidth(title), ...values.map((value) => displayWidth(value)));
}

/** Busy, setting-pending and analytics-off notes, shared by both views. */
function statusLines(
  body: Pick<ProjectAnalyticsBody, 'stale' | 'settingPending' | 'enabled'>,
  now: Date | undefined,
): Array<string> {
  const lines: Array<string> = [];
  if (body.stale) {
    const age = formatAge(body.stale.cachedAt, (now ?? new Date()).getTime());
    lines.push(
      dim(
        `Showing data from ${age} because the platform is busy. Run again in ${aboutMinutes(body.stale.retryAfterSeconds)} for fresh numbers.`,
      ),
    );
  }
  if (body.settingPending) {
    lines.push(
      dim(
        'The last change to the analytics setting did not finish, so new page views are not recorded. Run `void project analytics on` again to fix it.',
      ),
    );
  } else if (!body.enabled) {
    lines.push(
      dim(
        'Analytics is off for this project. Older page views still show. Run `void project analytics on` to collect new ones.',
      ),
    );
  }
  return lines;
}

/** `7d, all hosts`, with the host and path filters when set. */
function scopeText(body: Pick<ProjectAnalyticsBody, 'range' | 'filter'>): string {
  const scope = [
    cleanLine(body.range),
    body.filter.host === null ? 'all hosts' : cleanLine(body.filter.host),
  ];
  if (body.filter.path !== null) {
    scope.push(cleanLine(body.filter.path));
  }
  return scope.join(', ');
}

/** What `--traffic` leaves in the lists or table; nothing for the default `human` on Void. */
function trafficNote(traffic: VisitTraffic, zone: boolean, what: 'lists' | 'table'): string {
  const [subject, count, leave] =
    what === 'lists'
      ? ['The lists below', 'count', 'leave out']
      : ['The table below', 'counts', 'leaves out'];
  if (zone && traffic !== 'all') {
    return dim(
      traffic === 'bots'
        ? `${subject} ${count} bots Cloudflare verified only.`
        : `${subject} ${leave} bots Cloudflare verified; other bots can still show.`,
    );
  }
  if (traffic !== 'human') {
    return dim(
      traffic === 'bots'
        ? `${subject} ${count} AI & bots only.`
        : `${subject} ${count} humans and AI & bots.`,
    );
  }
  return '';
}

/** "less than a minute ago", "N minutes ago" or "N hours ago". */
export function formatAge(cachedAt: string, now: number): string {
  const seconds = Math.max(0, (now - Date.parse(cachedAt)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 60) {
    return 'less than a minute ago';
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`;
  }
  const hours = Math.floor(minutes / 60);
  return hours === 1 ? '1 hour ago' : `${hours} hours ago`;
}

/** One bar per bucket; neighbouring buckets are summed when the line would not fit. */
export function sparkline(values: ReadonlyArray<number>, width: number): string {
  const size = Math.max(1, Math.ceil(values.length / Math.max(1, width)));
  const folded: Array<number> = [];
  for (let start = 0; start < values.length; start += size) {
    let sum = 0;
    for (let index = start; index < Math.min(start + size, values.length); index++) {
      sum += values[index];
    }
    folded.push(sum);
  }
  const max = Math.max(0, ...folded);
  return folded
    .map((value) => {
      if (max <= 0 || value <= 0) {
        return SPARK_BARS[0];
      }
      // Any view at all lifts the bar above the zero line.
      const step = 1 + Math.floor((value / max) * (SPARK_BARS.length - 1));
      return SPARK_BARS[Math.min(step, SPARK_BARS.length - 1)];
    })
    .join('');
}

type Table = { title: string; rows: Array<{ label: string; views: string }> };

function table<T extends { views: number }>(
  title: string,
  rows: ReadonlyArray<T>,
  label: (row: T) => string,
): Table {
  return {
    title,
    rows: rows.map((row) => ({ label: cleanLine(label(row)), views: number(row.views) })),
  };
}

function tableLines(tables: ReadonlyArray<Table>, columns: number): Array<string> {
  const viewsWidth = (entry: Table) =>
    Math.max('Views'.length, ...entry.rows.map((row) => row.views.length));
  const labelWidth = (entry: Table, max: number) =>
    Math.min(
      max,
      Math.max(displayWidth(entry.title), ...entry.rows.map((row) => displayWidth(row.label))),
    );

  const sideWidth = tables.reduce(
    (sum, entry, index) =>
      sum + labelWidth(entry, SIDE_LABEL_MAX) + 2 + viewsWidth(entry) + (index ? TABLE_GAP : 0),
    0,
  );
  if (tables.length > 1 && sideWidth <= columns) {
    const height = Math.max(...tables.map((entry) => entry.rows.length), 1);
    const lines: Array<string> = [];
    for (let row = -1; row < height; row++) {
      const cells = tables.map((entry) => {
        const label = labelWidth(entry, SIDE_LABEL_MAX);
        const views = viewsWidth(entry);
        const cell =
          row === -1 ? headerCell(entry.title, label, views) : rowCell(entry, row, label, views);
        return cell;
      });
      lines.push(cells.join(' '.repeat(TABLE_GAP)).trimEnd());
    }
    return lines;
  }

  const lines: Array<string> = [];
  for (const [index, entry] of tables.entries()) {
    if (index > 0) {
      lines.push('');
    }
    const views = viewsWidth(entry);
    const label = labelWidth(entry, Math.max(STACKED_LABEL_MIN, columns - views - 2));
    lines.push(headerCell(entry.title, label, views));
    for (let row = 0; row < Math.max(entry.rows.length, 1); row++) {
      lines.push(rowCell(entry, row, label, views).trimEnd());
    }
  }
  return lines;
}

function headerCell(title: string, labelWidth: number, viewsWidth: number): string {
  return `${padEnd(fit(title, labelWidth), labelWidth)}  ${'Views'.padStart(viewsWidth)}`;
}

function rowCell(entry: Table, row: number, labelWidth: number, viewsWidth: number): string {
  const value = entry.rows[row];
  if (!value) {
    return padEnd(row === 0 ? '(none)' : '', labelWidth + 2 + viewsWidth);
  }
  return `${padEnd(fit(value.label, labelWidth), labelWidth)}  ${value.views.padStart(viewsWidth)}`;
}

/** `Title: a 1 · b 2`, wrapped before an item that would pass `columns`. */
function inlineList(
  title: string,
  items: ReadonlyArray<readonly [string, number]>,
  columns: number,
): Array<string> {
  const head = `${title}: `;
  if (items.length === 0) {
    return [`${head}none`];
  }
  const indent = ' '.repeat(head.length);
  const lines: Array<string> = [];
  let line = head;
  for (const [index, [name, views]] of items.entries()) {
    const item = `${cleanLine(name)} ${number(views)}`;
    const joined = index === 0 ? line + item : `${line} · ${item}`;
    if (index > 0 && displayWidth(joined) > columns) {
      lines.push(line);
      line = indent + item;
    } else {
      line = joined;
    }
  }
  lines.push(line);
  return lines;
}
