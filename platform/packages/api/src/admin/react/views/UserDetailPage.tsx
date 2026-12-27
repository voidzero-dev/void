/** @jsxImportSource react */

import { Avatar, Button, Progress } from '@nkzw/design';
import { Link } from '@void/react';
import { useRequest, useView } from 'react-fate';
import { UserDetailView, userDetailRequest, pageMode } from '../../fate/views.ts';
import type { AdminPageProps } from '../page-utils.ts';
import { AdminTable } from './AdminTable.tsx';
import {
  formatLimit,
  formatNumber,
  formatBytes,
  formatAbsoluteDate,
  formatDateTime,
} from './format.ts';
import { FormSelector, FormTextInput } from './FormControls.tsx';
import { Layout } from './Layout.tsx';
import { SectionStack } from './SectionStack.tsx';
import { StatusBadge } from './StatusBadge.tsx';

function UsageLimit({ label, used, limit }: { label: string; used: number; limit: number }) {
  // Keep the exact count visible even over quota. A zero limit means unlimited.
  const summary = label + ': ' + formatNumber(used) + ' / ' + formatLimit(limit);
  return limit > 0 ? (
    <Progress label={summary} value={used} max={limit} showValue={false} />
  ) : (
    <p>{summary}</p>
  );
}

export function UserDetailPage({ path, platformName, username }: AdminPageProps) {
  const { userDetail: ref } = useRequest(userDetailRequest(path), {
    mode: pageMode.detail,
  });
  const pageData = useView(UserDetailView, ref);
  if (!pageData) {
    throw new Error('User data is unavailable.');
  }
  const { user, projects, deploysToday, usage, tz, plans, limits, aiLogging } = pageData;

  return (
    <Layout platformName={platformName} title={user.login} username={username}>
      <SectionStack>
        <h1 className="void-person">
          <Avatar decorative variant="color" name={user.login} />
          {user.login}
        </h1>

        <AdminTable className="void-admin-detail-table">
          <tbody>
            <tr>
              <th>ID</th>
              <td>{user.id}</td>
            </tr>
            <tr>
              <th>Provider</th>
              <td>{user.provider}</td>
            </tr>
            <tr>
              <th>Email</th>
              <td>{user.email ?? '-'}</td>
            </tr>
            <tr>
              <th>Status</th>
              <td>
                <StatusBadge
                  label={user.suspended_reason ? `suspended: ${user.suspended_reason}` : 'active'}
                  variant={user.suspended_reason ? 'warning' : 'success'}
                />
              </td>
            </tr>
            <tr>
              <th>Created</th>
              <td>{formatDateTime(user.created_at, tz)}</td>
            </tr>
          </tbody>
        </AdminTable>
      </SectionStack>

      <SectionStack>
        <h2>Platform role</h2>
        <p>Administrators can manage all users, projects, and platform settings.</p>
        <form
          method="post"
          action={`/admin/users/${user.id}/role`}
          className="void-admin-inline-form"
        >
          <FormSelector
            label="Role"
            name="role"
            initialValue={user.role}
            options={[
              { value: 'user', label: 'User' },
              { value: 'admin', label: 'Administrator' },
            ]}
          />
          <Button type="submit" variant="primary">
            Save role
          </Button>
        </form>
      </SectionStack>

      <SectionStack>
        <h2>Plan</h2>
        <form
          method="post"
          action={`/admin/users/${user.id}/plan`}
          className="void-admin-inline-form"
        >
          <FormSelector
            label="Plan"
            name="plan"
            initialValue={user.plan}
            options={plans.map((plan) => ({
              value: plan.id,
              label: plan.archived ? `${plan.name} (archived)` : plan.name,
            }))}
          />
          <Button type="submit" variant="primary">
            Update
          </Button>
        </form>
        <AdminTable>
          <thead>
            <tr>
              <th>Limit</th>
              <th>Value</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Requests / month</td>
              <td>{formatLimit(limits.requestsPerMonth)}</td>
            </tr>
            <tr>
              <td>CPU ms / request</td>
              <td>{formatLimit(limits.cpuMsPerRequest)}</td>
            </tr>
            <tr>
              <td>Sub-requests / invocation</td>
              <td>{formatLimit(limits.subRequestsPerInvocation)}</td>
            </tr>
            <tr>
              <td>Deploys / day</td>
              <td>
                {deploysToday} / {formatLimit(limits.deploysPerDay)}
              </td>
            </tr>
            <tr>
              <td>Projects</td>
              <td>{formatLimit(limits.maxProjects)}</td>
            </tr>
            <tr>
              <td>D1, KV, R2 and Queue resources / project</td>
              <td>{formatLimit(limits.resourcesPerProject)}</td>
            </tr>
            <tr>
              <td>AI neurons / month</td>
              <td>{formatLimit(limits.aiNeuronsPerMonth)}</td>
            </tr>
            <tr>
              <td>Workflow definitions / project</td>
              <td>{formatLimit(limits.workflowsPerProject)}</td>
            </tr>
            <tr>
              <td>Recurring Workflow schedules / project</td>
              <td>{formatLimit(limits.workflowSchedulesPerProject)}</td>
            </tr>
            <tr>
              <td>Concurrent Workflow instances / project</td>
              <td>{formatLimit(limits.workflowMaxConcurrentInstances)}</td>
            </tr>
            <tr>
              <td>Browser Run seconds / month</td>
              <td>{formatLimit(limits.browserRuntimeSecondsPerMonth)}</td>
            </tr>
            <tr>
              <td>Retained deployments</td>
              <td>{formatLimit(limits.retainedDeployments)}</td>
            </tr>
            <tr>
              <td>AI Gateway logging default</td>
              <td>
                {aiLogging.planMode ?? 'inherit'}
                {aiLogging.planKnown
                  ? ''
                  : ` (plan not in catalog; uses ${aiLogging.defaultPlanId})`}
              </td>
            </tr>
          </tbody>
        </AdminTable>
      </SectionStack>

      <SectionStack>
        <h2>Current Usage (since {formatAbsoluteDate(usage.billingPeriodStart)})</h2>
        <div className="void-usage">
          <UsageLimit label="Requests" used={usage.totalRequests} limit={limits.requestsPerMonth} />
          <UsageLimit label="Deploys today" used={deploysToday} limit={limits.deploysPerDay} />
          <UsageLimit
            label="Browser Run (seconds)"
            used={usage.totalBrowserRuntimeSeconds}
            limit={limits.browserRuntimeSecondsPerMonth}
          />
        </div>
        <p>Bandwidth: {formatBytes(usage.totalBandwidth)}</p>
        {usage.projects.length > 1 && (
          <SectionStack>
            <h3>Per Project</h3>
            <AdminTable>
              <thead>
                <tr>
                  <th>Project</th>
                  <th>Requests</th>
                  <th>Bandwidth</th>
                  <th>Browser Run</th>
                </tr>
              </thead>
              <tbody>
                {usage.projects.map((p) => (
                  <tr key={p.projectId}>
                    <td>
                      <Link
                        className="void-admin-resource-link"
                        href={`/admin/projects/${p.projectId}`}
                      >
                        {p.slug}
                      </Link>
                    </td>
                    <td>{formatNumber(p.requests)}</td>
                    <td>{formatBytes(p.bandwidthBytes)}</td>
                    <td>{formatNumber(p.browserRuntimeSeconds)} s</td>
                  </tr>
                ))}
              </tbody>
            </AdminTable>
          </SectionStack>
        )}
      </SectionStack>

      <SectionStack>
        <h2>Sessions</h2>
        <form
          method="post"
          action={`/admin/users/${user.id}/sign-out`}
          data-confirm={`Sign "${user.login}" out everywhere? Their browser, CLI and connected-app sessions end. Project deploy tokens keep working.`}
        >
          <Button type="submit" variant="quiet" tone="danger">
            Sign out everywhere
          </Button>
        </form>
      </SectionStack>

      <SectionStack>
        <h2>Suspension</h2>
        {user.suspended_reason ? (
          <form method="post" action={`/admin/users/${user.id}/unsuspend`}>
            <Button type="submit" variant="primary">
              Unsuspend
            </Button>
          </form>
        ) : (
          <SectionStack
            as="form"
            maxWidth={320}
            method="post"
            action={`/admin/users/${user.id}/suspend`}
            data-confirm={`Suspend "${user.login}" and ${projects.length} project(s)? Requests, cron jobs and queue delivery stop. Queue messages are dropped when their retries run out, after about 3 hours by default. Restore does not bring them back.`}
          >
            <FormTextInput
              label="Reason"
              name="reason"
              initialValue="admin_suspended"
              placeholder="Reason..."
            />
            <Button type="submit" variant="quiet" tone="danger">
              Suspend
            </Button>
          </SectionStack>
        )}
      </SectionStack>

      <SectionStack>
        <h2>Projects ({projects.length})</h2>
        {projects.length > 0 ? (
          <AdminTable>
            <thead>
              <tr>
                <th>Name</th>
                <th>Type</th>
                <th>Created</th>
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
                  <td>{p.type}</td>
                  <td>{formatDateTime(p.created_at, tz)}</td>
                </tr>
              ))}
            </tbody>
          </AdminTable>
        ) : (
          <p>
            <em>No projects.</em>
          </p>
        )}
      </SectionStack>

      <SectionStack>
        <h2>Danger Zone</h2>
        <form
          method="post"
          action={`/admin/users/${user.id}/delete`}
          data-confirm={`Permanently delete user "${user.login}" and all ${projects.length} project(s)? This cannot be undone.`}
        >
          <Button type="submit" variant="quiet" tone="danger">
            Delete User
          </Button>
        </form>
      </SectionStack>
    </Layout>
  );
}
