/** @jsxImportSource react */

import { Tooltip } from '@nkzw/design';
import { Link } from '@void/react';
import type { DeploymentHistoryRow } from '../../../db/deployments.ts';
import type { Deployment } from '../../../types.ts';
import { AdminTable } from './AdminTable.tsx';
import { CopyButton } from './CopyButton.tsx';
import { formatDateTime } from './format.ts';
import { StatusBadge } from './StatusBadge.tsx';

type DeploymentRow = DeploymentHistoryRow & {
  project_slug?: string | null;
  active_deployment_id?: string | null;
};

export function displayStatus(
  d: Pick<Deployment, 'id' | 'retained' | 'status'>,
  activeDeploymentId: string | null | undefined,
): string {
  if (d.status === 'failed') {
    return 'failed';
  }
  if (d.status !== 'live') {
    return d.status;
  }
  if (d.id === activeDeploymentId) {
    return 'live';
  }
  if (d.retained) {
    return 'retained';
  }
  return 'evicted';
}

export function DeploymentStatus({ status }: { status: string }) {
  return (
    <StatusBadge
      label={status}
      variant={
        status === 'failed' || status === 'canceled'
          ? 'error'
          : status === 'live' || status === 'retained'
            ? 'success'
            : status === 'canceling'
              ? 'warning'
              : 'neutral'
      }
    />
  );
}

export function DeploymentTable({
  deployments,
  activeDeploymentId,
  showProject,
  tz,
}: {
  deployments: ReadonlyArray<DeploymentRow>;
  activeDeploymentId?: string | null;
  showProject?: boolean;
  tz?: string;
}) {
  if (deployments.length === 0) {
    return (
      <p>
        <em>No deployments found.</em>
      </p>
    );
  }

  return (
    <AdminTable className="void-admin-deployments-table">
      <thead>
        <tr>
          <th>ID</th>
          {showProject && <th>Project</th>}
          <th>Status</th>
          <th>Source</th>
          <th>CLI</th>
          <th>Commit</th>
          <th>Error</th>
          <th>Created</th>
        </tr>
      </thead>
      <tbody>
        {deployments.map((d) => {
          const status = displayStatus(d, activeDeploymentId ?? d.active_deployment_id);
          return (
            <tr key={d.id}>
              <td>
                <Link
                  className="void-admin-resource-link void-admin-deployment-link"
                  href={`/admin/deployments/${d.id}`}
                  title={d.id}
                >
                  {d.id}
                </Link>
              </td>
              {showProject && (
                <td>
                  {d.project_slug ? (
                    <Link
                      className="void-admin-resource-link void-admin-deployment-link"
                      href={`/admin/projects/${d.project_id}`}
                      title={d.project_slug}
                    >
                      {d.project_slug}
                    </Link>
                  ) : (
                    '-'
                  )}
                </td>
              )}
              <td>
                <DeploymentStatus status={status} />
              </td>
              <td>{d.source ?? '-'}</td>
              <td>{d.cli_version ?? '-'}</td>
              <td>{d.commit?.slice(0, 7) ?? '-'}</td>
              <td>
                {d.error_message ? (
                  <div className="void-admin-deployment-error">
                    <Tooltip content={d.error_message} disabled={!d.error_message}>
                      <span className="void-admin-deployment-error-message" tabIndex={0}>
                        {d.error_message}
                      </span>
                    </Tooltip>
                    <CopyButton text={d.error_message} />
                  </div>
                ) : (
                  '-'
                )}
              </td>
              <td>{formatDateTime(d.created_at, tz)}</td>
            </tr>
          );
        })}
      </tbody>
    </AdminTable>
  );
}
