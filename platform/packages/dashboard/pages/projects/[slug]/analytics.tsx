import { VISIT_RANGES } from '@void/edge/visit-analytics';
import {
  HOST_REPORTS,
  RANGE_IDS,
  REPORT_TABS,
  TRAFFIC_CHOICES,
  TRAFFIC_REPORTS,
  analyticsHref,
} from '../../../lib/analytics.ts';
import { canChangeSettings } from '../../../lib/projects.ts';
import { InsightsReport } from '../../../ui/components/insights/InsightsReports.tsx';
import ProjectNav from '../../../ui/components/ProjectNav.tsx';
import type { Props } from './analytics.server.ts';

export const layout = 'dashboard';

type Report = NonNullable<Props['report']>;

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

function Tabs({ slug, filters }: { slug: string; filters: Props['filters'] }) {
  return (
    <nav className="insights-tabs" aria-label="Insights reports">
      {REPORT_TABS.map((tab) => (
        <a
          key={tab.id}
          href={analyticsHref(slug, { ...filters, report: tab.id })}
          aria-current={tab.id === filters.report ? 'page' : undefined}
        >
          {tab.label}
        </a>
      ))}
    </nav>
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
  const showHost = HOST_REPORTS.has(filters.report);
  const showTraffic = TRAFFIC_REPORTS.has(filters.report);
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
      {(showHost || showTraffic) && (
        // A plain GET form, so filtering works before the page hydrates.
        <form className="analytics-filter-form" method="get">
          {filters.report !== 'traffic' && (
            <input type="hidden" name="report" value={filters.report} />
          )}
          <input type="hidden" name="range" value={filters.range} />
          {showHost ? (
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
          ) : (
            filters.host !== null && <input type="hidden" name="host" value={filters.host} />
          )}
          {showTraffic ? (
            <label>
              Count
              <select name="traffic" defaultValue={filters.traffic}>
                {TRAFFIC_CHOICES.map((choice) => (
                  <option key={choice.id} value={choice.id}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            filters.traffic !== 'human' && (
              <input type="hidden" name="traffic" value={filters.traffic} />
            )
          )}
          <button type="submit">Apply</button>
        </form>
      )}
    </div>
  );
}

/** `on` is the saved setting: checked means "on" is saved. */
function SettingsForm({
  on,
  projectId,
  report,
}: {
  on: boolean;
  projectId: string;
  report: Props['filters']['report'];
}) {
  return (
    <section className="security-section">
      <h2>Settings</h2>
      <form className="security-form" method="post" action="?settings">
        <input type="hidden" name="projectId" value={projectId} />
        <input type="hidden" name="report" value={report} />
        <label className="security-check">
          <input type="checkbox" name="enabled" value="1" defaultChecked={on} />
          Record page views for this project
        </label>
        <p className="dashboard-description">
          Turning it off stops new page views. Views already recorded stay until they expire.
          Requests, errors, crawlers and response times are recorded either way.
        </p>
        <button type="submit">Save</button>
      </form>
    </section>
  );
}

function Body({
  report,
  freshness,
  project,
}: {
  report: Report;
  freshness: string | null;
  project: NonNullable<Props['project']>;
}) {
  return (
    <>
      {freshness && (
        <p className="insights-freshness" role="status">
          {freshness}
        </p>
      )}
      {report.settingPending ? (
        <p className="security-notice" role="status">
          The last change to the analytics setting did not finish, so new page views are not
          recorded. Saving the setting again fixes it.
        </p>
      ) : (
        !report.enabled && (
          <p className="security-notice" role="status">
            Page views are off for this project. Requests, errors and crawlers are still recorded.
          </p>
        )
      )}
      <InsightsReport body={report} />
      <p className="dashboard-description">
        {report.estimated ? '≈ Counts are estimates: busy projects are sampled. ' : ''}
        Preview deploys are left out. Times are in UTC.
      </p>
      {canChangeSettings(project.role) && (
        <SettingsForm
          // A change that failed part way still has "on" saved.
          on={report.enabled || report.settingPending}
          projectId={project.id}
          report={report.report}
        />
      )}
    </>
  );
}

export default function ProjectAnalyticsPage({
  slug,
  project,
  filters,
  report,
  freshness,
  notices,
}: Props) {
  return (
    <main className="dashboard-main">
      <section className="wrapper wrapper--ticks dashboard-page security-page">
        <p>
          <a href="/projects">Projects</a>
        </p>
        <h1 className="dashboard-heading">{slug} · Insights</h1>
        <ProjectNav slug={slug} current="analytics" />
        <Notices notices={notices} />
        {!project ? (
          notices.length === 0 && <p>This project does not exist, or you are not a member of it.</p>
        ) : (
          <>
            <Tabs slug={slug} filters={filters} />
            <Filters slug={slug} filters={filters} hosts={report?.hosts ?? []} />
            {report ? (
              <Body report={report} freshness={freshness} project={project} />
            ) : (
              // The switch does not need the report read, so an owner can
              // still turn collection off while that read fails.
              canChangeSettings(project.role) && (
                <SettingsForm
                  on={project.analyticsEnabled}
                  projectId={project.id}
                  report={filters.report}
                />
              )
            )}
          </>
        )}
      </section>
    </main>
  );
}
