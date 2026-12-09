import { VISIT_RANGES, botGroupName } from '@void/edge/visit-analytics';
import { RANGE_IDS, TRAFFIC_CHOICES, analyticsHref } from '../../../lib/analytics.ts';
import { canChangeSettings } from '../../../lib/projects.ts';
import AreaChart from '../../../ui/components/charts/AreaChart.tsx';
import BarList from '../../../ui/components/charts/BarList.tsx';
import type { BarListRow } from '../../../ui/components/charts/BarList.tsx';
import { formatBucket, formatCount, formatFull } from '../../../ui/components/charts/format.ts';
import StackedBarChart from '../../../ui/components/charts/StackedBarChart.tsx';
import ProjectNav from '../../../ui/components/ProjectNav.tsx';
import type { Props } from './analytics.server.ts';

export const layout = 'dashboard';

type Analytics = NonNullable<Props['analytics']>;

const HUMANS = botGroupName('');
const BOTS = 'AI & bots';
// The chart draws humans plus a few bot labels; the rest share one series. It
// gets its own name because the list below already has the API's `other` row
// ("Other bots"), which this series includes along with the smaller labels.
const MORE_BOTS = 'More bots';
const NOT_RECORDED = 'This platform does not record page paths or referrers.';

function capitalize(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : 'Unknown';
}

/** `info` is the plain neutral notice, like the off and pending lines in `Body`. */
function noticeClass(kind: Props['notices'][number]['kind']): string {
  return kind === 'info' ? 'security-notice' : `security-notice security-notice--${kind}`;
}

function Notices({ notices }: { notices: Props['notices'] }) {
  return (
    <>
      {notices.map((notice) => (
        <p key={notice.text} className={noticeClass(notice.kind)} role="status">
          {notice.text}
        </p>
      ))}
    </>
  );
}

function Filters({
  slug,
  filters,
  hosts,
}: {
  slug: string;
  filters: Props['filters'];
  hosts: ReadonlyArray<string>;
}) {
  const hostChoices =
    filters.host !== null && !hosts.includes(filters.host) ? [...hosts, filters.host] : hosts;
  return (
    <div className="analytics-filters">
      <nav className="analytics-ranges" aria-label="Time range">
        {RANGE_IDS.map((range) => (
          <a
            key={range}
            href={analyticsHref(slug, { ...filters, range })}
            title={VISIT_RANGES[range].label}
            aria-current={range === filters.range ? 'page' : undefined}
          >
            {range}
          </a>
        ))}
      </nav>
      {/* A plain GET form, so filtering works before the page hydrates. */}
      <form className="analytics-filter-form" method="get">
        <input type="hidden" name="range" value={filters.range} />
        <label>
          Host
          <select name="host" defaultValue={filters.host ?? ''}>
            <option value="">All hosts</option>
            {hostChoices.map((host) => (
              <option key={host} value={host}>
                {host}
              </option>
            ))}
          </select>
        </label>
        <label>
          Top lists count
          <select name="traffic" defaultValue={filters.traffic}>
            {TRAFFIC_CHOICES.map((choice) => (
              <option key={choice.id} value={choice.id}>
                {choice.label}
              </option>
            ))}
          </select>
        </label>
        <button type="submit">Apply</button>
      </form>
    </div>
  );
}

function Tile({ label, value, full }: { label: string; value: string; full: string }) {
  return (
    <div className="analytics-tile">
      <dt>{label}</dt>
      <dd title={full}>{value}</dd>
    </div>
  );
}

function Tiles({ analytics }: { analytics: Analytics }) {
  const { totals, estimated } = analytics;
  const about = estimated ? '≈ ' : '';
  return (
    <dl className="analytics-tiles">
      <Tile
        label="Views"
        value={`${about}${formatCount(totals.views)}`}
        full={formatFull(totals.views)}
      />
      <Tile
        label="Human"
        value={formatCount(totals.humanViews)}
        full={formatFull(totals.humanViews)}
      />
      <Tile label={BOTS} value={formatCount(totals.botViews)} full={formatFull(totals.botViews)} />
      <Tile
        label="Page loads / nav"
        value={`${formatCount(totals.documentViews)} / ${formatCount(totals.navViews)}`}
        full={`${formatFull(totals.documentViews)} page loads, ${formatFull(totals.navViews)} in-app navigations`}
      />
    </dl>
  );
}

function Card({
  title,
  rows,
  emptyText,
}: {
  title: string;
  rows: ReadonlyArray<BarListRow> | null;
  emptyText: string;
}) {
  return (
    <section className="analytics-card">
      <h3>{title}</h3>
      {rows === null ? (
        <p className="chart-empty">{NOT_RECORDED}</p>
      ) : (
        <BarList label={title} rows={rows} emptyText={emptyText} />
      )}
    </section>
  );
}

function TopLists({ analytics }: { analytics: Analytics }) {
  const traffic = analytics.filter.traffic;
  const counted = TRAFFIC_CHOICES.find((choice) => choice.id === traffic)?.label ?? HUMANS;
  const emptyText =
    traffic === 'bots' ? 'No visits from AI & bots.' : 'No page views to list for this filter.';
  return (
    <section className="security-section">
      <h2>Top lists</h2>
      <p className="dashboard-description">Counting: {counted}.</p>
      <div className="analytics-cards">
        <Card
          title="Pages"
          emptyText={emptyText}
          rows={
            analytics.topPages?.map((row) => ({
              key: row.path,
              label: row.path,
              value: row.views,
            })) ?? null
          }
        />
        <Card
          title="Referrers"
          emptyText={emptyText}
          rows={
            analytics.referrers?.map((row) => ({
              key: row.host,
              label: row.host || '(direct or unknown)',
              value: row.views,
            })) ?? null
          }
        />
        <Card
          title="Countries"
          emptyText={emptyText}
          rows={analytics.countries.map((row) => ({
            key: row.code,
            label: row.code || 'Unknown',
            value: row.views,
          }))}
        />
        <Card
          title="Devices"
          emptyText={emptyText}
          rows={analytics.devices.map((row) => ({
            key: row.device,
            label: capitalize(row.device),
            value: row.views,
          }))}
        />
        <Card
          title="Browsers"
          emptyText={emptyText}
          rows={analytics.browsers.map((row) => ({
            key: row.browser,
            label: row.browser || 'Unknown',
            value: row.views,
          }))}
        />
      </div>
    </section>
  );
}

function Charts({ analytics }: { analytics: Analytics }) {
  const rangeLabel = VISIT_RANGES[analytics.range].label.toLowerCase();
  const bucket = (t: string) => formatBucket(t, analytics.bucketSeconds);
  const labels = analytics.bots.labels;
  return (
    <>
      <section className="security-section">
        <h2>Views over time</h2>
        <AreaChart
          label={`Page views, ${rangeLabel}`}
          totalName="Views"
          restName={HUMANS}
          partName={BOTS}
          emptyText="No page views in this range."
          points={analytics.series.map((point) => ({
            label: bucket(point.t),
            total: point.views,
            part: point.botViews,
          }))}
        />
      </section>
      <section className="security-section">
        <h2>Humans and AI & bots</h2>
        <StackedBarChart
          label={`Page views by visitor, ${rangeLabel}`}
          otherName={MORE_BOTS}
          emptyText="No page views in this range."
          series={[
            { key: 'human', name: HUMANS },
            ...labels.map((label) => ({ key: label.key, name: label.name })),
          ]}
          rows={analytics.bots.series.map((point) => ({
            label: bucket(point.t),
            values: [point.human, ...labels.map((label) => point.byLabel[label.key] ?? 0)],
          }))}
        />
        {labels.length > 0 && (
          <BarList
            label={BOTS}
            emptyText="No visits from AI & bots."
            rows={labels.map((label) => ({
              key: label.key,
              label: label.name,
              // A named bot in the `other` group would read "Other bots" here,
              // next to the API's own "Other bots" row, so it gets no group line.
              detail: label.category === 'other' ? undefined : botGroupName(label.category),
              value: label.views,
            }))}
          />
        )}
      </section>
    </>
  );
}

/** `on` is the saved setting: checked means "on" is saved. */
function SettingsForm({ on, projectId }: { on: boolean; projectId: string }) {
  return (
    <section className="security-section">
      <h2>Settings</h2>
      <form className="security-form" method="post" action="?settings">
        <input type="hidden" name="projectId" value={projectId} />
        <label className="security-check">
          <input type="checkbox" name="enabled" value="1" defaultChecked={on} />
          Record page views for this project
        </label>
        <p className="dashboard-description">
          Turning it off stops new page views. Views already recorded stay until they expire.
        </p>
        <button type="submit">Save</button>
      </form>
    </section>
  );
}

function Body({
  analytics,
  project,
}: {
  analytics: Analytics;
  project: NonNullable<Props['project']>;
}) {
  const rangeLabel = VISIT_RANGES[analytics.range].label.toLowerCase();
  return (
    <>
      {analytics.settingPending ? (
        <p className="security-notice" role="status">
          The last change to the analytics setting did not finish, so new page views are not
          recorded. Saving the setting again fixes it.
        </p>
      ) : (
        !analytics.enabled && (
          <p className="security-notice" role="status">
            Analytics is off for this project. New page views are not recorded; earlier ones still
            show here.
          </p>
        )
      )}
      <Tiles analytics={analytics} />
      {analytics.totals.views === 0 ? (
        <p>No page views in the {rangeLabel}.</p>
      ) : (
        <>
          <Charts analytics={analytics} />
          <TopLists analytics={analytics} />
        </>
      )}
      <p className="dashboard-description">
        {analytics.estimated ? '≈ Counts are estimates: busy projects are sampled. ' : ''}
        Times are in UTC.
      </p>
      {canChangeSettings(project.role) && (
        <SettingsForm
          // A change that failed part way still has "on" saved.
          on={analytics.enabled || analytics.settingPending}
          projectId={project.id}
        />
      )}
    </>
  );
}

export default function ProjectAnalyticsPage({
  slug,
  project,
  filters,
  analytics,
  notices,
}: Props) {
  return (
    <main className="dashboard-main">
      <section className="wrapper wrapper--ticks dashboard-page security-page">
        <p>
          <a href="/projects">Projects</a>
        </p>
        <h1 className="dashboard-heading">{slug} · Analytics</h1>
        <ProjectNav slug={slug} current="analytics" />
        <Notices notices={notices} />
        {!project ? (
          notices.length === 0 && <p>This project does not exist, or you are not a member of it.</p>
        ) : (
          <>
            <Filters slug={slug} filters={filters} hosts={analytics?.hosts ?? []} />
            {analytics ? (
              <Body analytics={analytics} project={project} />
            ) : (
              // The switch does not need the analytics read, so an owner can
              // still turn collection off while that read fails.
              canChangeSettings(project.role) && (
                <SettingsForm on={project.analyticsEnabled} projectId={project.id} />
              )
            )}
          </>
        )}
      </section>
    </main>
  );
}
