/** @jsxImportSource react */

import { Button, RadioGroup } from '@nkzw/design';
import { Link } from '@void/react';
import { useState } from 'react';
import { useRequest, useView } from 'react-fate';
import { ZeroTrustView, zeroTrustRequest } from '../../fate/views.ts';
import type { AdminPageProps } from '../page-utils.ts';
import { AdminCard } from './AdminCard.tsx';
import { AdminTable } from './AdminTable.tsx';
import { formatDateTime } from './format.ts';
import { FormCheckbox, FormTextInput } from './FormControls.tsx';
import { Layout } from './Layout.tsx';
import { Notice } from './Notice.tsx';
import { PageStack } from './PageStack.tsx';
import { Pagination } from './Pagination.tsx';
import { SectionStack } from './SectionStack.tsx';
import { StatusBadge } from './StatusBadge.tsx';

const HOME = '/admin/zero-trust';
const GATE_ON_COPY = 'Turn off "Scan before a project goes public" first (Security → Settings).';

type StatusBadge = Readonly<{
  label: string;
  variant: 'neutral' | 'info' | 'success' | 'warning' | 'error';
}>;

function statusBadge(configured: boolean, enabled: boolean, status: string | null): StatusBadge {
  if (!configured) {
    return { label: 'Not configured', variant: 'neutral' };
  }
  if (status === 'invalid_configuration') {
    return { label: 'Invalid configuration', variant: 'error' };
  }
  if (status === 'error') {
    return { label: 'Needs attention', variant: 'error' };
  }
  if (status === 'configuring') {
    return { label: 'Configuring', variant: 'info' };
  }
  if (status === 'disabling') {
    return { label: 'Disabling', variant: 'warning' };
  }
  return enabled
    ? { label: 'Enabled', variant: 'success' }
    : { label: 'Disabled', variant: 'neutral' };
}

function liveLabel(
  enabled: boolean,
  checked: boolean,
  live: Readonly<{ present: boolean; drifted: boolean }> | null,
): string {
  if (!enabled) {
    return 'Not active';
  }
  if (!checked || !live) {
    return 'Not checked';
  }
  return live.present && !live.drifted ? 'Healthy' : 'Missing or drifted';
}

export function ZeroTrustPage({ path, platformName, username }: AdminPageProps) {
  const { zeroTrust: ref } = useRequest(zeroTrustRequest(path));
  const pageData = useView(ZeroTrustView, ref);
  if (!pageData) {
    throw new Error('Zero Trust settings are unavailable.');
  }
  const {
    publicGate,
    configured,
    enabled,
    status,
    accountId,
    teamDomain,
    identityProviderIds,
    policyIds,
    protectNewProjects,
    publicApproval,
    waitingApproval,
    operation,
    lastError,
    checked,
    live,
    projects,
  } = pageData;
  // The existing-project choice applies only when enabling, or when a
  // replacement token resumes an enabling operation.
  const choosesExistingProjects = operation ? operation.existingProjects !== null : !enabled;
  const [existingProjects, setExistingProjects] = useState<'protected' | 'public'>(
    operation?.existingProjects === 'public' ? 'public' : 'protected',
  );
  const badge = statusBadge(configured, enabled, status ?? null);
  const publicOnly =
    configured &&
    status !== 'invalid_configuration' &&
    identityProviderIds.length === 0 &&
    policyIds.length === 0;
  return (
    <Layout platformName={platformName} title="Zero Trust" username={username}>
      <PageStack className="void-admin-zero-trust">
        <SectionStack as="header" className="void-admin-zero-trust-intro">
          <h1>Project Zero Trust</h1>
          <p>
            Void manages a wildcard Cloudflare Access application for protected projects and
            exact-host bypass applications for public exceptions. The Cloudflare API token is
            encrypted and never shown again.
          </p>
        </SectionStack>

        {lastError && (
          <Notice role="alert" status="error" title="Last error" description={lastError} />
        )}

        <section aria-labelledby="zero-trust-status-heading">
          <AdminCard
            title="Status"
            titleId="zero-trust-status-heading"
            headerAccessory={<StatusBadge label={badge.label} variant={badge.variant} />}
          >
            <dl className="void-admin-zero-trust-details">
              <div>
                <dt>Current operation</dt>
                <dd>{operation ? `${operation.kind} · ${operation.phase}` : 'None'}</dd>
              </div>
              <div>
                <dt>Cloudflare account</dt>
                <dd>{accountId ?? '—'}</dd>
              </div>
              <div>
                <dt>Access team domain</dt>
                <dd>{teamDomain ?? '—'}</dd>
              </div>
              <div>
                <dt>Protect new projects</dt>
                <dd>{protectNewProjects === null ? '—' : protectNewProjects ? 'Yes' : 'No'}</dd>
              </div>
              <div>
                <dt>Going public</dt>
                <dd>
                  {publicApproval === null
                    ? '—'
                    : publicApproval === 'admin'
                      ? 'Needs a platform administrator'
                      : 'Project admins decide'}
                </dd>
              </div>
              <div>
                <dt>Live application</dt>
                <dd>{liveLabel(enabled, checked, live)}</dd>
              </div>
            </dl>
            {enabled && !checked && (
              <Link
                href={`${HOME}?check=1`}
                className="nkzw-button"
                data-variant="quiet"
                data-size="small"
              >
                Check with Cloudflare
              </Link>
            )}
          </AdminCard>
        </section>

        {waitingApproval.total > 0 && (
          <section aria-labelledby="zero-trust-approvals-heading">
            <AdminCard
              title="Public requests"
              titleId="zero-trust-approvals-heading"
              description="These projects stay protected until you approve or reject their request."
              headerAccessory={
                <StatusBadge label={String(waitingApproval.total)} variant="warning" />
              }
            >
              <AdminTable>
                <thead>
                  <tr>
                    <th>Project</th>
                    <th>Requested</th>
                    <th>Decision</th>
                  </tr>
                </thead>
                <tbody>
                  {waitingApproval.requests.map((request) => {
                    const action = `/admin/projects/${encodeURIComponent(request.projectId)}/zero-trust`;
                    return (
                      <tr key={request.projectId}>
                        <td>
                          <a
                            href={`/admin/projects/${encodeURIComponent(request.projectId)}#zero-trust`}
                          >
                            {request.slug}
                          </a>
                        </td>
                        <td>{formatDateTime(request.requestedAt)}</td>
                        <td>
                          <div className="void-admin-zero-trust-actions">
                            <form
                              method="post"
                              action={action}
                              data-confirm={`Make ${request.slug} public? Anyone can reach its hostnames without signing in.`}
                            >
                              <input type="hidden" name="protected" value="false" />
                              <Button type="submit" variant="quiet" tone="danger" size="small">
                                Approve
                              </Button>
                            </form>
                            <form method="post" action={action}>
                              <input type="hidden" name="protected" value="true" />
                              <Button type="submit" variant="quiet" size="small">
                                Reject
                              </Button>
                            </form>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </AdminTable>
              <Pagination
                page={waitingApproval.page}
                totalPages={waitingApproval.totalPages}
                baseUrl={HOME}
              />
            </AdminCard>
          </section>
        )}

        <section aria-labelledby="zero-trust-projects-heading">
          <AdminCard title="Project states" titleId="zero-trust-projects-heading">
            {projects.length > 0 ? (
              <AdminTable>
                <thead>
                  <tr>
                    <th>Desired</th>
                    <th>Effective</th>
                    <th>State</th>
                    <th>Projects</th>
                  </tr>
                </thead>
                <tbody>
                  {projects.map((entry) => (
                    <tr
                      key={`${entry.desiredProtected}:${entry.effectiveProtected}:${entry.state}`}
                    >
                      <td>{entry.desiredProtected ? 'protected' : 'public'}</td>
                      <td>{entry.effectiveProtected ? 'protected' : 'public'}</td>
                      <td>{entry.state}</td>
                      <td>{entry.count}</td>
                    </tr>
                  ))}
                </tbody>
              </AdminTable>
            ) : (
              <p>No project protection state has been recorded.</p>
            )}
          </AdminCard>
        </section>

        <section aria-labelledby="zero-trust-configure-heading">
          <AdminCard
            title="Configure"
            titleId="zero-trust-configure-heading"
            description="The token needs Access Apps and Policies Write plus Organizations, Identity Providers, and Groups Read on the Cloudflare account that hosts this platform."
          >
            {operation && (
              <p>
                To replace an expired or revoked token, keep the saved settings and submit a new
                token. The pending operation will resume.
              </p>
            )}

            <SectionStack
              as="form"
              method="post"
              action={`${HOME}/configure`}
              className="void-admin-zero-trust-form"
            >
              {publicOnly && (
                <p>
                  Void manages public app rules for this account. Leave policy fields blank to
                  replace its token, or enter company identities and policies to configure
                  protection.
                </p>
              )}
              <FormTextInput
                label="API token"
                name="apiToken"
                type="password"
                autoComplete="new-password"
                required
                width={360}
              />
              <FormTextInput
                label="Identity provider IDs"
                name="identityProviderIds"
                initialValue={identityProviderIds.join(', ')}
                description={
                  publicOnly
                    ? 'Leave blank to keep public app rules, or enter company IDs to configure protection.'
                    : 'Separate IDs with commas or spaces.'
                }
                required={!publicOnly}
                width={480}
              />
              <FormTextInput
                label="Reusable policy IDs"
                name="policyIds"
                initialValue={policyIds.join(', ')}
                description="Separate IDs with commas or spaces."
                required={!publicOnly}
                width={480}
              />
              <FormCheckbox
                label="Protect new projects by default"
                name="protectNewProjects"
                submitValue="yes"
                initialValue={protectNewProjects ?? true}
              />
              {!publicOnly && (
                <FormCheckbox
                  label="Only platform administrators can make a project public; others open a request"
                  name="publicApproval"
                  submitValue="admin"
                  initialValue={publicApproval === null || publicApproval === 'admin'}
                />
              )}
              {choosesExistingProjects && (
                <>
                  <RadioGroup
                    label="Existing projects"
                    name="existingProjects"
                    value={existingProjects}
                    onChange={(value: string) =>
                      setExistingProjects(value === 'public' ? 'public' : 'protected')
                    }
                    options={[
                      { value: 'protected', label: 'Protect existing projects' },
                      { value: 'public', label: 'Keep existing projects public' },
                    ]}
                  />
                  <p>
                    Applies when Zero Trust is enabled. Later changes use per-project overrides.
                  </p>
                </>
              )}
              <Button type="submit" variant="primary">
                Save and reconcile
              </Button>
            </SectionStack>
          </AdminCard>
        </section>

        {configured && (
          <section aria-labelledby="zero-trust-maintenance-heading">
            <AdminCard title="Maintenance" titleId="zero-trust-maintenance-heading">
              <div className="void-admin-zero-trust-actions">
                <form method="post" action={`${HOME}/reconcile`}>
                  <Button type="submit" variant="quiet">
                    Reconcile drift
                  </Button>
                </form>
                {(enabled || operation) && (
                  <form
                    method="post"
                    action={`${HOME}/disable`}
                    data-confirm="Remove Void-managed Access protection? Apps may become public or be blocked by account-wide Default-Deny."
                  >
                    <Button type="submit" disabled={publicGate} variant="quiet" tone="danger">
                      {enabled ? 'Disable Zero Trust' : 'Cancel setup and clean up'}
                    </Button>
                  </form>
                )}
                {publicGate && <p>{GATE_ON_COPY}</p>}
              </div>
            </AdminCard>
          </section>
        )}
      </PageStack>
    </Layout>
  );
}
