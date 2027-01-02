/** @jsxImportSource react */

import { Button } from '@nkzw/design';
import { Link } from '@void/react';
import { useRequest, useView } from 'react-fate';
import {
  DEFAULT_EMAIL_BURST_LIMIT as DEFAULT_BURST_LIMIT,
  DEFAULT_EMAIL_MONTHLY_LIMIT as DEFAULT_MONTHLY_LIMIT,
} from '../../../email/limits.ts';
import { EmailProjectView, emailProjectRequest } from '../../fate/views.ts';
import type { AdminPageProps } from '../page-utils.ts';
import { AdminTable } from './AdminTable.tsx';
import {
  RecipientPolicyDomains,
  RecipientPolicyFields,
  recipientPolicyLabel,
} from './EmailRecipientPolicy.tsx';
import { STATUS_COLORS, formatDateTime } from './format.ts';
import { FormNumberInput, FormTextInput } from './FormControls.tsx';
import { Layout } from './Layout.tsx';
import { SectionStack } from './SectionStack.tsx';
import { StatusBadge } from './StatusBadge.tsx';
const META = { fontSize: '0.8rem', color: 'var(--nkzw-muted)' };
function domainStatusColor(status: string): string {
  if (status === 'ready' || status === 'healthy') {
    return STATUS_COLORS.success;
  }
  if (status === 'pending' || status === 'verified_only' || status === 'probe_failed') {
    return STATUS_COLORS.pending;
  }
  return STATUS_COLORS.failed;
}
export function EmailProjectPage({ path, platformName, username }: AdminPageProps) {
  const { emailProject: ref } = useRequest(emailProjectRequest(path));
  const pageData = useView(EmailProjectView, ref);
  if (!pageData) {
    throw new Error('Project email data is unavailable.');
  }
  const {
    projectId,
    project,
    month,
    attempts,
    received,
    monthlyLimit,
    burstLimit,
    recipientPolicy,
    isSuspended,
    domains,
    destinations,
    senderDomain,
    tz,
  } = pageData;
  const { applied, platform, expected } = recipientPolicy;
  return (
    <Layout platformName={platformName} title={`Email - ${project.slug}`} username={username}>
      <SectionStack>
        <h1>
          Email &mdash; <Link href={`/admin/projects/${projectId}`}>{project.slug}</Link>
        </h1>

        <AdminTable>
          <tbody>
            <tr>
              <th>Project ID</th>
              <td>{projectId}</td>
            </tr>
            <tr>
              <th>Sender</th>
              <td>
                {senderDomain ? (
                  <code>{`${project.slug}+noreply@${senderDomain}`}</code>
                ) : (
                  <em>EMAIL_SENDER_DOMAIN is not configured for this environment</em>
                )}
              </td>
            </tr>
            <tr>
              <th>Status</th>
              <td>
                {isSuspended ? (
                  <StatusBadge label="SUSPENDED" variant="error" />
                ) : (
                  <StatusBadge label="active" variant="success" />
                )}
              </td>
            </tr>
          </tbody>
        </AdminTable>
      </SectionStack>

      <SectionStack>
        <h2>Usage ({month})</h2>
        <AdminTable>
          <tbody>
            <tr>
              <th>Outbound recipient attempts</th>
              <td>
                {attempts} / {monthlyLimit ?? DEFAULT_MONTHLY_LIMIT}{' '}
                <span style={META}>({monthlyLimit === undefined ? 'default' : 'override'})</span>
              </td>
            </tr>
            <tr>
              <th>Inbound (received)</th>
              <td>{received}</td>
            </tr>
            <tr>
              <th>Burst cap</th>
              <td>
                {burstLimit ?? DEFAULT_BURST_LIMIT} / minute{' '}
                <span style={META}>({burstLimit === undefined ? 'default' : 'override'})</span>
              </td>
            </tr>
            <tr>
              <th>Recipient policy</th>
              <td>
                {recipientPolicyLabel(applied)}{' '}
                <span style={META}>({applied.source === 'platform' ? 'default' : 'override'})</span>
                {applied.domains.length > 0 && <RecipientPolicyDomains domains={applied.domains} />}
              </td>
            </tr>
          </tbody>
        </AdminTable>
        <p style={META}>
          Recipient submission attempts and inbound receipts are recorded in the platform database.
        </p>
      </SectionStack>

      <SectionStack>
        <h2>Controls</h2>
        <SectionStack as="form" method="post" action={`/admin/email/${projectId}/suspend`}>
          {/* Post the desired terminal state rather than a "toggle" intent, so a
            double-click cannot race two toggles and flip the switch back on. */}
          <input type="hidden" name="state" defaultValue={isSuspended ? 'active' : 'suspended'} />
          <Button type="submit" variant="quiet" tone={isSuspended ? 'neutral' : 'danger'}>
            {isSuspended ? 'Unsuspend email' : 'Suspend email'}
          </Button>{' '}
          <span style={META}>
            Suspending stops new outbound attempts and rejects new inbound messages with a permanent
            SMTP error. Outbound submissions that already started may still finish. There is no
            per-direction switch.
          </span>
        </SectionStack>

        <SectionStack as="form" method="post" action={`/admin/email/${projectId}/limit`}>
          <FormNumberInput label="Monthly limit" name="limit" width={200} />
          <Button type="submit" variant="primary">
            Set monthly limit
          </Button>{' '}
          <span style={META}>Submit blank to drop the override back to the platform default.</span>
        </SectionStack>

        <SectionStack as="form" method="post" action={`/admin/email/${projectId}/burst-limit`}>
          <FormNumberInput label="Burst limit" name="burstLimit" width={200} />
          <Button type="submit" variant="primary">
            Set burst limit
          </Button>{' '}
          <span style={META}>Per-minute cap. Submit blank to drop the override.</span>
        </SectionStack>

        <SectionStack
          as="form"
          method="post"
          action={`/admin/email/${projectId}/policy`}
          className="void-admin-email-choice-form"
        >
          <h3>Recipient policy</h3>
          <input type="hidden" name="expected" value={expected} />
          <RecipientPolicyFields
            policy={applied}
            mode={applied.source === 'platform' ? 'platform' : applied.mode}
            inherited={platform}
          />
          <Button type="submit" variant="primary">
            Save policy
          </Button>{' '}
          <span style={META}>
            Applies to new mail from the shared sender. It does not affect mail from custom domains.
          </span>
        </SectionStack>
      </SectionStack>

      <SectionStack>
        <h2>Verified destinations ({destinations.length})</h2>
        <p style={META}>
          Recipient addresses this project is allowed to send to. A <code>pending</code> row is
          waiting on the recipient clicking their verification link. Removing a row revokes it for
          this project only; the Cloudflare account-level address is deleted just when no other
          project still references it.
        </p>
        {destinations.length === 0 ? (
          <p>
            <em>No destinations yet.</em>
          </p>
        ) : (
          <AdminTable>
            <thead>
              <tr>
                <th>Address</th>
                <th>Status</th>
                <th>Source</th>
                <th>Verified</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {destinations.map((destination) => (
                <tr key={destination.id}>
                  <td>{destination.address}</td>
                  <td>
                    {destination.status === 'verified' ? (
                      <StatusBadge label="verified" variant="success" />
                    ) : (
                      <StatusBadge label="pending" variant="warning" />
                    )}
                  </td>
                  <td>{destination.verification_source}</td>
                  <td>
                    {destination.verified_at ? formatDateTime(destination.verified_at, tz) : '-'}
                  </td>
                  <td>
                    <form
                      method="post"
                      action={`/admin/email/${projectId}/destinations/${destination.id}/delete`}
                      data-confirm={`Remove "${destination.address}" from this project?`}
                    >
                      <Button type="submit" variant="quiet" tone="danger" size="small">
                        Remove
                      </Button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </AdminTable>
        )}
        <p style={META}>
          Destinations are added by the project owner through{' '}
          <code>POST /projects/:id/email/destinations</code>, which emails the recipient for
          consent. There is deliberately no operator-side &quot;add&quot; here: an admin cannot
          consent on a recipient&apos;s behalf.
        </p>
      </SectionStack>

      <SectionStack>
        <h2>Custom domains ({domains.length})</h2>
        <p style={META}>
          Exact sender and recipient domains on a Cloudflare zone. One connection owns the ingress
          Worker and catch-all; removing an assignment keeps shared resources while sibling domains
          use them. The platform stores connection credentials and never shows them here.
        </p>
        <form
          method="post"
          action={`/admin/email/${projectId}/domains/add`}
          className="void-admin-inline-form"
        >
          <FormTextInput
            label="Domain"
            name="domain"
            placeholder="mail.example.com"
            autoComplete="off"
            required
            width={240}
          />
          <FormTextInput
            label="API token"
            name="token"
            type="password"
            placeholder="Blank = platform credential"
            autoComplete="off"
            width={300}
          />
          <Button type="submit" variant="primary">
            Add domain
          </Button>
        </form>
        {domains.length === 0 ? (
          <p>
            <em>No custom domains.</em>
          </p>
        ) : (
          <AdminTable>
            <thead>
              <tr>
                <th>Domain</th>
                <th>Inbound</th>
                <th>Outbound</th>
                <th>Management</th>
                <th>Managed by</th>
                <th>Ingress worker</th>
                <th>v</th>
                <th>Latest operation</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {domains.map((domain) => (
                <tr key={domain.id}>
                  <td>{domain.domain}</td>
                  <td>
                    <span style={{ color: domainStatusColor(domain.inbound) }}>
                      {domain.inbound}
                    </span>
                    {domain.inboundReason && <small> — {domain.inboundReason}</small>}
                  </td>
                  <td>
                    <span style={{ color: domainStatusColor(domain.outbound) }}>
                      {domain.outbound}
                    </span>
                    {domain.outboundReason && <small> — {domain.outboundReason}</small>}
                  </td>
                  <td>
                    <span style={{ color: domainStatusColor(domain.management) }}>
                      {domain.management}
                    </span>
                    {domain.managementReason && <small> — {domain.managementReason}</small>}
                  </td>
                  <td>{domain.managed_by}</td>
                  <td>{domain.relay_worker_name ?? '-'}</td>
                  <td>{domain.relay_version ?? '-'}</td>
                  <td>
                    {domain.operation ? (
                      <>
                        <code>{domain.operation.id}</code> ({domain.operation.status})
                      </>
                    ) : (
                      '-'
                    )}
                  </td>
                  <td>
                    <SectionStack as="div" gap={2}>
                      <form
                        method="post"
                        action={`/admin/email/${projectId}/domains/${domain.domain}/rotate-secret`}
                      >
                        <Button type="submit" variant="primary" size="small">
                          Rotate secret
                        </Button>
                      </form>
                      {/* The typed slug is the real confirmation; the server checks it. */}
                      <SectionStack
                        as="form"
                        gap={2}
                        method="post"
                        action={`/admin/email/${projectId}/domains/${domain.domain}/revoke`}
                        data-confirm={`Remove "${domain.domain}"? This disables its exact assignment. Shared ingress stays while another domain uses it.`}
                      >
                        <FormTextInput
                          label="Confirm project name"
                          name="confirm"
                          placeholder={project.slug}
                          autoComplete="off"
                          required
                          width={190}
                        />
                        <Button type="submit" variant="quiet" tone="danger" size="small">
                          Revoke
                        </Button>
                      </SectionStack>
                    </SectionStack>
                  </td>
                </tr>
              ))}
            </tbody>
          </AdminTable>
        )}
      </SectionStack>
    </Layout>
  );
}
