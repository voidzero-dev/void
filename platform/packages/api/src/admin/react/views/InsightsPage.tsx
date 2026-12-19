/** @jsxImportSource react */

import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { Table, TableBody, TableCell, TableHeaderCell, TableRow } from '@astryxdesign/core/Table';
import { Heading } from '@astryxdesign/core/Text';
import { useRequest, useView } from 'react-fate';
import { InsightsView, insightsRequest } from '../../fate/views.ts';
import type { Tier2ActiveEntry, Tier2OwnerUsage, Tier2QueueEntry } from '../../insights-data.ts';
import type { AdminPageProps } from '../page-utils.ts';
import { AdminCard } from './AdminCard.tsx';
import { formatDateTime, formatNumber } from './format.ts';
import {
  FormCheckbox,
  FormNumberInput,
  FormSelector,
  FormTextArea,
  FormTextInput,
} from './FormControls.tsx';
import { Layout } from './Layout.tsx';
import { PageStack } from './PageStack.tsx';
import { TableHead } from './ProjectSecuritySection.tsx';
import { SectionStack } from './SectionStack.tsx';

const HOME = '/admin/insights';
const REPORTS = `${HOME}/reports`;
const UPGRADE = 'void platform upgrade';

// Kept here (not imported from the analytics modules) so the browser bundle stays small.
const ALL_TIERS = ['5m', '15m', '30m', '1h', '1d'] as const;
const CORE_TIERS = ['5m', '15m', '30m', '1h'] as const;
const DIMS_TIERS = ['15m', '30m', '1h'] as const;
const MAX_ROW_CAP = 10_000;
/** Degrade ladder steps (plan.ts degradeLadder), in order. */
const DEGRADE_STEPS = [
  'lists every 1h',
  'requests every 15m',
  'requests every 30m',
  'bundles over 11 slots',
] as const;

const MINUTE = 60_000;
const DAY_SECONDS = 86_400;
const HOUR_SECONDS = 3600;

/** `604800` → `7d`, `3600` → `1h`, `1800` → `30m`. */
function windowText(seconds: number): string {
  if (seconds % DAY_SECONDS === 0) {
    return `${seconds / DAY_SECONDS}d`;
  }
  if (seconds % HOUR_SECONDS === 0) {
    return `${seconds / HOUR_SECONDS}h`;
  }
  return `${Math.round(seconds / 60)}m`;
}

function at(ms: number, tz: string | undefined) {
  return formatDateTime(new Date(ms).toISOString(), tz);
}

/** "12 min" / "3 h 5 min" / "2 d". */
function span(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / MINUTE));
  if (minutes < 60) {
    return `${minutes} min`;
  }
  if (minutes < 24 * 60) {
    const rest = minutes % 60;
    return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ''}`;
  }
  return `${Math.round(minutes / (24 * 60))} d`;
}

function percent(value: number): string {
  return `${(value * 100).toFixed(value < 0.1 ? 2 : 1)}%`;
}

function tierOptions(tiers: ReadonlyArray<string>) {
  return tiers.map((tier) => ({ value: tier, label: tier }));
}

function useInsightsData(path: string) {
  const { insights: ref } = useRequest(insightsRequest(path), { mode: 'stale-while-revalidate' });
  const data = useView(InsightsView, ref);
  if (!data) {
    throw new Error('Insights are unavailable.');
  }
  return data;
}
type InsightsData = ReturnType<typeof useInsightsData>;
type Status = NonNullable<InsightsData['status']>;
type Capacity = NonNullable<InsightsData['capacity']>;

function Tabs({ section }: { section: string }) {
  return (
    <nav aria-label="Insights sections" className="void-admin-security-tabs">
      <Button
        href={HOME}
        label="Scheduler"
        size="sm"
        variant={section === 'status' ? 'primary' : 'secondary'}
      />
      <Button
        href={REPORTS}
        label="Custom reports"
        size="sm"
        variant={section === 'reports' ? 'primary' : 'secondary'}
      />
    </nav>
  );
}

export function InsightsPage({ path, platformName, username }: AdminPageProps) {
  const data = useInsightsData(path);
  return (
    <Layout platformName={platformName} title="Insights" username={username}>
      <PageStack className="void-admin-security">
        <SectionStack as="header" className="void-admin-security-intro">
          <Heading level={1}>Insights</Heading>
          <p>
            Scheduled rollups of each project&apos;s requests. The scheduler reads Analytics Engine
            on its own share of the 5-minute read window; project pages read only Postgres.
          </p>
        </SectionStack>
        <Tabs section={data.section} />
        {data.section === 'status' && data.capacity && (
          <StatusSection
            data={data}
            capacity={data.capacity}
            notice={new URL(path, 'https://admin.invalid').searchParams.get('notice')}
          />
        )}
        {data.section === 'reports' && data.queue && data.active && (
          <ReportsSection
            queue={data.queue}
            active={data.active}
            selfHosted={data.selfHosted}
            tz={data.tz}
          />
        )}
      </PageStack>
    </Layout>
  );
}

function StatusSection({
  data,
  capacity,
  notice,
}: {
  data: InsightsData;
  capacity: Capacity;
  notice: string | null;
}) {
  const { status, now, tz } = data;
  return (
    <>
      {notice === 'scheduler-not-told' && (
        <Banner
          status="warning"
          title="The scheduler did not get the new settings"
          description="They are saved. The scheduler keeps its old settings until its hourly check, up to 60 minutes. Save again to retry now."
        />
      )}
      {!data.bound && (
        <Banner
          status="info"
          title="This runtime has no Insights scheduler"
          description={`Project Insights stay empty until the platform is upgraded. Run: ${UPGRADE}`}
        />
      )}
      {data.bound && !status && (
        <Banner
          status="warning"
          title="The scheduler did not answer"
          description="It took over 2 seconds or failed. The settings below are the saved values."
        />
      )}
      {capacity.paused && (
        <Banner
          status="warning"
          title="Insights are paused"
          description="No rollups run until you clear Pause below. Project pages keep showing the last numbers."
        />
      )}
      {status && <SchedulerCard status={status} capacity={capacity} now={now} tz={tz} />}
      {status && <MeterCard status={status} capacity={capacity} />}
      <CapacityCard capacity={capacity} selfHosted={data.selfHosted} />
    </>
  );
}

export function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <TableRow>
      <TableHeaderCell>{label}</TableHeaderCell>
      <TableCell>{children}</TableCell>
    </TableRow>
  );
}

function behind(through: number | null, now: number): string {
  return through === null ? 'not written yet' : `${span(now - through)} behind`;
}

function SchedulerCard({
  status,
  capacity,
  now,
  tz,
}: {
  status: Status;
  capacity: Capacity;
  now: number;
  tz: string | undefined;
}) {
  const { freshness, lastTick } = status;
  const drift = status.drift.at(-1);
  const held = freshness.heldBack;
  return (
    <AdminCard
      title="Scheduler"
      headerAccessory={
        held ? (
          <Badge
            label={held.reason === 'rate_limited' ? 'Rate limited' : held.reason}
            variant="warning"
          />
        ) : (
          <Badge label={lastTick ? 'Running' : 'Waiting for the first tick'} variant="success" />
        )
      }
    >
      <Table className="void-admin-detail-table">
        <TableBody>
          <Row label="Last tick">
            {lastTick ? (
              <>
                {at(lastTick.at, tz)} · {lastTick.calls} calls · {lastTick.rowsWritten} rows written
              </>
            ) : (
              'never'
            )}
          </Row>
          <Row label="Lag">
            Requests {behind(freshness.coreThrough, now)} · lists{' '}
            {behind(freshness.dimsThrough, now)} · daily lists {behind(freshness.dailyThrough, now)}
          </Row>
          <Row label="Next run">
            Requests {at(freshness.nextCoreAt, tz)} · lists {at(freshness.nextDimsAt, tz)} · each
            run starts {span(status.alarmLagMs)} after its boundary
          </Row>
          <Row label="Tiers in use">
            Requests every {freshness.tiers.core} · lists every {freshness.tiers.d1d4} · latency
            every {freshness.tiers.d5}
          </Row>
          <Row label="Shards">
            {status.shards} · {lastTick?.tiers.bundleSlots ?? capacity.bundleSlots} bundle slots ·{' '}
            {lastTick?.splits ?? 0} splits in the last tick
          </Row>
          <Row label="Degrade step">
            {status.degradeStep === 0
              ? 'none'
              : `step ${status.degradeStep} of ${DEGRADE_STEPS.length}: ${DEGRADE_STEPS.slice(0, status.degradeStep).join(', ')} (the planned peak was over the soft cap)`}
          </Row>
          <Row label="Drift">
            {drift
              ? `${percent(drift[1])} for the hour from ${new Date(drift[0]).toISOString().slice(11, 16)} UTC${drift[1] > 0.01 ? ' (over 1%)' : ''}`
              : 'no settled hour yet'}
          </Row>
          <Row label="Gaps">
            {status.gaps.length === 0 ? (
              'none'
            ) : (
              <ul className="void-admin-insights-list">
                {status.gaps.slice(0, 5).map((gap) => (
                  <li key={`${gap.family}:${gap.from}`}>
                    {gap.family}: {new Date(gap.from).toISOString().slice(0, 16)} to{' '}
                    {new Date(gap.to).toISOString().slice(0, 16)} UTC
                  </li>
                ))}
                {status.gaps.length > 5 && <li>and {status.gaps.length - 5} more</li>}
              </ul>
            )}
          </Row>
          <Row label="Backlog">
            {formatNumber(Math.round(status.missingDays))} days to backfill · {status.listBacklog}{' '}
            list rebuilds · {status.newProjects} new projects · {status.boosts} deploy boosts
          </Row>
          <Row label="Custom reports">
            {status.tier2.dayCalls} of {formatNumber(capacity.tier2PerDay)} runs today ·{' '}
            {status.tier2.windowCalls} calls in the last 5 min
            {status.tier2.dueAt ? <> · next due {at(status.tier2.dueAt, tz)}</> : null}
          </Row>
          <Row label="Paused">
            {capacity.paused
              ? 'yes, by an administrator'
              : status.pausedUntil > now
                ? `rate limited by Cloudflare until ${new Date(status.pausedUntil).toISOString().slice(11, 16)} UTC`
                : 'no'}
          </Row>
        </TableBody>
      </Table>
    </AdminCard>
  );
}

const HELD_TEXT = {
  cap: 'stopped at the per-tick cap',
  budget: 'stopped: the 5-minute scheduled window was full',
  blocked: 'stopped: Cloudflare answered 429',
  time: 'stopped: it ran for 10 minutes; the rest waits for the next tick',
} as const;

function MeterCard({ status, capacity }: { status: Status; capacity: Capacity }) {
  const tick = status.lastTick;
  const window = capacity.scheduledWindow;
  const used = (tick?.windowCalls ?? 0) + status.tier2.windowCalls;
  const ratelimit = status.ratelimit;
  const lanes: Array<[string, { ok: number; failed: number } | null]> = tick
    ? [
        ['Requests (CORE)', tick.core],
        [
          'Hourly bundle (SETTLE and lists)',
          { ok: tick.settle.ok + tick.dims.ok, failed: tick.settle.failed + tick.dims.failed },
        ],
        ['Daily pass', tick.daily],
        ['Provisional lists', tick.provisional],
        ['New projects', tick.newProjects],
        ['Deploy boost', tick.boost],
        ['Catch-up and backfill', tick.catchUp],
        ['Custom reports', { ok: tick.tier2.ok, failed: tick.tier2.failed }],
      ]
    : [];
  return (
    <AdminCard
      title="Capacity"
      description={`Scheduled Analytics Engine calls per 5 minutes, against the ${window}-call scheduled window. The 300 user reads are separate.`}
      headerAccessory={
        tick?.overSoftCap ? <Badge label="Over soft cap" variant="warning" /> : undefined
      }
    >
      <ProgressBar
        label="Calls in the last 5 minutes"
        value={Math.min(used, window)}
        max={window}
        hasValueLabel
        formatValueLabel={() => `${used} of ${window}`}
        variant={used >= window ? 'error' : tick?.overSoftCap ? 'warning' : 'accent'}
        marks={[
          ...(tick
            ? [
                {
                  value: Math.min(tick.plannedPeak, window),
                  label: `Planned peak: ${tick.plannedPeak}`,
                },
              ]
            : []),
          {
            value: Math.min(capacity.insightsSoftCap, window),
            label: `Soft cap: ${capacity.insightsSoftCap}`,
          },
        ]}
      />
      <p>
        Planned peak {tick ? tick.plannedPeak : '-'} of a {capacity.insightsSoftCap}-call soft cap ·
        actual {used} ({tick?.windowCalls ?? 0} Insights, {status.tier2.windowCalls} custom reports)
        {tick?.held ? ` · last tick ${HELD_TEXT[tick.held]}` : ''}
      </p>
      <p>
        {ratelimit && ratelimit.remaining !== null
          ? `Ratelimit remaining: ${ratelimit.remaining} (header ${ratelimit.header})`
          : `No Ratelimit headers; fixed cap of ${Math.floor(window / 2)} calls per tick.`}
      </p>
      {tick && (
        <Table>
          <TableHead labels={['Lane (last tick)', 'Calls', 'Failed']} />
          <TableBody>
            {lanes.map(([label, count]) => (
              <TableRow key={label}>
                <TableCell>{label}</TableCell>
                <TableCell>{count ? count.ok + count.failed : 0}</TableCell>
                <TableCell>{count?.failed ?? 0}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </AdminCard>
  );
}

const CAPACITY_FIELDS = [
  ['scheduledWindow', 'Scheduled window (calls per 5 min)', 50, 300],
  ['insightsSoftCap', 'Insights soft cap (planned peak)', 1, 300],
  ['boostCap', 'Deploy boost calls per 5 min', 0, 300],
  ['tier2Per5Min', 'Custom report calls per 5 min', 0, 300],
  ['tier2PerDay', 'Custom report runs per day', 0, 100_000],
  ['catchupPer5Min', 'Catch-up calls per 5 min', 0, 300],
  ['bundleSlots', 'Bundle slots (10 or 11)', 10, 11],
  ['coreDailyRetentionDays', 'Daily rows kept (days)', 91, 181],
] as const;

function CapacityCard({ capacity, selfHosted }: { capacity: Capacity; selfHosted: boolean }) {
  return (
    <AdminCard
      title="Settings"
      description="Saved in the platform settings. The next tick uses them."
    >
      <SectionStack as="form" method="post" action={`${HOME}/settings`}>
        <div className="void-admin-plan-fields">
          {CAPACITY_FIELDS.map(([name, label, min, max]) => (
            <FormNumberInput
              key={name}
              label={label}
              name={name}
              initialValue={capacity[name]}
              min={min}
              max={max}
              required
            />
          ))}
        </div>
        <div className="void-admin-plan-fields">
          {(
            [
              ['Requests (CORE) every', 'coreTier', capacity.coreTier, CORE_TIERS],
              ['Lists every', 'd1d4Tier', capacity.dimsTier.d1d4, DIMS_TIERS],
              ['Latency lists every', 'd5Tier', capacity.dimsTier.d5, DIMS_TIERS],
            ] as const
          ).map(([label, name, value, tiers]) => (
            <FormSelector
              key={name}
              label={label}
              name={name}
              initialValue={value}
              options={tierOptions(tiers)}
            />
          ))}
        </div>
        <FormCheckbox
          label="Deploy boost: refresh a project's lists right after a deploy goes live"
          name="deployBoost"
          submitValue="yes"
          initialValue={capacity.deployBoost}
        />
        <FormCheckbox
          label={`Auto-approve custom reports within the owner's caps${selfHosted ? ' (off by default on self-hosted platforms)' : ''}`}
          name="autoApprove"
          submitValue="yes"
          initialValue={capacity.autoApprove}
        />
        <FormCheckbox
          label="Pause Insights (no rollups run)"
          name="paused"
          submitValue="yes"
          initialValue={capacity.paused}
        />
        <Button type="submit" label="Save settings" />
      </SectionStack>
    </AdminCard>
  );
}

export function ownerUsageText(owner: Tier2OwnerUsage): string {
  const reports =
    owner.caps.reports === 0
      ? `${owner.reports} running reports (no limit)`
      : `${owner.reports} of ${owner.caps.reports} running reports`;
  const runs =
    owner.caps.runsPerDay === 0
      ? `${formatNumber(owner.runsPerDay)} runs a day (no limit)`
      : `${formatNumber(owner.runsPerDay)} of ${formatNumber(owner.caps.runsPerDay)} runs a day`;
  return `${owner.login} (${owner.plan}): ${reports} · ${runs} · tiers ${owner.caps.tiers.join(', ')}`;
}

function ReportsSection({
  queue,
  active,
  selfHosted,
  tz,
}: {
  queue: ReadonlyArray<Tier2QueueEntry>;
  active: ReadonlyArray<Tier2ActiveEntry>;
  selfHosted: boolean;
  tz: string | undefined;
}) {
  return (
    <>
      <AdminCard
        title={`Waiting for review (${queue.length})`}
        description={
          selfHosted
            ? 'Self-hosted platforms review every report unless auto-approve is on. Approval is a cost check; the compiler keeps each report inside its project.'
            : 'Reports over the owner’s caps or the custom report share wait here. Approval is a cost check; the compiler keeps each report inside its project.'
        }
      >
        {queue.length === 0 && <p>No reports are waiting.</p>}
      </AdminCard>
      {queue.map((entry) => (
        <QueueCard key={entry.revisionId} entry={entry} tz={tz} />
      ))}
      <AdminCard title={`Approved reports (${active.length})`}>
        {active.length === 0 ? (
          <p>No approved reports.</p>
        ) : (
          <Table>
            <TableHead
              labels={['Report', 'Owner', 'Tier', 'Load', 'Last run', 'Next run', 'State', '']}
            />
            <TableBody>
              {active.map((report) => (
                <TableRow key={report.reportId}>
                  <TableCell>
                    <a
                      className="void-admin-resource-link void-admin-nowrap"
                      href={`/admin/projects/${report.projectId}#insights`}
                    >
                      {report.projectSlug}
                    </a>{' '}
                    / {report.reportName}
                  </TableCell>
                  <TableCell>{report.ownerLogin}</TableCell>
                  <TableCell>
                    {report.tier}
                    {report.windowSeconds ? `, ${windowText(report.windowSeconds)} window` : ''}
                  </TableCell>
                  <TableCell>{report.load.toFixed(2)} / 5 min</TableCell>
                  <RunCells report={report} tz={tz} />
                  <TableCell>
                    {report.pausedReason ? (
                      <Badge label={`paused (${report.pausedReason})`} variant="warning" />
                    ) : (
                      <Badge label="running" variant="success" />
                    )}
                    {report.consecutiveFailures > 0
                      ? ` ${report.consecutiveFailures} failures in a row`
                      : ''}
                  </TableCell>
                  <TableCell>
                    <ReportPauseForm
                      reportId={report.reportId}
                      paused={report.pausedReason !== null}
                    />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </AdminCard>
    </>
  );
}

/** The "Last run" and "Next run" cells of a report row. */
export function RunCells({
  report,
  tz,
}: {
  report: Pick<Tier2ActiveEntry, 'lastRunAt' | 'lastStatus' | 'nextRunAt' | 'pausedReason'>;
  tz: string | undefined;
}) {
  return (
    <>
      <TableCell>
        {report.lastRunAt ? (
          <>
            {report.lastStatus} · {formatDateTime(report.lastRunAt, tz)}
          </>
        ) : (
          '-'
        )}
      </TableCell>
      <TableCell>
        {report.nextRunAt && !report.pausedReason ? formatDateTime(report.nextRunAt, tz) : '-'}
      </TableCell>
    </>
  );
}

export function ReportPauseForm({
  reportId,
  paused,
  back,
}: {
  reportId: string;
  paused: boolean;
  back?: 'project';
}) {
  return (
    <form method="post" action={`${REPORTS}/${reportId}/${paused ? 'resume' : 'pause'}`}>
      {back && <input type="hidden" name="back" value={back} />}
      <Button type="submit" label={paused ? 'Resume' : 'Pause'} variant="secondary" size="sm" />
    </form>
  );
}

function QueueCard({ entry, tz }: { entry: Tier2QueueEntry; tz: string | undefined }) {
  const estimate = entry.estimate;
  const base = `${REPORTS}/${entry.reportId}/revisions/${entry.revisionId}`;
  return (
    <AdminCard title={`${entry.projectSlug} / ${entry.reportName}`} headingLevel={3}>
      <Table className="void-admin-detail-table">
        <TableBody>
          <Row label="Revision">
            <code>{entry.revisionId}</code>
            {entry.running ? ' (an earlier approved revision keeps running)' : ''}
          </Row>
          <Row label="Submitted">
            {entry.submittedAt ? formatDateTime(entry.submittedAt, tz) : '-'}
          </Row>
          <Row label="Asked for">
            every {entry.tier}, {windowText(entry.windowSeconds)} window
          </Row>
          <Row label="Estimate">
            {estimate === null
              ? 'none'
              : estimate.error
                ? `failed: ${estimate.error}`
                : `${formatNumber(estimate.runsPerDay)} runs a day · ${estimate.storedRows === null ? '?' : formatNumber(estimate.storedRows)} stored rows read (${estimate.represented === null ? '?' : formatNumber(estimate.represented)} requests) · ${estimate.elapsedMs === null ? '?' : `${estimate.elapsedMs} ms`}`}
          </Row>
          <Row label="Owner">
            <a className="void-admin-resource-link" href={`/admin/users/${entry.owner.ownerId}`}>
              {entry.owner.login}
            </a>
            {` · ${ownerUsageText(entry.owner)}`}
          </Row>
          <Row label="Sensitive columns">
            {entry.sensitiveColumns.length === 0 ? 'none' : entry.sensitiveColumns.join(', ')}
          </Row>
        </TableBody>
      </Table>
      <pre className="void-admin-insights-sql">
        <code>{entry.sql}</code>
      </pre>
      <details>
        <summary>Compiled SQL</summary>
        <pre className="void-admin-insights-sql">
          <code>{entry.compiledSql}</code>
        </pre>
      </details>
      <div className="void-admin-insights-review">
        <SectionStack as="form" method="post" action={`${base}/approve`}>
          <div className="void-admin-zero-trust-actions">
            <FormSelector
              label="Tier"
              name="tier"
              initialValue={entry.tier}
              options={tierOptions(ALL_TIERS)}
              width={120}
            />
            <FormTextInput
              label="Window"
              name="window"
              initialValue={windowText(entry.windowSeconds)}
              maxLength={6}
              width={120}
              required
            />
            <FormNumberInput
              label="Row cap"
              name="rowCap"
              initialValue={MAX_ROW_CAP}
              min={1}
              max={MAX_ROW_CAP}
              width={160}
              required
            />
          </div>
          <Button type="submit" label="Approve" />
        </SectionStack>
        <SectionStack as="form" method="post" action={`${base}/reject`}>
          <FormTextArea label="Note for the owner" name="note" required />
          <Button type="submit" label="Reject" variant="secondary" />
        </SectionStack>
      </div>
    </AdminCard>
  );
}
