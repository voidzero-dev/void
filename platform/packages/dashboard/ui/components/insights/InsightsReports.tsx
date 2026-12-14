// The eight Insights tabs. Each takes its report body from
// `GET /projects/:id/analytics?report=<name>` and draws tiles, charts and lists.
// Every time chart carries the production deploys of the range as markers.
import { VISIT_RANGES, botGroupName } from '@void/edge/visit-analytics';
import type {
  AudienceReportBody,
  BotsReportBody,
  DeploysReportBody,
  ErrorsReportBody,
  InsightsReportBody,
  PagesReportBody,
  PerformanceReportBody,
  SourcesReportBody,
  TrafficReportBody,
} from '../../../lib/api.ts';
import {
  NOT_RECORDED,
  VIEWS_OFF,
  bytes,
  change,
  clock,
  dailyListNote,
  listEmptyText,
  ms,
  percent,
  shortDate,
  trafficEmptyText,
} from '../../../lib/insights.ts';
import AreaChart from '../charts/AreaChart.tsx';
import type { ChartMarker } from '../charts/ChartParts.tsx';
import { formatBucket, formatCount, formatFull } from '../charts/format.ts';
import LineChart from '../charts/LineChart.tsx';
import { bucketMarkers } from '../charts/markers.ts';
import StackedBarChart from '../charts/StackedBarChart.tsx';
import { Cards, DataTable, ListCard, Note, Section, Tile, Tiles } from './InsightsParts.tsx';

const REQUEST_TYPES = ['static', 'ssr', 'isr', 'api', 'websocket'] as const;
const TYPE_NAMES = {
  static: 'Static',
  ssr: 'SSR',
  isr: 'ISR',
  api: 'API',
  websocket: 'WebSocket',
} as const;
const GROUP_NAMES = {
  direct: 'Direct or unknown',
  search: 'Search',
  social: 'Social',
  ai: 'AI assistants',
  other: 'Other sites',
} as const;

/** The display name of `key` in `names`, or `fallback` when it has none. */
function nameIn<T extends Readonly<Record<string, string>>>(
  names: T,
  key: string,
  fallback: string,
): string {
  return Object.hasOwn(names, key) ? names[key as keyof T] : fallback;
}

function typeName(type: string): string {
  return nameIn(TYPE_NAMES, type, type || 'Other');
}

function capitalize(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : 'Unknown';
}

function shortId(id: string): string {
  return id.length > 14 ? `${id.slice(0, 14)}…` : id;
}

/** `Dec 1 10:20 UTC`. */
function when(iso: string | null): string {
  if (!iso) {
    return '–';
  }
  return `${shortDate(iso)} ${clock(iso) ?? ''}`.trim();
}

function about(estimated: boolean): string {
  return estimated ? '≈ ' : '';
}

/** Deploy markers for a series of bucket starts. */
function markersFor(body: InsightsReportBody, times: ReadonlyArray<string>): Array<ChartMarker> {
  return bucketMarkers(
    times,
    body.bucketSeconds,
    body.markers ?? [],
    (deploy) => `Deploy ${shortId(deploy.id)} at ${when(deploy.deployedAt)}`,
  );
}

function rangeLabel(body: InsightsReportBody): string {
  return VISIT_RANGES[body.range].label.toLowerCase();
}

function bucketLabel(body: InsightsReportBody): (t: string) => string {
  return (t) => formatBucket(t, body.bucketSeconds);
}

/** The reason a path-based panel is not shown, or `null`. */
function hiddenText(hidden: 'not_recorded' | 'analytics_off' | null, pathsHidden: boolean) {
  if (hidden === 'analytics_off') {
    return VIEWS_OFF;
  }
  return hidden === 'not_recorded' || pathsHidden ? NOT_RECORDED : null;
}

// ---------------------------------------------------------------------------
// Traffic
// ---------------------------------------------------------------------------

export function TrafficReport({ body }: { body: TrafficReportBody }) {
  const { totals } = body;
  const label = bucketLabel(body);
  const times = body.series.map((point) => point.t);
  const markers = markersFor(body, times);
  const est = about(body.estimated);
  if (totals.requests === 0 && body.generatedAt === null) {
    return <p>{trafficEmptyText(body.tier, body.nextUpdateAt)}</p>;
  }
  return (
    <>
      <Tiles>
        <Tile
          label="Requests"
          value={`${est}${formatCount(totals.requests)}`}
          full={formatFull(totals.requests)}
          detail={change(totals.change.requests)}
        />
        <Tile label="Bandwidth" value={bytes(totals.bytes)} detail={change(totals.change.bytes)} />
        <Tile
          label="Page views"
          value={body.viewsHidden ? 'Off' : `${est}${formatCount(totals.views)}`}
          full={body.viewsHidden ? VIEWS_OFF : formatFull(totals.views)}
          detail={body.viewsHidden ? undefined : change(totals.change.views)}
        />
        <Tile
          label="Visits"
          value={body.viewsHidden ? 'Off' : `${est}${formatCount(totals.visits)}`}
          full={body.viewsHidden ? VIEWS_OFF : formatFull(totals.visits)}
          detail={body.viewsHidden ? undefined : change(totals.change.visits)}
        />
        <Tile label="Bot share" value={percent(totals.botShare)} detail="by user agent" />
        <Tile label="Cached" value={percent(totals.cachedShare)} />
        <Tile
          label="API requests"
          value={formatCount(totals.apiRequests)}
          full={formatFull(totals.apiRequests)}
        />
      </Tiles>
      {totals.requests === 0 ? (
        <p>No requests in the {rangeLabel(body)}.</p>
      ) : (
        <>
          <Section
            title="Requests by type"
            note={body.requestsWholeProject ? 'Requests cover every host of the project.' : null}
          >
            <StackedBarChart
              label={`Requests by type, ${rangeLabel(body)}`}
              otherName="Other"
              emptyText="No requests in this range."
              series={REQUEST_TYPES.map((type) => ({ key: type, name: typeName(type) }))}
              rows={body.series.map((point) => ({
                label: label(point.t),
                values: REQUEST_TYPES.map((type) => point.byType[type]?.requests ?? 0),
              }))}
              markers={markers}
            />
          </Section>
          <Section title="Page views">
            {body.viewsHidden ? (
              <p className="chart-empty">{VIEWS_OFF}</p>
            ) : (
              <AreaChart
                label={`Page views, ${rangeLabel(body)}`}
                totalName="Views"
                restName="Humans"
                partName="AI & bots"
                emptyText="No page views in this range."
                points={body.series.map((point) => ({
                  label: label(point.t),
                  total: point.views,
                  part: point.botViews,
                }))}
                markers={markers}
              />
            )}
          </Section>
          <Section
            title="Bandwidth"
            note="Content length only: streamed responses count as 0 bytes."
          >
            <LineChart
              label={`Bandwidth, ${rangeLabel(body)}`}
              series={[{ key: 'bytes', name: 'Bandwidth' }]}
              rows={body.series.map((point) => ({ label: label(point.t), values: [point.bytes] }))}
              format={bytes}
              emptyText="No bandwidth in this range."
              markers={markers}
            />
          </Section>
          <Section title="Cache">
            <StackedBarChart
              label={`Cache status, ${rangeLabel(body)}`}
              otherName="Other"
              emptyText="No cached responses in this range."
              series={[
                { key: 'hit', name: 'Hit' },
                { key: 'stale', name: 'Stale' },
                { key: 'storage', name: 'Storage' },
                { key: 'miss', name: 'Miss' },
                { key: 'bypass', name: 'Bypass' },
              ]}
              rows={body.series.map((point) => ({
                label: label(point.t),
                values: [
                  point.cache.hit,
                  point.cache.stale,
                  point.cache.storage,
                  point.cache.miss,
                  point.cache.bypass,
                ],
              }))}
              markers={markers}
            />
          </Section>
        </>
      )}
      <Note text="Visits are not unique visitors: no IP address or cookie is stored." />
    </>
  );
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

export function PagesReport({ body }: { body: PagesReportBody }) {
  const hidden = hiddenText(body.hidden, body.pathsHidden);
  const incomplete = body.lists ? !body.lists.complete : false;
  const pageRow = (entry: NonNullable<PagesReportBody['pages']>[number], value: number) => ({
    key: `${entry.host} ${entry.path}`,
    label: entry.path,
    detail: body.filter.host === null && body.hosts.length > 1 ? entry.host : undefined,
    value,
  });
  return (
    <>
      {body.kinds && !hidden ? (
        <Tiles>
          <Tile label="Page loads" value={formatCount(body.kinds.document)} />
          <Tile label="In-app navigations" value={formatCount(body.kinds.nav)} />
          {body.other ? (
            <Tile label="Views outside the top list" value={formatCount(body.other.views)} />
          ) : null}
        </Tiles>
      ) : null}
      <Cards>
        <ListCard
          title="Top pages"
          hiddenText={hidden}
          incomplete={incomplete}
          emptyText={listEmptyText('Top pages', body.lists, 'No page views in this range.')}
          rows={body.pages?.map((entry) => pageRow(entry, entry.views)) ?? null}
        />
        <ListCard
          title="Landing pages"
          hiddenText={hidden}
          incomplete={incomplete}
          emptyText={listEmptyText('Landing pages', body.lists, 'No visits in this range.')}
          rows={body.landing?.map((entry) => pageRow(entry, entry.visits)) ?? null}
        />
      </Cards>
      <Note text={dailyListNote(body.range, body.lists)} />
      <Note text="Landing pages are the first page of a visit from another site or a direct visit." />
    </>
  );
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

export function SourcesReport({ body }: { body: SourcesReportBody }) {
  const hidden = hiddenText(body.hidden, body.pathsHidden);
  const incomplete = body.lists ? !body.lists.complete : false;
  return (
    <>
      {body.groups && !hidden ? (
        <Tiles>
          {(Object.keys(GROUP_NAMES) as Array<keyof typeof body.groups>).map((group) => (
            <Tile
              key={group}
              label={GROUP_NAMES[group]}
              value={formatCount(body.groups?.[group]?.views ?? 0)}
              detail="views"
            />
          ))}
          <Tile label="Direct share" value={percent(body.directShare)} detail="of visits" />
        </Tiles>
      ) : null}
      <Cards>
        <ListCard
          title="Referrers"
          hiddenText={hidden}
          incomplete={incomplete}
          emptyText={listEmptyText('Referrers', body.lists, 'No referred views in this range.')}
          rows={
            body.referrers?.map((entry) => ({
              key: entry.referrer,
              label: entry.referrer || '(direct or unknown)',
              detail: `${nameIn(GROUP_NAMES, entry.group, entry.group)} · ${formatFull(entry.visits)} visits`,
              value: entry.views,
            })) ?? null
          }
        />
        <ListCard
          title="Referrer and page"
          hiddenText={hidden}
          incomplete={incomplete}
          emptyText={listEmptyText('Referrer and page', body.lists, 'No referred views.')}
          rows={
            body.refPages?.map((entry) => ({
              key: `${entry.referrer} ${entry.path}`,
              label: entry.path,
              detail: entry.referrer || '(direct or unknown)',
              value: entry.views,
            })) ?? null
          }
        />
      </Cards>
      <Note text={dailyListNote(body.range, body.lists)} />
      <Note text="Referrers count human page views. The project's own hosts are left out." />
    </>
  );
}

// ---------------------------------------------------------------------------
// Audience
// ---------------------------------------------------------------------------

export function AudienceReport({ body }: { body: AudienceReportBody }) {
  const empty = listEmptyText('Audience', body.lists, 'No page views in this range.');
  return (
    <>
      <Cards>
        <ListCard
          title="Countries"
          emptyText={empty}
          rows={body.countries.map((row) => ({
            key: row.code,
            label: row.code || 'Unknown',
            detail: `${formatFull(row.requests)} requests`,
            value: row.views,
          }))}
        />
        <ListCard
          title="Devices"
          emptyText={empty}
          rows={body.devices.map((row) => ({
            key: row.device,
            label: capitalize(row.device),
            value: row.views,
          }))}
        />
        <ListCard
          title="Browsers"
          emptyText={empty}
          rows={body.browsers.map((row) => ({
            key: row.browser,
            label: row.browser || 'Unknown',
            value: row.views,
          }))}
        />
      </Cards>
      <Note text={dailyListNote(body.range, body.lists)} />
    </>
  );
}

// ---------------------------------------------------------------------------
// Bots & AI
// ---------------------------------------------------------------------------

export function BotsReport({ body }: { body: BotsReportBody }) {
  const label = bucketLabel(body);
  const groups = body.groups.map((group) => group.group);
  const hidden = hiddenText(body.hidden, body.pathsHidden);
  const empty = listEmptyText('Crawlers', body.lists, 'No crawler requests in this range.');
  return (
    <>
      <Tiles>
        <Tile label="llms.txt reads" value={formatCount(body.cards.llms.requests)} />
        <Tile
          label="robots.txt and sitemap reads"
          value={formatCount(body.cards.robots.requests)}
        />
        {body.groups.map((group) => (
          <Tile
            key={group.group}
            label={botGroupName(group.group)}
            value={formatCount(group.requests)}
            detail="requests"
          />
        ))}
      </Tiles>
      <Section title="Crawlers" note="By user agent; there is no verified-bot check.">
        <DataTable
          caption="Crawlers"
          emptyText={empty}
          columns={[
            { title: 'Crawler' },
            { title: 'Group' },
            { title: 'Requests', numeric: true },
            { title: 'Page views', numeric: true },
            { title: 'Bytes', numeric: true },
            { title: 'Last seen' },
          ]}
          rows={body.crawlers.map((crawler) => ({
            key: crawler.label,
            cells: [
              crawler.label,
              botGroupName(crawler.group),
              formatFull(crawler.requests),
              formatFull(crawler.views),
              bytes(crawler.bytes),
              when(crawler.lastSeen),
            ],
          }))}
        />
      </Section>
      <Section
        title="Requests by group"
        note="From the hourly lists; the current hour is not in yet."
      >
        <StackedBarChart
          label={`Crawler requests by group, ${rangeLabel(body)}`}
          otherName="Other bots"
          emptyText="No crawler requests in this range."
          series={groups.map((group) => ({ key: group, name: botGroupName(group) }))}
          rows={body.series.map((point) => ({
            label: label(point.t),
            values: groups.map((group) => point.byGroup[group] ?? 0),
          }))}
          markers={markersFor(
            body,
            body.series.map((point) => point.t),
          )}
        />
      </Section>
      <Section title="Files agents read" note="Static assets are left out.">
        {hidden ? (
          <p className="chart-empty">{hidden}</p>
        ) : (
          <DataTable
            caption="Files agents read"
            emptyText={listEmptyText(
              'Files agents read',
              body.lists,
              'No files read in this range.',
            )}
            columns={[
              { title: 'Path' },
              { title: 'Crawler' },
              { title: 'Kind' },
              { title: 'Status' },
              { title: 'Requests', numeric: true },
              { title: 'Last seen' },
            ]}
            rows={(body.files ?? []).map((file) => ({
              key: `${file.host} ${file.label} ${file.path} ${file.statusClass}`,
              cells: [
                file.path,
                file.label,
                file.class,
                file.statusClass ? `${file.statusClass}xx` : '–',
                formatFull(file.requests),
                when(file.lastSeen),
              ],
            }))}
          />
        )}
        {body.lists && !body.lists.complete && !hidden ? (
          <p className="dashboard-description">Top list may miss items.</p>
        ) : null}
      </Section>
      <Note text={dailyListNote(body.range, body.lists)} />
    </>
  );
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

function pathRows(entries: NonNullable<ErrorsReportBody['topPaths']>['s5xx']) {
  return entries.map((entry) => ({
    key: `${entry.path} ${entry.type} ${entry.status}`,
    cells: [
      entry.path,
      typeName(entry.type),
      entry.status,
      formatFull(entry.requests),
      when(entry.lastSeen),
    ],
  }));
}

export function ErrorsReport({ body }: { body: ErrorsReportBody }) {
  const label = bucketLabel(body);
  const markers = markersFor(
    body,
    body.series.map((point) => point.t),
  );
  const pathColumns = [
    { title: 'Path' },
    { title: 'Type' },
    { title: 'Status' },
    { title: 'Requests', numeric: true },
    { title: 'Last seen' },
  ];
  const topPaths = body.topPaths;
  const empty = listEmptyText('Failing paths', body.lists, 'None in this range.');
  return (
    <>
      <Tiles>
        <Tile label="5xx rate" value={percent(body.rate5xx)} full={formatFull(body.totals.s5xx)} />
        <Tile
          label="4xx rate (excluding 404)"
          value={percent(body.rate4xxExcl404)}
          full={formatFull(body.totals.s4xx - body.totals.s404)}
        />
        <Tile
          label="404s"
          value={formatCount(body.count404)}
          full={formatFull(body.count404)}
          detail={`mostly bots and scanners (${percent(body.bot4xxShare)} of 4xx from bots)`}
        />
        <Tile
          label="Platform failures"
          value={formatCount(body.totals.platformFailures)}
          full={formatFull(body.totals.platformFailures)}
        />
      </Tiles>
      <Section title="Errors over time">
        <StackedBarChart
          label={`Error responses, ${rangeLabel(body)}`}
          otherName="Other"
          emptyText="No error responses in this range."
          series={[
            { key: 's5xx', name: '5xx' },
            { key: 's4xx', name: '4xx (excluding 404)' },
            { key: 's404', name: '404' },
          ]}
          rows={body.series.map((point) => ({
            label: label(point.t),
            values: [point.s5xx, Math.max(point.s4xx - point.s404, 0), point.s404],
          }))}
          markers={markers}
        />
      </Section>
      <Section
        title="Failing paths"
        note="See the details with void project logs and void project requests --status 5xx."
      >
        {topPaths === null ? (
          <p className="chart-empty">{NOT_RECORDED}</p>
        ) : (
          <Cards>
            <section className="analytics-card">
              <h3>5xx</h3>
              <DataTable
                caption="Paths answering 5xx"
                columns={pathColumns}
                rows={pathRows(topPaths.s5xx)}
                emptyText={empty}
              />
            </section>
            <section className="analytics-card">
              <h3>404</h3>
              <DataTable
                caption="Paths answering 404"
                columns={pathColumns}
                rows={pathRows(topPaths.s404)}
                emptyText={empty}
              />
            </section>
          </Cards>
        )}
      </Section>
    </>
  );
}

// ---------------------------------------------------------------------------
// Performance
// ---------------------------------------------------------------------------

export function PerformanceReport({ body }: { body: PerformanceReportBody }) {
  const label = bucketLabel(body);
  const types = body.byType.map((entry) => entry.type);
  const markers = markersFor(
    body,
    body.series.map((point) => point.t),
  );
  const rows = (pick: 'p50' | 'p95') =>
    body.series.map((point) => ({
      label: label(point.t),
      values: types.map((type) => point.byType[type]?.[pick] ?? null),
      approx: types.some((type) => point.byType[type] && !point.byType[type].exact),
    }));
  return (
    <>
      <Section
        title="Server response time"
        note="Until headers, per request type. Not page load time or Web Vitals. ≈ marks values merged from a histogram."
      >
        <DataTable
          caption="Response time by type"
          emptyText="No dynamic requests in this range."
          columns={[
            { title: 'Type' },
            { title: 'Requests', numeric: true },
            { title: 'p50', numeric: true },
            { title: 'p95', numeric: true },
          ]}
          rows={body.byType.map((entry) => ({
            key: entry.type,
            cells: [
              typeName(entry.type),
              formatFull(entry.requests),
              `≈ ${ms(entry.p50)}`,
              `≈ ${ms(entry.p95)}`,
            ],
          }))}
        />
      </Section>
      <Section title="p95 over time">
        <LineChart
          label={`p95 response time, ${rangeLabel(body)}`}
          series={types.map((type) => ({ key: type, name: typeName(type) }))}
          rows={rows('p95')}
          format={ms}
          emptyText="No response times in this range."
          markers={markers}
        />
      </Section>
      <Section title="p50 over time">
        <LineChart
          label={`p50 response time, ${rangeLabel(body)}`}
          series={types.map((type) => ({ key: type, name: typeName(type) }))}
          rows={rows('p50')}
          format={ms}
          emptyText="No response times in this range."
          markers={markers}
        />
      </Section>
      <Section
        title="Slowest dynamic paths"
        note="SSR, ISR and API paths with at least 20 requests."
      >
        {body.slowPaths === null ? (
          <p className="chart-empty">{NOT_RECORDED}</p>
        ) : (
          <DataTable
            caption="Slowest dynamic paths"
            emptyText={listEmptyText('Slowest paths', body.lists, 'None in this range.')}
            columns={[
              { title: 'Path' },
              { title: 'Type' },
              { title: 'Requests', numeric: true },
              { title: 'p50', numeric: true },
              { title: 'p95', numeric: true },
            ]}
            rows={body.slowPaths.map((entry) => ({
              key: `${entry.path} ${entry.type}`,
              cells: [
                entry.path,
                typeName(entry.type),
                formatFull(entry.requests),
                `≈ ${ms(entry.p50)}`,
                `≈ ${ms(entry.p95)}`,
              ],
            }))}
          />
        )}
      </Section>
    </>
  );
}

// ---------------------------------------------------------------------------
// Deploys
// ---------------------------------------------------------------------------

function windowText(stats: DeploysReportBody['deploys'][number]['vsPrevious']['before']): string {
  if (!stats) {
    return '–';
  }
  return `${formatFull(stats.requests)} req · 5xx ${percent(stats.rate5xx)} · p95 ${ms(stats.p95)}`;
}

export function DeploysReport({ body }: { body: DeploysReportBody }) {
  const ids = [...new Set(body.series48h.flatMap((point) => Object.keys(point.byDeploy)))];
  const times = body.series48h.map((point) => point.t);
  const markers = bucketMarkers(
    times,
    3600,
    body.deploys.map((deploy) => ({ id: deploy.id, deployedAt: deploy.deployedAt })),
    (deploy) => `Deploy ${shortId(deploy.id)} at ${when(deploy.deployedAt)}`,
  );
  return (
    <>
      <Section title="Last 10 production deploys">
        <DataTable
          caption="Production deploys"
          emptyText="No production deploy yet."
          columns={[
            { title: 'Deploy' },
            { title: 'Went live' },
            { title: 'Commit' },
            { title: 'Requests / h', numeric: true },
            { title: '4xx', numeric: true },
            { title: '5xx', numeric: true },
            { title: 'p50', numeric: true },
            { title: 'p95', numeric: true },
            { title: '60 min before' },
            { title: '60 min after' },
          ]}
          rows={body.deploys.map((deploy) => ({
            key: deploy.id,
            cells: [
              shortId(deploy.id),
              when(deploy.deployedAt),
              deploy.commit ? deploy.commit.slice(0, 12) : '–',
              deploy.requestsPerHour === null ? '–' : formatFull(deploy.requestsPerHour),
              percent(deploy.rate4xx),
              percent(deploy.rate5xx),
              `≈ ${ms(deploy.p50Approx)}`,
              `≈ ${ms(deploy.p95Approx)}`,
              deploy.vsPrevious.enoughTraffic
                ? windowText(deploy.vsPrevious.before)
                : 'not enough traffic',
              deploy.vsPrevious.enoughTraffic
                ? windowText(deploy.vsPrevious.after)
                : 'not enough traffic',
            ],
          }))}
        />
      </Section>
      <Section title="Requests by deploy, last 48 hours">
        <StackedBarChart
          label="Requests by deploy, last 48 hours"
          otherName="Older deploys"
          emptyText="No requests in the last 48 hours."
          series={ids.map((id) => ({ key: id, name: id === 'unknown' ? 'Unknown' : shortId(id) }))}
          rows={body.series48h.map((point) => ({
            label: formatBucket(point.t, 3600),
            values: ids.map((id) => point.byDeploy[id] ?? 0),
          }))}
          markers={markers}
        />
      </Section>
      {body.rollbacks.length > 0 ? (
        <Section title="Rollbacks">
          <ul className="security-list">
            {body.rollbacks.map((rollback) => (
              <li key={`${rollback.t} ${rollback.to}`}>
                {when(rollback.t)}: {shortId(rollback.from)} back to {shortId(rollback.to)}
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      <Note text="Preview deploys are left out. Each deploy is compared over 60 minutes before and after it went live, with at least 200 requests on each side." />
    </>
  );
}

/** The tab for a body. */
export function InsightsReport({ body }: { body: InsightsReportBody }) {
  switch (body.report) {
    case 'traffic':
      return <TrafficReport body={body} />;
    case 'pages':
      return <PagesReport body={body} />;
    case 'sources':
      return <SourcesReport body={body} />;
    case 'audience':
      return <AudienceReport body={body} />;
    case 'bots':
      return <BotsReport body={body} />;
    case 'errors':
      return <ErrorsReport body={body} />;
    case 'performance':
      return <PerformanceReport body={body} />;
    case 'deploys':
      return <DeploysReport body={body} />;
  }
}
