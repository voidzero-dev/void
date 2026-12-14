import { VISIT_RANGES } from '@void/edge/visit-analytics';
import type {
  AudienceReportBody,
  BotsReportBody,
  DeploysReportBody,
  ErrorsReportBody,
  InsightTier,
  InsightsMeta,
  InsightsReportBody,
  PagesReportBody,
  PerformanceReportBody,
  SourcesReportBody,
  TrafficReportBody,
} from './analytics-api-types.ts';
import { cleanLine, dim } from './output.ts';
import { displayWidth, fit, padEnd } from './text-width.ts';

/** Narrowest a flexible column (a path, a label) is cut to. */
const FLEX_MIN = 12;
/** Rows a report table shows; `--json` has the full lists. */
const SHOWN = 10;

const TIER_TEXT: Readonly<Record<InsightTier, string>> = {
  '5m': '5 min',
  '15m': '15 min',
  '30m': '30 min',
  '1h': 'hour',
  '1d': 'day',
};

const REPORT_TITLES: Readonly<Record<InsightsReportBody['report'], string>> = {
  traffic: 'Traffic',
  pages: 'Pages',
  sources: 'Sources',
  audience: 'Audience',
  bots: 'Bots & AI (by user agent)',
  errors: 'Errors',
  performance: 'Performance (server response time until headers)',
  deploys: 'Deploys',
};

const number = (value: number) => Math.round(value).toLocaleString('en-US');

function percent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '–';
  }
  const scaled = value * 100;
  return `${scaled > 0 && scaled < 0.1 ? '<0.1' : scaled.toFixed(scaled < 10 ? 1 : 0)}%`;
}

function signedPercent(value: number | null | undefined): string {
  if (value === null || value === undefined) {
    return '';
  }
  return ` (${value > 0 ? '+' : ''}${percent(value)})`;
}

function bytes(value: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = value;
  let unit = 0;
  while (size >= 1000 && unit < units.length - 1) {
    size /= 1000;
    unit++;
  }
  return `${unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
}

function ms(value: number | null): string {
  if (value === null) {
    return '–';
  }
  return value >= 1000 ? `${(value / 1000).toFixed(1)} s` : `${Math.round(value)} ms`;
}

/** "less than a minute ago", "N minutes ago", "N hours ago" or "N days ago". */
function ago(iso: string, now: number): string {
  const seconds = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 60) {
    return 'less than a minute ago';
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return minutes === 1 ? '1 min ago' : `${minutes} min ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    return hours === 1 ? '1 hour ago' : `${hours} hours ago`;
  }
  return `${Math.floor(hours / 24)} days ago`;
}

/** `HH:MM UTC` of an ISO time. */
function clock(iso: string): string {
  return `${cleanLine(iso).slice(11, 16)} UTC`;
}

/**
 * "Updated 4 min ago · refreshes every 5 min", with the oldest data and missing spans
 * when there are any. `null` for a body without the Insights fields (an older platform
 * or the live `--path` read).
 */
export function freshnessLine(meta: Partial<InsightsMeta>, now: Date = new Date()): string | null {
  if (meta.tier === undefined) {
    return null;
  }
  const parts: Array<string> = [];
  if (meta.generatedAt) {
    parts.push(`Updated ${ago(meta.generatedAt, now.getTime())}`);
  } else {
    parts.push(
      meta.nextUpdateAt
        ? `Not updated yet; first update by ${clock(meta.nextUpdateAt)}`
        : 'Not updated yet',
    );
  }
  parts.push(`refreshes every ${TIER_TEXT[meta.tier] ?? cleanLine(meta.tier)}`);
  if (meta.lists && meta.lists.tier !== meta.tier) {
    parts.push(`lists every ${TIER_TEXT[meta.lists.tier] ?? cleanLine(meta.lists.tier)}`);
  }
  if (meta.since) {
    parts.push(`data since ${cleanLine(meta.since).slice(0, 10)}`);
  }
  const gaps = meta.gaps?.length ?? 0;
  if (gaps > 0) {
    parts.push(gaps === 1 ? '1 span has no data' : `${gaps} spans have no data`);
  }
  return dim(parts.join(' · '));
}

type Column = { title: string; right?: boolean; flex?: boolean };

/**
 * A table; every cell goes through `cleanLine`. Flexible columns share what the
 * fixed ones leave of `columns` and are cut with "…".
 */
function grid(
  columnsDef: ReadonlyArray<Column>,
  rows: ReadonlyArray<ReadonlyArray<string>>,
  columns: number,
): Array<string> {
  if (rows.length === 0) {
    return [`${cleanLine(columnsDef[0]?.title ?? '')}: none`];
  }
  const cells = rows.map((row) => row.map((cell) => cleanLine(cell)));
  const natural = columnsDef.map((column, index) =>
    Math.max(displayWidth(column.title), ...cells.map((row) => displayWidth(row[index] ?? ''))),
  );
  const flexIndexes = columnsDef.flatMap((column, index) => (column.flex ? [index] : []));
  const fixed = natural.reduce(
    (sum, width, index) => sum + (columnsDef[index].flex ? 0 : width),
    2 * (columnsDef.length - 1),
  );
  const widths = [...natural];
  if (flexIndexes.length > 0) {
    const room = Math.max(FLEX_MIN * flexIndexes.length, columns - fixed);
    const each = Math.floor(room / flexIndexes.length);
    for (const index of flexIndexes) {
      widths[index] = Math.min(natural[index], Math.max(FLEX_MIN, each));
    }
  }
  const line = (values: ReadonlyArray<string>) =>
    values
      .map((value, index) => {
        const width = widths[index];
        const text = fit(value, width);
        return columnsDef[index].right
          ? `${' '.repeat(Math.max(0, width - displayWidth(text)))}${text}`
          : padEnd(text, width);
      })
      .join('  ')
      .trimEnd();
  return [line(columnsDef.map((column) => column.title)), ...cells.map(line)];
}

function heading(body: InsightsReportBody): string {
  const scope = [
    cleanLine(body.range),
    body.filter.host === null ? 'all hosts' : cleanLine(body.filter.host),
  ];
  return `${REPORT_TITLES[body.report]} (${scope.join(', ')})`;
}

function emptyRange(body: InsightsReportBody): string {
  return `No data in the ${VISIT_RANGES[body.range].label.toLowerCase()}.`;
}

function hiddenLine(hidden: 'not_recorded' | 'analytics_off' | null, what: string): string | null {
  if (hidden === 'not_recorded') {
    return dim(`This platform does not record ${what}.`);
  }
  if (hidden === 'analytics_off') {
    return dim(
      'Analytics is off for this project. Run `void project analytics on` to collect page views.',
    );
  }
  return null;
}

function trafficLines(body: TrafficReportBody, columns: number): Array<string> {
  const { totals } = body;
  const lines = [
    `Requests ≈${number(totals.requests)}${signedPercent(totals.change.requests)}   Bandwidth ${bytes(totals.bytes)}${signedPercent(totals.change.bytes)}   API ≈${number(totals.apiRequests)}`,
  ];
  if (!body.viewsHidden) {
    lines.push(
      `Views ≈${number(totals.views)}${signedPercent(totals.change.views)}   Visits ≈${number(totals.visits)}${signedPercent(totals.change.visits)}   Bot share ${percent(totals.botShare)}   Cached ${percent(totals.cachedShare)}`,
    );
  }
  if (totals.requests === 0) {
    lines.push(emptyRange(body));
    return lines;
  }
  const byType = new Map<string, number>();
  for (const point of body.series) {
    for (const [type, value] of Object.entries(point.byType)) {
      byType.set(type, (byType.get(type) ?? 0) + value.requests);
    }
  }
  lines.push(
    ...grid(
      [
        { title: 'Type', flex: true },
        { title: 'Requests', right: true },
      ],
      [...byType]
        .sort((left, right) => right[1] - left[1])
        .map(([type, requests]) => [type || '(unknown)', number(requests)]),
      columns,
    ),
  );
  if (body.requestsWholeProject) {
    lines.push(
      dim('Views and visits are for this host; requests and bandwidth cover the whole project.'),
    );
  }
  lines.push(dim('Bandwidth counts responses with a size header. No unique visitors are counted.'));
  return lines;
}

function pagesLines(body: PagesReportBody, columns: number): Array<string> {
  const hidden = hiddenLine(body.hidden, 'page paths');
  if (hidden || !body.pages) {
    return hidden ? [hidden] : [];
  }
  if (body.pages.length === 0) {
    return [emptyRange(body)];
  }
  const lines = grid(
    [
      { title: 'Page', flex: true },
      { title: 'Host', flex: true },
      { title: 'Views', right: true },
      { title: 'Visits', right: true },
    ],
    body.pages
      .slice(0, SHOWN)
      .map((row) => [row.path || '/', row.host, number(row.views), number(row.visits)]),
    columns,
  );
  if (body.landing && body.landing.length > 0) {
    lines.push(
      '',
      ...grid(
        [
          { title: 'Landing page', flex: true },
          { title: 'Visits', right: true },
        ],
        body.landing.slice(0, SHOWN).map((row) => [row.path || '/', number(row.visits)]),
        columns,
      ),
    );
  }
  return lines;
}

function sourcesLines(body: SourcesReportBody, columns: number): Array<string> {
  const hidden = hiddenLine(body.hidden, 'referrers');
  if (hidden || !body.referrers) {
    return hidden ? [hidden] : [];
  }
  if (body.referrers.length === 0) {
    return [emptyRange(body)];
  }
  const lines = grid(
    [
      { title: 'Referrer', flex: true },
      { title: 'Group' },
      { title: 'Views', right: true },
      { title: 'Visits', right: true },
    ],
    body.referrers
      .slice(0, SHOWN)
      .map((row) => [row.referrer || '(direct)', row.group, number(row.views), number(row.visits)]),
    columns,
  );
  if (body.groups) {
    const groups = body.groups;
    lines.push(
      `Groups: ${(['direct', 'search', 'social', 'ai', 'other'] as const)
        .map((name) => `${name === 'ai' ? 'AI' : name} ${number(groups[name]?.views ?? 0)}`)
        .join(' · ')}`,
    );
  }
  return lines;
}

function inline(title: string, items: ReadonlyArray<[string, number]>): string {
  const text = items.map(([name, views]) => `${cleanLine(name)} ${number(views)}`).join(' · ');
  return `${title}: ${items.length === 0 ? 'none' : text}`;
}

function audienceLines(body: AudienceReportBody, columns: number): Array<string> {
  if (body.countries.length === 0 && body.devices.length === 0) {
    return [emptyRange(body)];
  }
  return [
    ...grid(
      [
        { title: 'Country', flex: true },
        { title: 'Views', right: true },
        { title: 'Requests', right: true },
      ],
      body.countries
        .slice(0, SHOWN)
        .map((row) => [row.code || '(unknown)', number(row.views), number(row.requests)]),
      columns,
    ),
    inline(
      'Devices',
      body.devices.map((row) => [row.device || 'unknown', row.views]),
    ),
    inline(
      'Browsers',
      body.browsers.map((row) => [row.browser || 'Other', row.views]),
    ),
  ];
}

function botsLines(body: BotsReportBody, columns: number, now: number): Array<string> {
  if (body.crawlers.length === 0) {
    return [emptyRange(body)];
  }
  const lines = grid(
    [
      { title: 'Crawler', flex: true },
      { title: 'Group' },
      { title: 'Requests', right: true },
      { title: 'Views', right: true },
      { title: 'Bytes', right: true },
      { title: 'Last seen', right: true },
    ],
    body.crawlers
      .slice(0, SHOWN)
      .map((row) => [
        row.label,
        row.group,
        number(row.requests),
        number(row.views),
        bytes(row.bytes),
        row.lastSeen ? ago(row.lastSeen, now) : '–',
      ]),
    columns,
  );
  lines.push(
    `llms.txt ≈${number(body.cards.llms.requests)}   robots.txt, sitemaps and feeds ≈${number(body.cards.robots.requests)}`,
  );
  const hidden = hiddenLine(body.hidden, 'the paths agents read');
  if (hidden) {
    lines.push(hidden);
  } else if (body.files && body.files.length > 0) {
    lines.push(
      '',
      ...grid(
        [
          { title: 'File agents read', flex: true },
          { title: 'Agent', flex: true },
          { title: 'Status' },
          { title: 'Requests', right: true },
        ],
        body.files
          .slice(0, SHOWN)
          .map((row) => [row.path || '/', row.label, row.statusClass, number(row.requests)]),
        columns,
      ),
    );
  }
  return lines;
}

function errorsLines(body: ErrorsReportBody, columns: number): Array<string> {
  const lines = [
    `5xx ${percent(body.rate5xx)}   4xx without 404 ${percent(body.rate4xxExcl404)}   404 ≈${number(body.count404)}   Requests ≈${number(body.totals.requests)}`,
  ];
  if (body.count404 > 0) {
    lines.push(
      dim(
        `404s are mostly bots and scanners: ${percent(body.bot4xxShare)} of 4xx answers went to bots.`,
      ),
    );
  }
  if (body.topPaths === null) {
    lines.push(dim('This platform does not record request paths.'));
    return lines;
  }
  const table = (
    title: string,
    rows: ErrorsReportBody['topPaths'] & object,
    key: 's5xx' | 's404',
  ) =>
    grid(
      [{ title, flex: true }, { title: 'Status' }, { title: 'Requests', right: true }],
      rows[key].slice(0, SHOWN).map((row) => [row.path || '/', row.status, number(row.requests)]),
      columns,
    );
  lines.push(
    '',
    ...table('Failing path (5xx)', body.topPaths, 's5xx'),
    '',
    ...table('Not found (404)', body.topPaths, 's404'),
    dim('Details: `void project requests --status 5xx` and `void project logs`.'),
  );
  return lines;
}

function performanceLines(body: PerformanceReportBody, columns: number): Array<string> {
  if (body.byType.length === 0) {
    return [emptyRange(body)];
  }
  const lines = grid(
    [
      { title: 'Type', flex: true },
      { title: 'Requests', right: true },
      { title: 'p50', right: true },
      { title: 'p95', right: true },
    ],
    body.byType.map((row) => [
      row.type || '(unknown)',
      number(row.requests),
      `≈${ms(row.p50)}`,
      `≈${ms(row.p95)}`,
    ]),
    columns,
  );
  if (body.slowPaths === null) {
    lines.push(dim('This platform does not record request paths.'));
  } else if (body.slowPaths.length > 0) {
    lines.push(
      '',
      ...grid(
        [
          { title: 'Slowest path', flex: true },
          { title: 'Type' },
          { title: 'Requests', right: true },
          { title: 'p95', right: true },
        ],
        body.slowPaths
          .slice(0, SHOWN)
          .map((row) => [row.path || '/', row.type, number(row.requests), `≈${ms(row.p95)}`]),
        columns,
      ),
    );
  }
  lines.push(dim('Not page load time or Web Vitals. ≈ marks percentiles merged from a histogram.'));
  return lines;
}

function versusPrevious(entry: DeploysReportBody['deploys'][number]): string {
  const { before, after, enoughTraffic } = entry.vsPrevious;
  if (!enoughTraffic || !before || !after) {
    return 'not enough traffic';
  }
  return `5xx ${percent(before.rate5xx)} → ${percent(after.rate5xx)}`;
}

function deploysLines(body: DeploysReportBody, columns: number): Array<string> {
  if (body.deploys.length === 0) {
    return ['No production deploys yet.'];
  }
  const lines = grid(
    [
      { title: 'Deploy', flex: true },
      { title: 'Deployed' },
      { title: 'Commit' },
      { title: 'Req/h', right: true },
      { title: '5xx', right: true },
      { title: 'p95', right: true },
      { title: '60 min before → after', flex: true },
    ],
    body.deploys.map((entry) => [
      entry.id,
      `${cleanLine(entry.deployedAt).slice(0, 16).replace('T', ' ')}`,
      (entry.commit ?? '').slice(0, 7),
      entry.requestsPerHour === null ? '–' : number(entry.requestsPerHour),
      percent(entry.rate5xx),
      `≈${ms(entry.p95Approx)}`,
      versusPrevious(entry),
    ]),
    columns,
  );
  for (const rollback of body.rollbacks) {
    lines.push(
      dim(
        `Rollback at ${clock(rollback.t)}: ${cleanLine(rollback.from)} → ${cleanLine(rollback.to)}`,
      ),
    );
  }
  return lines;
}

/**
 * The terminal view of one Insights report. Every string a visitor or owner can set
 * (paths, referrers, labels, hosts, deploy IDs) goes through `cleanLine`.
 */
export function reportLines(
  body: InsightsReportBody,
  options: { columns: number; now?: Date },
): Array<string> {
  const columns = Math.max(options.columns, 20);
  const now = options.now ?? new Date();
  const lines: Array<string> = [];
  if (body.stale) {
    lines.push(
      dim(
        `The platform is catching up, so these numbers can be older than usual. Fresh numbers in about ${Math.max(1, Math.ceil(body.stale.retryAfterSeconds / 60))} min.`,
      ),
    );
  }
  lines.push(heading(body));
  const freshness = freshnessLine(body, now);
  if (freshness) {
    lines.push(freshness);
  }
  switch (body.report) {
    case 'traffic':
      lines.push(...trafficLines(body, columns));
      break;
    case 'pages':
      lines.push(...pagesLines(body, columns));
      break;
    case 'sources':
      lines.push(...sourcesLines(body, columns));
      break;
    case 'audience':
      lines.push(...audienceLines(body, columns));
      break;
    case 'bots':
      lines.push(...botsLines(body, columns, now.getTime()));
      break;
    case 'errors':
      lines.push(...errorsLines(body, columns));
      break;
    case 'performance':
      lines.push(...performanceLines(body, columns));
      break;
    case 'deploys':
      lines.push(...deploysLines(body, columns));
      break;
  }
  if (body.pathsHidden && (body.report === 'pages' || body.report === 'sources')) {
    return lines;
  }
  if (body.report !== 'deploys' && body.report !== 'performance' && body.report !== 'errors') {
    lines.push(dim('Preview deployments are not counted. ≈ marks estimates from sampled traffic.'));
  }
  return lines;
}
