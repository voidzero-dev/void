/** @jsxImportSource react */

import { useRequest, useView } from 'react-fate';
import type { CliVersionDeploymentStats } from '../../../db.ts';
import { CliVersionsView, cliVersionsRequest, pageMode } from '../../fate/views.ts';
import type { AdminPageProps } from '../page-utils.ts';
import { AdminTable } from './AdminTable.tsx';
import { formatDateTime, formatNumber } from './format.ts';
import { Layout } from './Layout.tsx';
import { SectionStack } from './SectionStack.tsx';

function CliVersionTable({
  rows,
  title,
  tz,
}: {
  rows: ReadonlyArray<CliVersionDeploymentStats>;
  title: string;
  tz?: string;
}) {
  return (
    <SectionStack>
      <h2>{title}</h2>
      {rows.length === 0 ? (
        <p>
          <em>No deployments found.</em>
        </p>
      ) : (
        <AdminTable>
          <thead>
            <tr>
              <th>Version</th>
              <th>Deploys</th>
              <th>Projects</th>
              <th>Users</th>
              <th>First Seen</th>
              <th>Last Seen</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.cli_version ?? 'unknown'}>
                <td>{row.cli_version ?? 'unknown'}</td>
                <td>{formatNumber(row.deployments)}</td>
                <td>{formatNumber(row.projects)}</td>
                <td>{formatNumber(row.users)}</td>
                <td>{formatDateTime(row.first_seen, tz)}</td>
                <td>{formatDateTime(row.last_seen, tz)}</td>
              </tr>
            ))}
          </tbody>
        </AdminTable>
      )}
    </SectionStack>
  );
}

export function CliVersionsPage({ path, platformName, username }: AdminPageProps) {
  const { cliVersions: ref } = useRequest(cliVersionsRequest(path), {
    mode: pageMode.catalog,
  });
  const pageData = useView(CliVersionsView, ref);
  if (!pageData) {
    throw new Error('CLI version data is unavailable.');
  }
  const { allTime, last30Days, tz } = pageData;
  return (
    <Layout platformName={platformName} title="CLI Versions" username={username}>
      <h1>CLI Versions</h1>
      <CliVersionTable rows={last30Days} title="Last 30 Days" tz={tz} />
      <CliVersionTable rows={allTime} title="All Time" tz={tz} />
    </Layout>
  );
}
