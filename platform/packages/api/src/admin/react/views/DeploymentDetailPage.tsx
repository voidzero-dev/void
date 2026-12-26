/** @jsxImportSource react */

import { Button } from '@nkzw/design';
import { Link } from '@void/react';
import { useRequest, useView } from 'react-fate';
import { DeploymentDetailView, deploymentDetailRequest, pageMode } from '../../fate/views.ts';
import type { AdminPageProps } from '../page-utils.ts';
import { AdminTable } from './AdminTable.tsx';
import { CopyButton } from './CopyButton.tsx';
import { DeploymentLogs } from './DeploymentLogs.tsx';
import { DeploymentManifestCard } from './DeploymentManifestCard.tsx';
import { DeploymentStatus, displayStatus } from './DeploymentTable.tsx';
import { formatDateTime } from './format.ts';
import { Layout } from './Layout.tsx';
import { SectionStack } from './SectionStack.tsx';

export function DeploymentDetailPage({ path, platformName, username }: AdminPageProps) {
  const { deploymentDetail: ref } = useRequest(deploymentDetailRequest(path), {
    mode: pageMode.activity,
  });
  const pageData = useView(DeploymentDetailView, ref);
  if (!pageData || !ref) {
    throw new Error('Deployment data is unavailable.');
  }
  const { deployment, project, canCancel, tz } = pageData;
  const { manifest, manifestJson } = pageData;
  const status = displayStatus(deployment, project?.active_deployment_id);
  return (
    <Layout platformName={platformName} title={`Deployment ${deployment.id}`} username={username}>
      <h1>Deployment {deployment.id}</h1>

      {canCancel && (
        <SectionStack>
          <h2>Deploy Control</h2>
          <form
            method="post"
            action={`/admin/deployments/${deployment.id}/cancel`}
            data-confirm={`Cancel deployment "${deployment.id}"?`}
          >
            <Button type="submit" variant="quiet" tone="danger">
              Cancel Deploy
            </Button>
          </form>
        </SectionStack>
      )}

      {(deployment.status === 'failed' || deployment.status === 'canceled') &&
        deployment.error_message && (
          <SectionStack>
            <h2>Error</h2>
            <pre>{deployment.error_message}</pre>
            <p>
              <CopyButton text={deployment.error_message} label="Copy error" />
            </p>
          </SectionStack>
        )}

      <AdminTable className="void-admin-detail-table">
        <tbody>
          <tr>
            <th>ID</th>
            <td>{deployment.id}</td>
            <th>Project</th>
            <td>
              {project ? (
                <Link className="void-admin-resource-link" href={`/admin/projects/${project.id}`}>
                  {project.slug}
                </Link>
              ) : (
                deployment.project_id
              )}
            </td>
          </tr>
          <tr>
            <th>Status</th>
            <td>
              <DeploymentStatus status={status} />
            </td>
            <th>Source</th>
            <td>{deployment.source ?? '-'}</td>
          </tr>
          <tr>
            <th>Commit</th>
            <td>{deployment.commit ?? '-'}</td>
            <th>Created</th>
            <td>{formatDateTime(deployment.created_at, tz)}</td>
          </tr>
          <tr>
            <th>Deployed</th>
            <td>{deployment.deployed_at ? formatDateTime(deployment.deployed_at, tz) : '-'}</td>
            <th>Type</th>
            <td>{project?.type ?? '-'}</td>
          </tr>
          <tr>
            <th>CLI Version</th>
            <td>{deployment.cli_version ?? '-'}</td>
            <th /> <td />
          </tr>
        </tbody>
      </AdminTable>

      {manifest && <DeploymentManifestCard manifest={manifest} manifestJson={manifestJson} />}

      {deployment.status === 'live' && project && (
        <DeploymentLogs key={deployment.id} deploymentId={deployment.id} deploymentRef={ref} />
      )}
    </Layout>
  );
}
