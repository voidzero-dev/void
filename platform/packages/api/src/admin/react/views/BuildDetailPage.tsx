/** @jsxImportSource react */

import { Link } from '@void/react';
import { useRequest, useView } from 'react-fate';
import { BuildDetailView, buildDetailRequest, pageMode } from '../../fate/views.ts';
import type { AdminPageProps } from '../page-utils.ts';
import { AdminTable } from './AdminTable.tsx';
import { BuildLogs } from './BuildLogs.tsx';
import { BuildStatus } from './BuildTable.tsx';
import { formatDateTime } from './format.ts';
import { Layout } from './Layout.tsx';
import { SectionStack } from './SectionStack.tsx';

export function BuildDetailPage({ path, platformName, username }: AdminPageProps) {
  const { buildDetail: ref } = useRequest(buildDetailRequest(path), {
    mode: pageMode.activity,
  });
  const pageData = useView(BuildDetailView, ref);
  if (!pageData) {
    throw new Error('Build data is unavailable.');
  }
  const { build, tz } = pageData;
  return (
    <Layout platformName={platformName} title={`Build ${build.id}`} username={username}>
      <SectionStack>
        <h1>Build {build.id}</h1>

        <AdminTable className="void-admin-detail-table">
          <tbody>
            <tr>
              <th>Status</th>
              <td>
                <BuildStatus status={build.status} />
              </td>
            </tr>
            <tr>
              <th>Project</th>
              <td>
                <Link
                  className="void-admin-resource-link"
                  href={`/admin/projects/${build.project_id}`}
                >
                  {build.project_id}
                </Link>
              </td>
            </tr>
            <tr>
              <th>Executor</th>
              <td>{build.executor}</td>
            </tr>
            <tr>
              <th>Instance Type</th>
              <td>{build.instance_type ?? '-'}</td>
            </tr>
            <tr>
              <th>Commit</th>
              <td>{build.commit_sha ? build.commit_sha.slice(0, 7) : '-'}</td>
            </tr>
            <tr>
              <th>Branch</th>
              <td>{build.branch ?? '-'}</td>
            </tr>
            <tr>
              <th>Deployment</th>
              <td>
                {build.deployment_id ? (
                  <Link
                    className="void-admin-resource-link"
                    href={`/admin/deployments/${build.deployment_id}`}
                  >
                    {build.deployment_id}
                  </Link>
                ) : (
                  '-'
                )}
              </td>
            </tr>
            {build.error ? (
              <tr>
                <th>Error</th>
                <td>
                  <span
                    style={{
                      color: 'var(--nkzw-danger)',
                      maxWidth: '600px',
                      display: 'inline-block',
                      wordBreak: 'break-word',
                    }}
                  >
                    {build.error}
                  </span>
                </td>
              </tr>
            ) : null}
            <tr>
              <th>Exit Code</th>
              <td>{build.exit_code ?? '-'}</td>
            </tr>
            <tr>
              <th>Started</th>
              <td>{build.started_at ? formatDateTime(build.started_at, tz) : '-'}</td>
            </tr>
            <tr>
              <th>Completed</th>
              <td>{build.completed_at ? formatDateTime(build.completed_at, tz) : '-'}</td>
            </tr>
            <tr>
              <th>Created</th>
              <td>{formatDateTime(build.created_at, tz)}</td>
            </tr>
          </tbody>
        </AdminTable>
      </SectionStack>

      {build.executor === 'container' ? (
        <BuildLogs build={build} path={path} />
      ) : (
        <SectionStack>
          <h2>Build Logs</h2>
          {build.logs_url ? (
            <a
              target="_blank"
              rel="noopener noreferrer"
              href={build.logs_url}
              className="nkzw-button"
              data-variant="quiet"
            >
              View logs on GitHub ↗
            </a>
          ) : (
            <p>
              <em>No external logs available.</em>
            </p>
          )}
        </SectionStack>
      )}
    </Layout>
  );
}
