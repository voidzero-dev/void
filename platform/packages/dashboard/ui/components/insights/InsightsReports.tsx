// The nine Insights tabs. Each takes its report body from
// `GET /projects/:id/analytics?report=<name>` and draws tiles, charts and lists.
// Every time chart of request data carries the production deploys of the range as markers.
import { VISIT_RANGES, botGroupName } from '@void/edge/visit-analytics';
import type {
  AudienceReportBody,
  BotsReportBody,
  DeploysReportBody,
  ErrorsReportBody,
  InsightsReportBody,
  PagesReportBody,
  PeopleReportBody,
  PerformanceReportBody,
  SourcesReportBody,
  TrafficReportBody,
} from '../../../lib/api.ts';
import {
  INCOMPLETE,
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
const CACHE_STATES = ['hit', 'stale', 'storage', 'miss', 'bypass'] as const;
const GROUP_NAMES = {
  direct: 'Direct or unknown',
  search: 'Search',
  social: 'Social',
  ai: 'AI assistants',
  other: 'Other sites',
} as const;

/** Table columns whose cells are numbers, so they align to the end. */
const NUMERIC = new Set([
  'Requests',
  'Page views',
  'Bytes',
  'Requests / h',
  '4xx',
  '5xx',
  'p50',
  'p95',
]);

function columns(...titles: ReadonlyArray<string>) {
  return titles.map((title) => ({ title, numeric: NUMERIC.has(title) }));
}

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

/**
 * A request path cell. The path is empty only for rows that recorded none: rows from
 * before platform 1.15.0, or written in minimal mode.
 */
function requestPath(path: string): string {
  return path || '(not recorded)';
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

/** Deploy markers for a series of buckets. */
function markersFor(
  src: Pick<InsightsReportBody, 'bucketSeconds' | 'markers'>,
  series: ReadonlyArray<{ t: string }>,
) {
  return bucketMarkers(
    series.map((point) => point.t),
    src.bucketSeconds,
    src.markers ?? [],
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

function TrafficReport({ body }: { body: TrafficReportBody }) {
  const { totals } = body;
  const label = bucketLabel(body);
  const markers = markersFor(body, body.series);
  const est = body.estimated ? '≈ ' : '';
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
        <Tile label="Served from cache or storage" value={percent(totals.cachedShare)} />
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
              series={CACHE_STATES.map((key) => ({ key, name: capitalize(key) }))}
              rows={body.series.map((point) => ({
                label: label(point.t),
                values: CACHE_STATES.map((key) => point.cache[key]),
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

function PagesReport({ body }: { body: PagesReportBody }) {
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

function SourcesReport({ body }: { body: SourcesReportBody }) {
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
      <Note text="Referrers count human page views. Direct counts one view per visit with no referrer, not the pages opened after it. The project's own hosts are left out." />
    </>
  );
}

function AudienceReport({ body }: { body: AudienceReportBody }) {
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

function BotsReport({ body }: { body: BotsReportBody }) {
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
          columns={columns('Crawler', 'Group', 'Requests', 'Page views', 'Bytes', 'Last seen')}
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
          markers={markersFor(body, body.series)}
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
            columns={columns('Path', 'Crawler', 'Kind', 'Status', 'Requests', 'Last seen')}
            rows={(body.files ?? []).map((file) => ({
              key: `${file.host} ${file.label} ${file.path} ${file.statusClass}`,
              cells: [
                requestPath(file.path),
                file.label,
                file.class,
                file.statusClass ? `${file.statusClass}xx` : '–',
                formatFull(file.requests),
                when(file.lastSeen),
              ],
            }))}
          />
        )}
        <Note text={body.lists && !body.lists.complete && !hidden ? INCOMPLETE : null} />
      </Section>
      <Note text={dailyListNote(body.range, body.lists)} />
    </>
  );
}

function pathRows(entries: NonNullable<ErrorsReportBody['topPaths']>['s5xx']) {
  return entries.map((entry) => ({
    key: `${entry.path} ${entry.type} ${entry.status}`,
    cells: [
      requestPath(entry.path),
      typeName(entry.type),
      entry.status,
      formatFull(entry.requests),
      when(entry.lastSeen),
    ],
  }));
}

function ErrorsReport({ body }: { body: ErrorsReportBody }) {
  const label = bucketLabel(body);
  const markers = markersFor(body, body.series);
  const pathColumns = columns('Path', 'Type', 'Status', 'Requests', 'Last seen');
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
      <Section
        title="Errors over time"
        note={
          body.totalsAllTraffic
            ? 'The rates and this chart count everyone; Count applies to the failing paths.'
            : null
        }
      >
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
            {(
              [
                ['5xx', topPaths.s5xx],
                ['404', topPaths.s404],
              ] as const
            ).map(([name, list]) => (
              <section key={name} className="analytics-card">
                <h3>{name}</h3>
                <DataTable
                  caption={`Paths answering ${name}`}
                  columns={pathColumns}
                  rows={pathRows(list)}
                  emptyText={empty}
                />
              </section>
            ))}
          </Cards>
        )}
      </Section>
    </>
  );
}

function PerformanceReport({ body }: { body: PerformanceReportBody }) {
  const label = bucketLabel(body);
  const types = body.byType.map((entry) => entry.type);
  const markers = markersFor(body, body.series);
  const series = types.map((type) => ({ key: type, name: typeName(type) }));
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
          columns={columns('Type', 'Requests', 'p50', 'p95')}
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
      {(['p95', 'p50'] as const).map((pick) => (
        <Section key={pick} title={`${pick} over time`}>
          <LineChart
            label={`${pick} response time, ${rangeLabel(body)}`}
            series={series}
            rows={rows(pick)}
            format={ms}
            emptyText="No response times in this range."
            markers={markers}
          />
        </Section>
      ))}
      <Section
        title="Slowest of the busiest paths"
        note="The busiest SSR, ISR and API paths, ranked by p95. A slow path with little traffic may be missing, and paths with fewer than 20 requests are left out."
      >
        {body.slowPaths === null ? (
          <p className="chart-empty">{NOT_RECORDED}</p>
        ) : (
          <DataTable
            caption="Slowest of the busiest paths"
            emptyText={listEmptyText(
              'Slowest of the busiest paths',
              body.lists,
              'None in this range.',
            )}
            columns={columns('Path', 'Type', 'Requests', 'p50', 'p95')}
            rows={body.slowPaths.map((entry) => ({
              key: `${entry.path} ${entry.type}`,
              cells: [
                requestPath(entry.path),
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

function windowText(
  vs: DeploysReportBody['deploys'][number]['vsPrevious'],
  side: 'before' | 'after',
): string {
  const stats = vs[side];
  if (!vs.enoughTraffic) {
    return 'not enough traffic';
  }
  if (!stats) {
    return '–';
  }
  return `${formatFull(stats.requests)} req · 5xx ${percent(stats.rate5xx)} · p95 ${ms(stats.p95)}`;
}

function DeploysReport({ body }: { body: DeploysReportBody }) {
  const ids = [...new Set(body.series48h.flatMap((point) => Object.keys(point.byDeploy)))];
  const markers = markersFor({ bucketSeconds: 3600, markers: body.deploys }, body.series48h);
  return (
    <>
      <Section title="Last 10 production deploys">
        <DataTable
          caption="Production deploys"
          emptyText="No production deploy yet."
          columns={columns(
            'Deploy',
            'Went live',
            'Commit',
            'Requests / h',
            '4xx',
            '5xx',
            'p50',
            'p95',
            '60 min before',
            '60 min after',
          )}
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
              windowText(deploy.vsPrevious, 'before'),
              windowText(deploy.vsPrevious, 'after'),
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

/** Weekly return columns: W1 is the week after the first week. */
const RETURN_WEEKS = 8;

/** A weekly return cell: a count, `<5` for a hidden group, blank for a week not over yet. */
function returnCell(value: number | null | undefined): string {
  if (value === undefined) {
    return '';
  }
  return value === null ? '<5' : formatFull(value);
}

function PeopleReport({ body }: { body: PeopleReportBody }) {
  if (!body.people.enabled) {
    return (
      <p>
        {body.pathsHidden
          ? 'People analytics is not offered on this platform (minimal runtime logs).'
          : 'People analytics is off for this project. When it is on, it counts people who sign in through Cloudflare Access.'}
      </p>
    );
  }
  const { active, areas } = body;
  const since = body.people.startedAt ? `On since ${shortDate(body.people.startedAt)}. ` : '';
  return (
    <>
      <Note text={`${since}Only people who sign in through Cloudflare Access are counted.`} />
      <Note
        text={
          body.people.accessProtected === false
            ? 'This project is not protected by Project Zero Trust, so no one signs in through Cloudflare Access and People counts no one.'
            : null
        }
      />
      <Note
        text={
          body.gaps.length === 1
            ? '1 day in this range may miss some people.'
            : body.gaps.length > 1
              ? `${body.gaps.length} days in this range may miss some people.`
              : null
        }
      />
      {active === null ? (
        <p>No counts yet. They appear after the next hourly update.</p>
      ) : (
        <>
          <Tiles>
            <Tile
              label="Daily active"
              value={formatCount(active.daily)}
              full={formatFull(active.daily)}
              detail={shortDate(active.day)}
            />
            <Tile
              label="Weekly active"
              value={formatCount(active.weekly)}
              full={formatFull(active.weekly)}
              detail="7 days"
            />
            <Tile
              label="Monthly active"
              value={formatCount(active.monthly)}
              full={formatFull(active.monthly)}
              detail="30 days"
            />
          </Tiles>
          <Section title="Active people">
            <LineChart
              label={`Active people, ${rangeLabel(body)}`}
              series={[
                { key: 'daily', name: 'Daily' },
                { key: 'weekly', name: '7 days' },
                { key: 'monthly', name: '30 days' },
              ]}
              rows={body.series.map((point) => ({
                label: shortDate(point.day),
                values: [point.daily, point.weekly, point.monthly],
              }))}
              format={formatCount}
              emptyText="No active people in this range."
            />
          </Section>
          {areas === null ? (
            <Note text="New people per week, weekly return and areas appear after 01:00 UTC on the day after People was turned on." />
          ) : (
            <>
              <Section title="New people per week">
                <LineChart
                  label="New people per week"
                  series={[{ key: 'new', name: 'New people' }]}
                  rows={body.newByWeek.map((entry) => ({
                    label: shortDate(entry.week),
                    values: [entry.people],
                  }))}
                  format={formatCount}
                  emptyText="No new people in these weeks."
                />
              </Section>
              <Section
                title="Weekly return"
                note="People from each first week who were active in each later week. W1 is the week after the first week; a blank cell is a week not over yet."
              >
                <DataTable
                  caption="Weekly return"
                  emptyText="No full week yet."
                  columns={[
                    { title: 'First week' },
                    { title: 'People', numeric: true },
                    ...Array.from({ length: RETURN_WEEKS }, (_, index) => ({
                      title: `W${index + 1}`,
                      numeric: true,
                    })),
                  ]}
                  rows={body.cohorts.map((cohort) => ({
                    key: cohort.week,
                    cells: [
                      shortDate(cohort.week),
                      formatFull(cohort.people),
                      ...Array.from({ length: RETURN_WEEKS }, (_, index) =>
                        returnCell(cohort.weeks[index]),
                      ),
                    ],
                  }))}
                />
              </Section>
              <Section title="Areas" note="App sections, by the people who opened them.">
                <DataTable
                  caption="Areas"
                  emptyText="No area with 5 or more people in this range."
                  columns={[{ title: 'Area' }, { title: 'People', numeric: true }]}
                  rows={areas.map((entry) => ({
                    key: entry.area,
                    cells: [entry.area || '/', formatFull(entry.people)],
                  }))}
                />
                <Note
                  text={
                    body.areasHidden === 1
                      ? '1 area with fewer than 5 people is hidden.'
                      : body.areasHidden > 1
                        ? `${formatFull(body.areasHidden)} areas with fewer than 5 people are hidden.`
                        : null
                  }
                />
              </Section>
            </>
          )}
        </>
      )}
      <Note text="Counts are exact. Areas and weekly return cells with fewer than 5 people are hidden; the other counts are shown as they are, down to 1." />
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
    case 'people':
      return <PeopleReport body={body} />;
  }
}
