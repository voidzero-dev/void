/** @jsxImportSource react */

import { Badge } from '@astryxdesign/core/Badge';
import { Table, TableBody, TableCell, TableRow } from '@astryxdesign/core/Table';
import type { ProjectInsights } from '../../insights-data.ts';
import { formatDateTime, formatNumber } from './format.ts';
import { ownerUsageText, ReportPauseForm, Row, RunCells } from './InsightsPage.tsx';
import { TableHead } from './ProjectSecuritySection.tsx';
import { SectionStack } from './SectionStack.tsx';

/** What an administrator can see and pause for one project (`/admin/projects/:id#insights`). */
export function ProjectInsightsSection({
  insights,
  tz,
}: {
  insights: ProjectInsights;
  tz: string | undefined;
}) {
  const { rows, reports, owner } = insights;
  return (
    <SectionStack id="insights">
      <h2>Insights</h2>
      <Table className="void-admin-detail-table">
        <TableBody>
          <Row label="Data through">
            {insights.lastDataAt ? formatDateTime(insights.lastDataAt, tz) : 'no rollups yet'}
          </Row>
          <Row label="Rows stored">
            {formatNumber(rows.core)} request rows · {formatNumber(rows.dims)} list rows ·{' '}
            {formatNumber(rows.lists)} 30d/90d lists
          </Row>
          <Row label="Owner custom reports">{owner ? ownerUsageText(owner) : '-'}</Row>
        </TableBody>
      </Table>
      <h3>Custom reports ({reports.length})</h3>
      {reports.length === 0 ? (
        <p>
          <em>No custom reports.</em>
        </p>
      ) : (
        <Table>
          <TableHead labels={['Report', 'State', 'Tier', 'Last run', 'Next run', '']} />
          <TableBody>
            {reports.map((report) => (
              <TableRow key={report.id}>
                <TableCell>{report.name}</TableCell>
                <TableCell>
                  <Badge
                    label={report.pausedReason ? `paused (${report.pausedReason})` : report.state}
                    variant={
                      report.pausedReason
                        ? 'warning'
                        : report.state === 'active'
                          ? 'success'
                          : 'neutral'
                    }
                  />
                  {report.consecutiveFailures > 0
                    ? ` ${report.consecutiveFailures} failures in a row`
                    : ''}
                  {report.pendingRevisionId && (
                    <>
                      {' '}
                      <a className="void-admin-resource-link" href="/admin/insights/reports">
                        review
                      </a>
                    </>
                  )}
                </TableCell>
                <TableCell>{report.tier ?? '-'}</TableCell>
                <RunCells report={report} tz={tz} />
                <TableCell>
                  {report.approved && (
                    <ReportPauseForm
                      reportId={report.id}
                      paused={report.pausedReason !== null}
                      back="project"
                    />
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </SectionStack>
  );
}
