/** @jsxImportSource react */

import { Link } from '@void/react';
import type { Project } from '../../../types.ts';
import { AdminTable } from './AdminTable.tsx';
import { formatDateTime } from './format.ts';
import { ProjectUrlLink } from './ProjectUrlLink.tsx';

export type ProjectRow = Project & {
  url?: string;
  owner_login: string | null;
  last_deploy: string | null;
  last_deploy_id: string | null;
  last_deploy_status: string | null;
};

export function ProjectsTable({
  projects,
  siteDomain,
  tz,
}: {
  projects: ReadonlyArray<ProjectRow>;
  siteDomain: string;
  tz?: string;
}) {
  return (
    <>
      <AdminTable className="void-admin-projects-table">
        <thead>
          <tr>
            <th>Name</th>
            <th>URL</th>
            <th>Owner</th>
            <th>Type</th>
            <th>Created</th>
            <th>Last Deploy</th>
          </tr>
        </thead>
        <tbody>
          {projects.map((p) => (
            <tr key={p.id}>
              <td>
                <Link className="void-admin-resource-link" href={`/admin/projects/${p.id}`}>
                  {p.slug}
                </Link>
              </td>
              <td>
                <ProjectUrlLink url={p.url ?? `https://${p.slug}.${siteDomain}`} />
              </td>
              <td>
                {p.owner_login ? (
                  <Link className="void-admin-resource-link" href={`/admin/users/${p.user_id}`}>
                    {p.owner_login}
                  </Link>
                ) : (
                  '-'
                )}
              </td>
              <td>{p.type}</td>
              <td>{formatDateTime(p.created_at, tz)}</td>
              <td>
                {p.last_deploy ? (
                  <>
                    <span
                      style={{
                        display: 'inline-block',
                        width: 8,
                        height: 8,
                        borderRadius: '50%',
                        marginRight: 10,
                        verticalAlign: 'middle',
                        background:
                          p.last_deploy_status === 'failed'
                            ? 'var(--nkzw-danger)'
                            : 'var(--nkzw-success)',
                      }}
                    />
                    {p.last_deploy_id ? (
                      <Link href={`/admin/deployments/${p.last_deploy_id}`}>
                        {formatDateTime(p.last_deploy, tz)}
                      </Link>
                    ) : (
                      formatDateTime(p.last_deploy, tz)
                    )}
                  </>
                ) : (
                  '-'
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </AdminTable>
      {projects.length === 0 && (
        <p>
          <em>No projects found.</em>
        </p>
      )}
    </>
  );
}
