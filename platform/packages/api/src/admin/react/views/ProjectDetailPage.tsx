/** @jsxImportSource react */

import { Button } from '@nkzw/design';
import { Link } from '@void/react';
import { useCallback } from 'react';
import { useFateClient, useRefetch, useRequest, useView } from 'react-fate';
import type { ProjectDomainStatus } from '../../../project-domain.ts';
import { ProjectDetailView, projectDetailRequest, pageMode } from '../../fate/views.ts';
import type { AdminPageProps } from '../page-utils.ts';
import { useResettableState } from '../use-resettable-state.ts';
import { AdminTable } from './AdminTable.tsx';
import { BuildTable } from './BuildTable.tsx';
import { DeploymentTable } from './DeploymentTable.tsx';
import { formatAiLoggingStatus, formatDateTime } from './format.ts';
import { Layout } from './Layout.tsx';
import { ProjectDomainSection } from './ProjectDomainSection.tsx';
import { ProjectOwnerTransferSection } from './ProjectOwnerTransferSection.tsx';
import { ProjectSecuritySection } from './ProjectSecuritySection.tsx';
import { ProjectTeamSection } from './ProjectTeamSection.tsx';
import { ProjectUrlLink } from './ProjectUrlLink.tsx';
import { ProjectZeroTrustSection } from './ProjectZeroTrustSection.tsx';
import { SectionStack } from './SectionStack.tsx';
export function ProjectDetailPage({ path, platformName, username }: AdminPageProps) {
  const { projectDetail: ref } = useRequest(projectDetailRequest(path), {
    mode: pageMode.detail,
  });
  const pageData = useView(ProjectDetailView, ref);
  if (!pageData || !ref) {
    throw new Error('Project data is unavailable.');
  }
  const {
    project,
    deployments,
    resources,
    owner,
    teamMembers,
    pendingTeamInvitations,
    domains,
    projectDomain: loadedProjectDomain,
    builds,
    zeroTrust,
    security,
    aiLogging,
    cfAccountId,
    deployUrl,
    tz,
  } = pageData;
  const [projectDomain, setProjectDomain] = useResettableState(loadedProjectDomain);
  const fate = useFateClient();
  const refetch = useRefetch(projectDetailRequest(path));
  /**
   * Show the domain after a change, and load the project again. Otherwise the next visit to this page
   * shows the earlier domain from the cache. A response from before the change is ignored.
   */
  const changeProjectDomain = useCallback(
    (domain: ProjectDomainStatus | null) => {
      setProjectDomain(domain);
      fate.invalidate([ref]);
      // If this fails, the next visit loads the project.
      refetch().catch(() => {});
    },
    [fate, ref, refetch, setProjectDomain],
  );
  return (
    <Layout platformName={platformName} title={project.slug} username={username}>
      <SectionStack>
        <h1>{project.slug}</h1>

        <AdminTable className="void-admin-detail-table">
          <tbody>
            <tr>
              <th>ID</th>
              <td>{project.id}</td>
            </tr>
            <tr>
              <th>Name</th>
              <td>{project.slug}</td>
            </tr>
            <tr>
              <th>URL</th>
              <td>
                <ProjectUrlLink url={deployUrl} />
              </td>
            </tr>
            {projectDomain && (
              <tr>
                <th>Project Domain</th>
                <td>
                  <ProjectUrlLink url={`https://${projectDomain.hostname}`} /> (
                  {projectDomain.setup.activatedAt ? 'active' : 'pending'})
                </td>
              </tr>
            )}
            <tr>
              <th>Custom Domain</th>
              <td>
                {domains.map((d) => (
                  <span key={d.id}>
                    <ProjectUrlLink url={`https://${d.hostname}`} /> ({d.status}){' '}
                  </span>
                ))}
                {domains.length === 0 && <>—</>}
              </td>
            </tr>
            <tr>
              <th>Owner</th>
              <td>
                {owner ? (
                  <Link className="void-admin-resource-link" href={`/admin/users/${owner.id}`}>
                    {owner.login}
                  </Link>
                ) : (
                  project.user_id
                )}
              </td>
            </tr>
            <tr>
              <th>Type</th>
              <td>{project.type}</td>
            </tr>
            <tr>
              <th>Email</th>
              <td>
                <Link className="void-admin-resource-link" href={`/admin/email/${project.id}`}>
                  usage, limits, destinations
                </Link>
              </td>
            </tr>
            <tr>
              <th>AI Gateway logging</th>
              <td>{formatAiLoggingStatus(aiLogging)}</td>
            </tr>
            <tr>
              <th>Created</th>
              <td>{formatDateTime(project.created_at, tz)}</td>
            </tr>
          </tbody>
        </AdminTable>
      </SectionStack>

      <SectionStack>
        <h2>Resources ({resources.length})</h2>
        {resources.length > 0 ? (
          <AdminTable>
            <thead>
              <tr>
                <th>Type</th>
                <th>Binding</th>
                <th>CF ID</th>
              </tr>
            </thead>
            <tbody>
              {resources.map((r) => (
                <tr key={r.id}>
                  <td>{r.type === 'flagship' ? 'Feature flags' : r.type}</td>
                  <td>{r.binding_name}</td>
                  <td>
                    {cfAccountId && (r.type === 'd1' || r.type === 'kv' || r.type === 'r2') ? (
                      <a
                        href={
                          r.type === 'd1'
                            ? `https://dash.cloudflare.com/${cfAccountId}/workers/d1/databases/${r.cf_id}/metrics`
                            : r.type === 'kv'
                              ? `https://dash.cloudflare.com/${cfAccountId}/workers/kv/namespaces/${r.cf_id}/metrics`
                              : `https://dash.cloudflare.com/${cfAccountId}/r2/default/buckets/${r.cf_id}`
                        }
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {r.cf_id}
                      </a>
                    ) : (
                      r.cf_id
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </AdminTable>
        ) : (
          <p>
            <em>No resources provisioned.</em>
          </p>
        )}
      </SectionStack>

      <SectionStack>
        <h2>Recent Deployments ({deployments.length})</h2>
        <DeploymentTable
          deployments={deployments}
          activeDeploymentId={project.active_deployment_id}
          tz={tz}
        />
      </SectionStack>

      <SectionStack>
        <h2>Builds ({builds.length})</h2>
        <BuildTable builds={builds} tz={tz} />
      </SectionStack>

      <ProjectDomainSection
        projectId={project.id}
        domain={projectDomain}
        onDomainChange={changeProjectDomain}
        tz={tz}
      />

      <ProjectZeroTrustSection projectId={project.id} zeroTrust={zeroTrust} />

      {!security.ok ? (
        <SectionStack id="security">
          <h2>Security</h2>
          <p role="status">Security details are unavailable.</p>
        </SectionStack>
      ) : (
        security.value && (
          <ProjectSecuritySection
            projectId={project.id}
            security={security.value}
            gate={zeroTrust.gate}
            tz={tz}
          />
        )
      )}

      <ProjectTeamSection
        projectId={project.id}
        owner={owner}
        members={teamMembers}
        invitations={pendingTeamInvitations}
        tz={tz}
      />

      <ProjectOwnerTransferSection projectId={project.id} />

      <SectionStack>
        <h2>Danger Zone</h2>
        <form
          method="post"
          action={`/admin/projects/${project.id}/delete`}
          data-confirm={`Permanently delete project "${project.slug}" and all its resources? This cannot be undone.${projectDomain?.oldSubdomains ? ` Then delete the certificate for ${projectDomain.oldSubdomains} in Cloudflare. Otherwise the next project with this name can use these subdomains.` : ''}`}
        >
          <Button type="submit" variant="quiet" tone="danger">
            Delete Project
          </Button>
        </form>
      </SectionStack>
    </Layout>
  );
}
