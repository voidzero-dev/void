import { VISIT_RANGES } from '@void/edge/visit-analytics';
import type { ProjectAnalyticsBody } from './analytics-api-types.ts';
import type { CloudflareAnalyticsBody } from './analytics-cloudflare.ts';
import { aboutMinutes } from './client.ts';
import type { CloudflareOperationRunner } from './cloudflare-operations.ts';
import { cleanLine, dim, printSuccess } from './output.ts';
import type { ProjectAnalyticsArgs } from './project-args.ts';
import { resolveTarget } from './project-security.ts';
import { readDeploymentPlatform } from './project.ts';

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
  const { range } = args;
  const { isCloudflareAnalyticsRange, readCloudflareAnalytics } =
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
  const body = await readCloudflareAnalytics({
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
    fetchImpl: deps.fetchImpl ?? fetch,
    now: deps.now?.() ?? new Date(),
    readBearer: deps.readBearer,
  });
  if (args.json) {
    console.log(JSON.stringify(body));
    return;
  }
  const lines = cloudflareAnalyticsLines(body, { columns: process.stdout.columns || 80 });
  console.log(['', ...lines, ''].join('\n'));
}

/** The terminal view of zone analytics: the hosted layout, marked as page loads only. */
export function cloudflareAnalyticsLines(
  body: CloudflareAnalyticsBody,
  options: { columns: number },
): Array<string> {
  const lines = analyticsLines(toRenderBody(body), { ...options, source: 'cloudflare' });
  for (const entry of body.skipped) {
    lines.push(dim(`Skipped ${cleanLine(entry.host)}: ${cleanLine(entry.reason)}.`));
  }
  if (body.bots.uncheckedViews > 0) {
    lines.push(
      dim(
        `Note: ≈${number(body.bots.uncheckedViews)} page loads from less common user agents were not checked for bots and count as human.`,
      ),
    );
  }
  // Zone analytics filter by host. A more specific route on the same host can send some paths
  // to another Worker (or to none), and the zone still counts them here.
  lines.push(
    dim(
      'Note: counts every page load on these hosts, also paths another Worker serves; numbers are not comparable with Void hosting.',
    ),
  );
  return lines;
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
  const body = await client.getProjectAnalytics(projectId, { range, host, path, traffic });
  if (args.json) {
    console.log(JSON.stringify(body));
    return;
  }
  const lines = analyticsLines(body, { columns: process.stdout.columns || 80 });
  console.log(['', ...lines, ''].join('\n'));
}

export function settingMessage(slug: string, enabled: boolean): string {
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
  const lines: Array<string> = [];
  if (body.stale) {
    const age = formatAge(body.stale.cachedAt, (options.now ?? new Date()).getTime());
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
  if (body.pathsHidden) {
    lines.push(dim('This platform does not record page paths or referrers.'));
  }

  const scope = [
    cleanLine(body.range),
    body.filter.host === null ? 'all hosts' : cleanLine(body.filter.host),
  ];
  if (body.filter.path !== null) {
    scope.push(cleanLine(body.filter.path));
  }
  const { totals } = body;
  const approx = body.estimated ? '≈' : '';
  const split = zone
    ? `human ${approx}${number(totals.humanViews)}   AI & bots ${approx}${number(totals.botViews)}   (Cloudflare zone data, page loads only)`
    : `human ${number(totals.humanViews)}   AI & bots ${number(totals.botViews)}`;
  lines.push(`Views (${scope.join(', ')})  ${approx}${number(totals.views)}   ${split}`);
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

  if (zone && body.filter.traffic !== 'all') {
    lines.push(
      dim(
        body.filter.traffic === 'bots'
          ? 'The lists below count bots Cloudflare verified only.'
          : 'The lists below leave out bots Cloudflare verified; other bots can still show.',
      ),
    );
  } else if (body.filter.traffic !== 'human') {
    lines.push(
      dim(
        body.filter.traffic === 'bots'
          ? 'The lists below count AI & bots only.'
          : 'The lists below count humans and AI & bots.',
      ),
    );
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

/** Code point ranges a terminal draws two columns wide: East Asian scripts and emoji. */
const WIDE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x11_00, 0x11_5f],
  [0x2e_80, 0xa4_cf],
  [0xac_00, 0xd7_a3],
  [0xf9_00, 0xfa_ff],
  [0xfe_30, 0xfe_4f],
  [0xff_00, 0xff_60],
  [0xff_e0, 0xff_e6],
  [0x1_f3_00, 0x1_fa_ff],
  [0x2_00_00, 0x3_ff_fd],
];

function codePointWidth(code: number): number {
  return WIDE_RANGES.some(([start, end]) => code >= start && code <= end) ? 2 : 1;
}

function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    width += codePointWidth(char.codePointAt(0) ?? 0);
  }
  return width;
}

/** Cut `text` to `width` columns, ending with "…" when anything was dropped. */
function fit(text: string, width: number): string {
  if (displayWidth(text) <= width) {
    return text;
  }
  let result = '';
  let used = 0;
  for (const char of text) {
    const next = codePointWidth(char.codePointAt(0) ?? 0);
    if (used + next > width - 1) {
      break;
    }
    result += char;
    used += next;
  }
  return `${result}…`;
}

function padEnd(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - displayWidth(text)));
}
