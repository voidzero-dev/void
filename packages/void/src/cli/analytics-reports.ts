import { VISIT_RANGES } from '@void/edge/visit-analytics';
import type {
  InsightReportName,
  InsightTier,
  InsightsMeta,
  InsightsReportBody,
} from './analytics-api-types.ts';
import { cleanLine, dim } from './output.ts';
import { displayWidth, fit, tableRow } from './text-width.ts';

type Report<K extends InsightReportName> = Extract<InsightsReportBody, { report: K }>;

/** Narrowest a flexible column (a path, a label) is cut to. */
const FLEX_MIN = 12;
/** Rows a report table shows; `--json` has the full lists. */
const SHOWN = 10;

/**
 * A request path cell. The path is empty only for rows that recorded none: rows from
 * before platform 1.15.0, or written in minimal mode.
 */
const requestPath = (path: string): string => path || '(not recorded)';

const TIER_TEXT: Readonly<Record<InsightTier, string>> = {
  '5m': '5 min',
  '15m': '15 min',
  '30m': '30 min',
  '1h': 'hour',
  '1d': 'day',
};

const REPORT_TITLES: Readonly<Record<InsightReportName, string>> = {
  traffic: 'Traffic',
  pages: 'Pages',
  sources: 'Sources',
  audience: 'Audience',
  bots: 'Bots & AI (by user agent)',
  errors: 'Errors',
  performance: 'Performance (server response time until headers)',
  deploys: 'Deploys',
  people: 'People',
};

export const number = (value: number): string => Math.round(value).toLocaleString('en-US');

const SPARK_BARS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];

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

/** `Title: a 1 · b 2`, wrapped before an item that would pass `columns`. */
export function inlineList(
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
const flex = (title: string): Column => ({ title, flex: true });
const right = (title: string): Column => ({ title, right: true });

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
    tableRow(
      values.map((value, index) => fit(value, widths[index])),
      widths,
      (index) => columnsDef[index].right === true,
    );
  return [line(columnsDef.map((column) => column.title)), ...cells.map(line)];
}

function heading(body: InsightsReportBody): string {
  // People are counted per project, never per host.
  if (body.report === 'people') {
    return `${REPORT_TITLES.people} (${cleanLine(body.range)})`;
  }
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

/** `≈` when the body holds an estimate (`estimated`), as the dashboard marks it. */
function approx(body: InsightsReportBody): string {
  return body.estimated ? '≈' : '';
}

function trafficLines(body: Report<'traffic'>, columns: number): Array<string> {
  const { totals } = body;
  const est = approx(body);
  const lines = [
    `Requests ${est}${number(totals.requests)}${signedPercent(totals.change.requests)}   Bandwidth ${bytes(totals.bytes)}${signedPercent(totals.change.bytes)}   API ${est}${number(totals.apiRequests)}`,
  ];
  if (!body.viewsHidden) {
    lines.push(
      `Views ${est}${number(totals.views)}${signedPercent(totals.change.views)}   Visits ${est}${number(totals.visits)}${signedPercent(totals.change.visits)}   Bot share ${percent(totals.botShare)}   Served from cache or storage ${percent(totals.cachedShare)}`,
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
      [flex('Type'), right('Requests')],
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

function pagesLines(body: Report<'pages'>, columns: number): Array<string> {
  const hidden = hiddenLine(body.hidden, 'page paths');
  if (hidden || !body.pages) {
    return hidden ? [hidden] : [];
  }
  if (body.pages.length === 0) {
    return [emptyRange(body)];
  }
  const lines = grid(
    [flex('Page'), flex('Host'), right('Views'), right('Visits')],
    body.pages
      .slice(0, SHOWN)
      .map((row) => [row.path || '/', row.host, number(row.views), number(row.visits)]),
    columns,
  );
  if (body.landing && body.landing.length > 0) {
    lines.push(
      '',
      ...grid(
        [flex('Landing page'), right('Visits')],
        body.landing.slice(0, SHOWN).map((row) => [row.path || '/', number(row.visits)]),
        columns,
      ),
    );
  }
  return lines;
}

function sourcesLines(body: Report<'sources'>, columns: number): Array<string> {
  const hidden = hiddenLine(body.hidden, 'referrers');
  if (hidden || !body.referrers) {
    return hidden ? [hidden] : [];
  }
  if (body.referrers.length === 0) {
    return [emptyRange(body)];
  }
  const lines = grid(
    [flex('Referrer'), { title: 'Group' }, right('Views'), right('Visits')],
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

function audienceLines(body: Report<'audience'>, columns: number): Array<string> {
  if (body.countries.length === 0 && body.devices.length === 0) {
    return [emptyRange(body)];
  }
  return [
    ...grid(
      [flex('Country'), right('Views'), right('Requests')],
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

function botsLines(body: Report<'bots'>, columns: number, now: number): Array<string> {
  if (body.crawlers.length === 0) {
    return [emptyRange(body)];
  }
  const lines = grid(
    [
      flex('Crawler'),
      { title: 'Group' },
      right('Requests'),
      right('Views'),
      right('Bytes'),
      right('Last seen'),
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
    `llms.txt ${approx(body)}${number(body.cards.llms.requests)}   robots.txt, sitemaps and feeds ${approx(body)}${number(body.cards.robots.requests)}`,
  );
  const hidden = hiddenLine(body.hidden, 'the paths agents read');
  if (hidden) {
    lines.push(hidden);
  } else if (body.files && body.files.length > 0) {
    lines.push(
      '',
      ...grid(
        [flex('File agents read'), flex('Agent'), { title: 'Status' }, right('Requests')],
        body.files
          .slice(0, SHOWN)
          .map((row) => [requestPath(row.path), row.label, row.statusClass, number(row.requests)]),
        columns,
      ),
    );
  }
  return lines;
}

function errorsLines(body: Report<'errors'>, columns: number): Array<string> {
  const lines = [
    `5xx ${percent(body.rate5xx)}   4xx without 404 ${percent(body.rate4xxExcl404)}   404 ${approx(body)}${number(body.count404)}   Requests ${approx(body)}${number(body.totals.requests)}`,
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
  const table = (title: string, rows: NonNullable<Report<'errors'>['topPaths']>['s5xx']) =>
    grid(
      [flex(title), { title: 'Status' }, right('Requests')],
      rows.slice(0, SHOWN).map((row) => [requestPath(row.path), row.status, number(row.requests)]),
      columns,
    );
  lines.push(
    '',
    ...table('Failing path (5xx)', body.topPaths.s5xx),
    '',
    ...table('Not found (404)', body.topPaths.s404),
  );
  if (body.totalsAllTraffic) {
    const who = body.filter.traffic === 'bots' ? 'AI & bots' : 'humans';
    lines.push(dim(`The paths count ${who} only; the rates above count every request.`));
  }
  lines.push(dim('Details: `void project requests --status 5xx` and `void project logs`.'));
  return lines;
}

function performanceLines(body: Report<'performance'>, columns: number): Array<string> {
  if (body.byType.length === 0) {
    return [emptyRange(body)];
  }
  const lines = grid(
    [flex('Type'), right('Requests'), right('p50'), right('p95')],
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
        [flex('Slowest of the busiest paths'), { title: 'Type' }, right('Requests'), right('p95')],
        body.slowPaths
          .slice(0, SHOWN)
          .map((row) => [requestPath(row.path), row.type, number(row.requests), `≈${ms(row.p95)}`]),
        columns,
      ),
    );
  }
  lines.push(dim('Not page load time or Web Vitals. ≈ marks percentiles merged from a histogram.'));
  return lines;
}

function versusPrevious(entry: Report<'deploys'>['deploys'][number]): string {
  const { before, after, enoughTraffic } = entry.vsPrevious;
  if (!enoughTraffic || !before || !after) {
    return 'not enough traffic';
  }
  return `5xx ${percent(before.rate5xx)} → ${percent(after.rate5xx)}`;
}

function deploysLines(body: Report<'deploys'>, columns: number): Array<string> {
  if (body.deploys.length === 0) {
    return ['No production deploys yet.'];
  }
  const lines = grid(
    [
      flex('Deploy'),
      { title: 'Deployed' },
      { title: 'Commit' },
      right('Req/h'),
      right('5xx'),
      right('p95'),
      flex('60 min before → after'),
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

/** `YYYY-MM-DD` of a day or an ISO time. */
function day(value: string): string {
  return cleanLine(value).slice(0, 10);
}

/** A weekly return cell: a count, `<5` for a hidden group, blank for a week not over yet. */
function returnCell(value: number | null | undefined): string {
  if (value === undefined) {
    return '';
  }
  return value === null ? '<5' : number(value);
}

const RETURN_WEEKS = 8;

function peopleLines(body: Report<'people'>, columns: number): Array<string> {
  if (!body.people.enabled) {
    return [
      dim(
        body.pathsHidden
          ? 'People analytics is not offered on this platform (minimal runtime logs).'
          : 'People analytics is off for this project. Run `void project analytics people on` to count people who sign in through Cloudflare Access.',
      ),
    ];
  }
  const since = body.people.startedAt ? `On since ${day(body.people.startedAt)}. ` : '';
  const lines = [dim(`${since}Only people who sign in through Cloudflare Access are counted.`)];
  if (body.people.accessProtected === false) {
    lines.push(
      'This project is not protected by Project Zero Trust, so no one signs in through Cloudflare Access and People counts no one. See `void project zero-trust status`.',
    );
  }
  // Each People gap is a day the platform could not save in full, not a day without data.
  const gaps = body.gaps.length;
  if (gaps > 0) {
    lines.push(dim(`${gaps === 1 ? '1 day' : `${gaps} days`} in this range may miss some people.`));
  }
  const { active } = body;
  if (active === null) {
    lines.push('No counts yet. They appear after the next hourly update.');
    return lines;
  }
  lines.push(
    `People active on ${day(active.day)}: ${number(active.daily)} that day, ${number(active.weekly)} in 7 days, ${number(active.monthly)} in 30 days`,
  );
  if (body.series.length > 0) {
    lines.push(
      sparkline(
        body.series.map((point) => point.daily),
        columns - 1,
      ),
    );
  }
  if (body.areas === null) {
    lines.push(
      dim(
        'New people per week, weekly return and areas appear after 01:00 UTC on the day after People was turned on.',
      ),
    );
    return lines;
  }
  lines.push(
    ...inlineList(
      'New people per week',
      body.newByWeek.map((entry) => [day(entry.week), entry.people]),
      columns,
    ),
    '',
    ...grid(
      [
        { title: 'First week' },
        right('People'),
        ...Array.from({ length: RETURN_WEEKS }, (_, index) => right(`W${index + 1}`)),
      ],
      body.cohorts.map((cohort) => [
        day(cohort.week),
        number(cohort.people),
        ...Array.from({ length: RETURN_WEEKS }, (_, index) => returnCell(cohort.weeks[index])),
      ]),
      columns,
    ),
    dim('W1 is the week after the first week. <5 is a group under 5.'),
    '',
    ...grid(
      [flex('Area'), right('People')],
      body.areas.slice(0, SHOWN).map((entry) => [entry.area || '/', number(entry.people)]),
      columns,
    ),
  );
  if (body.areasHidden > 0) {
    lines.push(
      dim(
        body.areasHidden === 1
          ? '1 area with fewer than 5 people is hidden.'
          : `${number(body.areasHidden)} areas with fewer than 5 people are hidden.`,
      ),
    );
  }
  return lines;
}

type Render<K extends InsightReportName> = (
  body: Report<K>,
  columns: number,
  now: number,
) => Array<string>;

const RENDER = {
  traffic: trafficLines,
  pages: pagesLines,
  sources: sourcesLines,
  audience: audienceLines,
  bots: botsLines,
  errors: errorsLines,
  performance: performanceLines,
  deploys: deploysLines,
  people: peopleLines,
} satisfies { [K in InsightReportName]: Render<K> };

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
  // The People view says what its gaps mean itself, and has no updates while it is off.
  const freshness =
    body.report !== 'people'
      ? freshnessLine(body, now)
      : body.people.enabled
        ? freshnessLine({ ...body, gaps: [] }, now)
        : null;
  if (freshness) {
    lines.push(freshness);
  }
  const render = RENDER[body.report] as Render<InsightReportName>;
  lines.push(...render(body, columns, now.getTime()));
  if (body.pathsHidden && (body.report === 'pages' || body.report === 'sources')) {
    return lines;
  }
  if (body.report === 'people') {
    if (body.people.enabled) {
      lines.push(dim('Counts are exact. Times are UTC.'));
    }
    return lines;
  }
  if (body.report !== 'deploys' && body.report !== 'performance' && body.report !== 'errors') {
    lines.push(dim('Preview deployments are not counted. ≈ marks estimates.'));
  }
  return lines;
}
