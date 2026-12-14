import { canChangeSettings } from '../../../lib/projects.ts';
import {
  PREVIEW_WINDOWS,
  TIER_LABELS,
  WINDOW_CHOICES,
  cellText,
  exportHref,
  reportsHref,
  runKindText,
  runStatusText,
  stateText,
  utcTime,
} from '../../../lib/reports.ts';
import { DataTable } from '../../../ui/components/insights/InsightsParts.tsx';
import ProjectNav from '../../../ui/components/ProjectNav.tsx';
import type { Props, ReportDraft, SelectedReport } from './reports.server.ts';

export const layout = 'dashboard';

type List = NonNullable<Props['list']>;
type Usage = List['usage'];

const EXAMPLE_SQL = `SELECT path, count() AS hits
FROM requests
WHERE status = 200 AND content != 'asset'
GROUP BY path
ORDER BY hits DESC
LIMIT 100`;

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

function UsageLine({ usage }: { usage: Usage }) {
  const reports = usage.reports === 0 ? 'no report limit' : `${usage.reports} reports`;
  return (
    <p className="dashboard-description">
      Owner’s plan ({usage.plan}): {reports}, runs {usage.tiers.join(', ')}, up to{' '}
      {usage.runsPerDay.toLocaleString('en-US')} runs a day across all projects. Previews left this
      hour: {usage.previewsLeft} of {usage.previewsPerHour}. Submits left: {usage.submitsLeft} of{' '}
      {usage.submitsPerHour}.
    </p>
  );
}

function ReportList({ slug, list, canEdit }: { slug: string; list: List; canEdit: boolean }) {
  return (
    <section className="security-section">
      <h2>Custom reports</h2>
      <p className="dashboard-description">
        Saved Void SQL over this project’s requests, run on a schedule. Results are kept 91 days.
      </p>
      {list.reports.length === 0 ? (
        <p>No custom reports yet.</p>
      ) : (
        <ul className="security-list">
          {list.reports.map((report) => (
            <li key={report.id}>
              <a href={reportsHref(slug, { report: report.id })}>{report.name}</a>{' '}
              <span className="insights-badge">{stateText(report)}</span>
              <span className="dashboard-description">
                {' '}
                {report.tier ? TIER_LABELS[report.tier] : 'Not scheduled'}
                {report.lastRun
                  ? ` · last run ${runStatusText(report.lastRun)} ${utcTime(report.lastRun.startedAt)}`
                  : ''}
                {report.lastRun?.status === 'skipped' ? ' (missed its slot)' : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
      {canEdit && (
        <p>
          <a href={reportsHref(slug, { create: true })}>New report</a>
        </p>
      )}
    </section>
  );
}

function CheckResult({ draft }: { draft: ReportDraft | null }) {
  if (!draft) {
    return null;
  }
  const errors = draft.check && !draft.check.ok ? draft.check.errors : draft.errors;
  if (errors.length > 0) {
    return (
      <ul className="security-list" aria-label="SQL errors">
        {errors.map((error) => (
          <li key={`${error.offset} ${error.message}`}>
            {error.line}:{error.column}: {error.message}
          </li>
        ))}
      </ul>
    );
  }
  if (draft.check?.ok) {
    return (
      <p className="dashboard-description">
        Columns: {draft.check.columns.map((column) => `${column.name} (${column.type})`).join(', ')}
        .{' '}
        {draft.check.sensitiveColumns.length > 0
          ? `Reads ${draft.check.sensitiveColumns.join(', ')}, which minimal runtime logs hide.`
          : ''}
        {draft.check.estimated ? ' Counts are sample-weighted estimates.' : ''}
      </p>
    );
  }
  return null;
}

function EditorFields({
  usage,
  sql,
  tier,
  window,
}: {
  usage: Usage;
  sql: string;
  tier: string;
  window: string;
}) {
  return (
    <>
      <label>
        Void SQL
        <textarea className="insights-editor" name="sql" defaultValue={sql} spellCheck={false} />
      </label>
      <label>
        Runs
        <select name="tier" defaultValue={tier || usage.tiers.at(-2) || usage.tiers[0]}>
          {usage.tiers.map((choice) => (
            <option key={choice} value={choice}>
              {TIER_LABELS[choice]}
            </option>
          ))}
        </select>
      </label>
      <label>
        Window each run reads
        <select name="window" defaultValue={window || '7d'}>
          {WINDOW_CHOICES.map((choice) => (
            <option key={choice} value={choice}>
              {choice}
            </option>
          ))}
        </select>
      </label>
    </>
  );
}

function NewReport({
  projectId,
  usage,
  draft,
}: {
  projectId: string;
  usage: Usage;
  draft: ReportDraft | null;
}) {
  return (
    <section className="security-section">
      <h2>New report</h2>
      <form className="security-form" method="post" action="?create&new=1">
        <input type="hidden" name="projectId" value={projectId} />
        <label>
          Name
          <input name="name" defaultValue={draft?.name ?? ''} required maxLength={64} />
        </label>
        <EditorFields
          usage={usage}
          sql={draft?.sql ?? EXAMPLE_SQL}
          tier={draft?.tier ?? ''}
          window={draft?.window ?? ''}
        />
        <CheckResult draft={draft} />
        <div className="insights-actions">
          <button type="submit" formAction="?check&new=1">
            Check
          </button>
          <button type="submit">Save draft</button>
        </div>
      </form>
    </section>
  );
}

function ResultTable({ result }: { result: NonNullable<SelectedReport['result']> }) {
  return (
    <DataTable
      caption={`${result.report.name} result`}
      emptyText="The query returned no rows."
      columns={result.columns.map((column) => ({
        title: column.name,
        numeric: column.type === 'number',
      }))}
      rows={result.rows.map((row, index) => ({
        key: String(index),
        cells: row.map((cell) => cellText(cell)),
      }))}
    />
  );
}

function Result({ slug, selected }: { slug: string; selected: SelectedReport }) {
  const { result } = selected;
  const reportId = selected.detail.report.id;
  if (!result) {
    return (
      <section className="security-section">
        <h2>Result</h2>
        <p>{selected.resultMissing ?? 'No result yet.'}</p>
      </section>
    );
  }
  const run = result.run;
  const flags = [
    run.truncated ? 'truncated: more rows than the row cap or 1 MiB' : '',
    run.estimated ? '≈ sample-weighted estimates' : '',
  ].filter(Boolean);
  const canExport = run.hidden === undefined && (run.status === 'ok' || run.status === 'truncated');
  return (
    <section className="security-section">
      <h2>{run.kind === 'preview' ? 'Preview' : 'Last result'}</h2>
      <p className="dashboard-description">
        {runKindText(run)} run, {runStatusText(run)} · window {utcTime(run.window.from)} to{' '}
        {utcTime(run.window.to)} · {run.rows.toLocaleString('en-US')} rows
        {flags.length > 0 ? ` · ${flags.join(' · ')}` : ''}
      </p>
      {run.error ? <p className="security-notice security-notice--error">{run.error}</p> : null}
      {result.message ? (
        <p className="chart-empty">{result.message}</p>
      ) : run.hidden === 'cleared' ? (
        <p className="chart-empty">This result is no longer stored.</p>
      ) : (
        <ResultTable result={result} />
      )}
      {canExport && (
        <p className="insights-actions">
          <a href={exportHref(slug, reportId, run.id, 'csv')} download>
            Download CSV
          </a>
          <a href={exportHref(slug, reportId, run.id, 'json')} download>
            Download JSON
          </a>
        </p>
      )}
    </section>
  );
}

function Runs({ slug, selected }: { slug: string; selected: SelectedReport }) {
  const reportId = selected.detail.report.id;
  return (
    <section className="security-section">
      <h2>Runs</h2>
      {selected.runs.length === 0 ? (
        <p>No runs yet.</p>
      ) : (
        <ul className="security-list">
          {selected.runs.map((run) => (
            <li key={run.id}>
              <a href={reportsHref(slug, { report: reportId, run: run.id })}>
                {runKindText(run)} · {runStatusText(run)}
              </a>{' '}
              <span className="dashboard-description">
                {utcTime(run.startedAt)} · {run.rows.toLocaleString('en-US')} rows
                {run.status === 'skipped' ? ' · missed its slot, so it did not run' : ''}
                {run.error ? ` · ${run.error}` : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function ReportDetail({
  slug,
  projectId,
  selected,
  usage,
  draft,
  canEdit,
}: {
  slug: string;
  projectId: string;
  selected: SelectedReport;
  usage: Usage;
  draft: ReportDraft | null;
  canEdit: boolean;
}) {
  const { report, currentRevision, approvedRevision } = selected.detail;
  const hidden = (
    <>
      <input type="hidden" name="projectId" value={projectId} />
      <input type="hidden" name="reportId" value={report.id} />
    </>
  );
  const estimate = currentRevision?.estimate;
  // The action URL keeps `report`, so a refused action shows this report again.
  const at = (name: string) => `?${name}&report=${encodeURIComponent(report.id)}`;
  return (
    <>
      <section className="security-section">
        <h2>
          {report.name} <span className="insights-badge">{stateText(report)}</span>
        </h2>
        <p className="dashboard-description">
          {approvedRevision
            ? `Runs ${TIER_LABELS[approvedRevision.tier].toLowerCase()} over the last ${report.window ?? approvedRevision.window}${report.rowCap ? `, up to ${report.rowCap.toLocaleString('en-US')} rows` : ''}.`
            : 'Not approved to run yet.'}
          {report.nextRunAt ? ` Next run ${utcTime(report.nextRunAt)}.` : ''}
          {report.consecutiveFailures > 0
            ? ` ${report.consecutiveFailures} failed runs in a row (5 pause it).`
            : ''}
        </p>
        {report.state === 'estimating' && (
          <p className="security-notice" role="status">
            The platform is estimating this revision’s cost. It is approved or queued for an
            administrator within a few minutes.
          </p>
        )}
        {report.state === 'pending' && (
          <p className="security-notice" role="status">
            This revision waits for a platform administrator.
            {approvedRevision && approvedRevision.id !== currentRevision?.id
              ? ' The approved revision keeps running meanwhile.'
              : ''}
          </p>
        )}
        {report.state === 'rejected' && currentRevision?.note && (
          <p className="security-notice security-notice--error" role="status">
            Rejected: {currentRevision.note}
          </p>
        )}
        {estimate && (
          <p className="dashboard-description">
            Estimate: {estimate.runsPerDay} runs a day
            {estimate.storedRows !== null
              ? `, about ${estimate.storedRows.toLocaleString('en-US')} stored rows per run`
              : ''}
            {estimate.error ? ` (${estimate.error})` : ''}.
          </p>
        )}
      </section>

      {canEdit && (
        <section className="security-section">
          <h2>Edit</h2>
          <form className="security-form" method="post" action={at('save')}>
            {hidden}
            <EditorFields
              usage={usage}
              sql={draft?.sql ?? currentRevision?.sql ?? ''}
              tier={draft?.tier ?? currentRevision?.tier ?? ''}
              window={draft?.window ?? currentRevision?.window ?? ''}
            />
            <CheckResult draft={draft} />
            <div className="insights-actions">
              <button type="submit" formAction={at('check')}>
                Check
              </button>
              <button type="submit">Save revision</button>
            </div>
          </form>
          <form className="security-form" method="post" action={at('preview')}>
            {hidden}
            <label>
              Preview window
              <select name="window" defaultValue="1h">
                {PREVIEW_WINDOWS.map((choice) => (
                  <option key={choice} value={choice}>
                    {choice}
                  </option>
                ))}
              </select>
            </label>
            <p className="dashboard-description">
              A preview runs the saved revision now, returns at most 100 rows and uses one of the
              owner’s {usage.previewsPerHour} previews per hour ({usage.previewsLeft} left).
            </p>
            <button type="submit">Preview</button>
          </form>
          <div className="insights-actions">
            {report.state === 'draft' && (
              <form method="post" action={at('submit')} className="security-form">
                {hidden}
                <button type="submit">Submit to run on a schedule</button>
              </form>
            )}
            {report.approvedRevisionId && report.pausedReason === null && (
              <form method="post" action={at('pause')} className="security-form">
                {hidden}
                <button type="submit">Pause</button>
              </form>
            )}
            {report.pausedReason !== null && (
              <form method="post" action={at('resume')} className="security-form">
                {hidden}
                <button type="submit">Resume</button>
              </form>
            )}
          </div>
        </section>
      )}

      <Result slug={slug} selected={selected} />
      <Runs slug={slug} selected={selected} />

      {canEdit && (
        <section className="security-section">
          <h2>Delete</h2>
          <form className="security-form" method="post" action={at('delete')}>
            {hidden}
            <label className="security-check">
              <input type="checkbox" name="confirm" value="1" />
              Delete this report, its revisions and every stored result
            </label>
            <button type="submit">Delete report</button>
          </form>
        </section>
      )}
    </>
  );
}

export default function ProjectReportsPage({
  slug,
  project,
  list,
  selected,
  creating,
  draft,
  notices,
}: Props) {
  const canEdit = project ? canChangeSettings(project.role) : false;
  return (
    <main className="dashboard-main">
      <section className="wrapper wrapper--ticks dashboard-page security-page">
        <p>
          <a href="/projects">Projects</a>
          {(selected || creating) && (
            <>
              {' · '}
              <a href={reportsHref(slug)}>All reports</a>
            </>
          )}
        </p>
        <h1 className="dashboard-heading">{slug} · Reports</h1>
        <ProjectNav slug={slug} current="reports" />
        <Notices notices={notices} />
        {!project ? (
          notices.length === 0 && <p>This project does not exist, or you are not a member of it.</p>
        ) : list ? (
          <>
            <UsageLine usage={list.usage} />
            {selected ? (
              <ReportDetail
                slug={slug}
                projectId={project.id}
                selected={selected}
                usage={list.usage}
                draft={draft}
                canEdit={canEdit}
              />
            ) : creating && canEdit ? (
              <NewReport projectId={project.id} usage={list.usage} draft={draft} />
            ) : (
              <ReportList slug={slug} list={list} canEdit={canEdit} />
            )}
          </>
        ) : null}
      </section>
    </main>
  );
}
