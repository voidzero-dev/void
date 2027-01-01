/** @jsxImportSource react */

import { Shimmer } from '@nkzw/design';
import { Link } from '@void/react';
import { FolderKanban, Rocket, Users } from 'lucide-react';
import { Component, Suspense, useSyncExternalStore } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { useListView, useRequest, useView } from 'react-fate';
import type { Deferred, ViewRef } from 'react-fate';
import { DashboardView, dashboardRequest, TopProjectView, pageMode } from '../../fate/views.ts';
import { AdminCard } from './AdminCard.tsx';
import { AdminTable } from './AdminTable.tsx';
import { DeploymentTable } from './DeploymentTable.tsx';
import { formatDateTime, formatNumber } from './format.ts';
import { Layout } from './Layout.tsx';
import { NewVersionNotice } from './NewVersionNotice.tsx';
import { PageStack } from './PageStack.tsx';
import { ProjectsTable } from './ProjectsTable.tsx';
import { ProjectUrlLink } from './ProjectUrlLink.tsx';
import { SystemStatusCard } from './SystemStatusCard.tsx';

const AdminSuspense = Suspense as (props: {
  children: ReactNode;
  fallback: ReactNode;
}) => ReactElement;
const subscribeToClientRender = () => () => {};
const isClientRender = () => true;
const isServerRender = () => false;

type DashboardProps = Readonly<{
  platformName: string;
  username?: string;
  healthCheckNames: ReadonlyArray<string>;
}>;

function formatBytes(bytes: number) {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unitIndex = -1;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unitIndex]}`;
}

function TopProjectsWidget({
  topProjects,
  siteDomain,
  tz,
}: {
  topProjects: Deferred<{ items: ReadonlyArray<{ node: ViewRef<'AdminTopProject'> }> }>;
  siteDomain: string;
  tz?: string;
}) {
  const [projects] = useListView({ items: { node: TopProjectView } }, topProjects);
  return projects.length > 0 ? (
    <AdminTable className="void-admin-top-projects-table">
      <thead>
        <tr>
          <th>#</th>
          <th>Project</th>
          <th>Owner</th>
          <th>Requests</th>
          <th>Bandwidth</th>
          <th>Last Seen</th>
        </tr>
      </thead>
      <tbody>
        {projects.map(({ node }, index) => (
          <TopProjectTableRow
            key={node.id}
            projectRef={node}
            index={index}
            siteDomain={siteDomain}
            tz={tz}
          />
        ))}
      </tbody>
    </AdminTable>
  ) : (
    <span className="nkzw-hint">No recent project traffic in the last hour.</span>
  );
}

function TopProjectTableRow({
  projectRef,
  index,
  siteDomain,
  tz,
}: {
  projectRef: ViewRef<'AdminTopProject'>;
  index: number;
  siteDomain: string;
  tz?: string;
}) {
  const project = useView(TopProjectView, projectRef);
  return (
    <tr>
      <td>{index + 1}</td>
      <td>
        <div className="void-admin-top-project">
          <div className="void-admin-top-project-heading">
            <Link
              className="void-admin-resource-link void-admin-top-project-name"
              href={`/admin/projects/${project.id}`}
              title={project.slug}
            >
              {project.slug}
            </Link>
            <span className="void-admin-top-project-type">{project.type}</span>
          </div>
          <div className="void-admin-top-project-meta">
            <ProjectUrlLink url={project.url ?? `https://${project.slug}.${siteDomain}`} />
          </div>
        </div>
      </td>
      <td>
        {project.owner_login ? (
          <Link className="void-admin-resource-link" href={`/admin/users/${project.user_id}`}>
            {project.owner_login}
          </Link>
        ) : (
          '-'
        )}
      </td>
      <td>{formatNumber(project.requests)}</td>
      <td>{formatBytes(project.bandwidthBytes)}</td>
      <td>{formatDateTime(project.lastSeen, tz)}</td>
    </tr>
  );
}

class TrafficBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? (
      <span className="nkzw-hint">Traffic data is unavailable.</span>
    ) : (
      this.props.children
    );
  }
}

function DeferredTopProjects({
  topProjects,
  siteDomain,
  tz,
}: {
  topProjects: Deferred<{ items: ReadonlyArray<{ node: ViewRef<'AdminTopProject'> }> }>;
  siteDomain: string;
  tz?: string;
}) {
  const mounted = useSyncExternalStore(subscribeToClientRender, isClientRender, isServerRender);
  const fallback = (
    <div className="void-admin-card-loading">
      <Shimmer loading style={{ width: '100%', height: 48 }}>
        {null}
      </Shimmer>
      <Shimmer loading style={{ width: '100%', height: 48 }}>
        {null}
      </Shimmer>
    </div>
  );
  if (!mounted) {
    return fallback;
  }
  return (
    <TrafficBoundary>
      <AdminSuspense fallback={fallback}>
        <TopProjectsWidget topProjects={topProjects} siteDomain={siteDomain} tz={tz} />
      </AdminSuspense>
    </TrafficBoundary>
  );
}

export function DashboardPage({ platformName, username, healthCheckNames }: DashboardProps) {
  const { dashboard: dashboardRef } = useRequest(dashboardRequest, {
    mode: pageMode.dashboard,
  });
  const dashboard = useView(DashboardView, dashboardRef);
  if (!dashboard) {
    throw new Error('Dashboard data is unavailable.');
  }
  return (
    <Layout platformName={platformName} title="Dashboard" username={username}>
      <h1>Dashboard</h1>
      <NewVersionNotice tz={dashboard.tz} />
      <SystemStatusCard checkNames={healthCheckNames} />
      <div className="void-admin-metrics">
        <AdminCard
          title="Users"
          titleIcon={<Users size={17} aria-hidden="true" />}
          href="/admin/users"
        >
          <span className="void-metric">{formatNumber(dashboard.userCount)}</span>
        </AdminCard>
        <AdminCard
          title="Projects"
          titleIcon={<FolderKanban size={17} aria-hidden="true" />}
          href="/admin/projects"
        >
          <span className="void-metric">{formatNumber(dashboard.projectCount)}</span>
        </AdminCard>
        <AdminCard
          title="Deployments"
          titleIcon={<Rocket size={17} aria-hidden="true" />}
          href="/admin/deployments"
        >
          <span className="void-metric">{formatNumber(dashboard.deploymentCount)}</span>
        </AdminCard>
      </div>
      <PageStack className="void-admin-dashboard-sections">
        <AdminCard title="Top Projects by Traffic (last hour)">
          <DeferredTopProjects
            topProjects={dashboard.topProjects}
            siteDomain={dashboard.siteDomain}
            tz={dashboard.tz}
          />
        </AdminCard>
        <AdminCard title="Latest Projects">
          <ProjectsTable
            projects={dashboard.projects}
            siteDomain={dashboard.siteDomain}
            tz={dashboard.tz}
          />
        </AdminCard>
        <AdminCard title="Latest Deployments">
          <DeploymentTable deployments={dashboard.deployments} showProject tz={dashboard.tz} />
        </AdminCard>
      </PageStack>
    </Layout>
  );
}
