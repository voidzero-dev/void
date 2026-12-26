/** @jsxImportSource react */

import { Button, CopyButton, Field, TextField } from '@nkzw/design';
import type { PlatformSignupAllowlistEntry } from '@void/platform';
import { Link } from '@void/react';
import { useRequest, useView } from 'react-fate';
import { SignupView, signupRequest } from '../../fate/views.ts';
import type { AdminPageProps } from '../page-utils.ts';
import { AdminCard } from './AdminCard.tsx';
import { AdminTable } from './AdminTable.tsx';
import { formatDateTime } from './format.ts';
import { FormCheckbox, FormSelector, FormTextArea, FormTextInput } from './FormControls.tsx';
import { Layout } from './Layout.tsx';
import { Notice } from './Notice.tsx';
import { PageStack } from './PageStack.tsx';
import { Pagination } from './Pagination.tsx';
import { SectionStack } from './SectionStack.tsx';
import { StatusBadge } from './StatusBadge.tsx';

function BooleanBadge({ value }: { value: boolean }) {
  return <StatusBadge label={value ? 'Yes' : 'No'} variant={value ? 'success' : 'neutral'} />;
}

function CopyValue({ label, value }: { label: string; value: string }) {
  return (
    <Field label={label}>
      {(control) => (
        <div className="void-admin-access-copy-value" role="group" aria-label={label}>
          <TextField
            {...control}
            value={value}
            readOnly
            onFocus={(event) => event.currentTarget.select()}
          />
          <CopyButton
            text={value}
            variant="quiet"
            iconOnly
            size="small"
            copiedLabel={'Copied ' + label}
          >
            {'Copy ' + label}
          </CopyButton>
        </div>
      )}
    </Field>
  );
}

/** Removal names the grant by value, so a concurrent edit cannot redirect it to another grant. */
function GrantFields({ entry }: { entry: PlatformSignupAllowlistEntry }) {
  return (
    <>
      <input type="hidden" name="type" defaultValue={entry.type} />
      {entry.type !== 'identity' ? (
        <input type="hidden" name="pattern" defaultValue={entry.pattern} />
      ) : (
        <>
          <input type="hidden" name="connectionId" defaultValue={entry.connectionId} />
          <input type="hidden" name="subject" defaultValue={entry.subject} />
        </>
      )}
    </>
  );
}

function DeliveryBadge({ status }: { status: string | null }) {
  if (status === 'sent') {
    return <StatusBadge label="Sent" variant="success" />;
  }
  if (status === 'failed') {
    return <StatusBadge label="Failed" variant="error" />;
  }
  if (status === 'unavailable') {
    return <StatusBadge label="Email off" variant="neutral" />;
  }
  return <StatusBadge label="Not recorded" variant="neutral" />;
}

export function SignupControlPage({ path, platformName, username }: AdminPageProps) {
  const { signupControl: ref } = useRequest(signupRequest(path));
  const pageData = useView(SignupView, ref);
  if (!pageData) {
    throw new Error('Access settings are unavailable.');
  }
  const {
    enabled,
    admission,
    refusedAtNextSignIn,
    initialized,
    revision,
    methods,
    protection,
    connections,
    directEntries,
    invitations,
    page,
    totalPages,
    emailEnabled,
    connectCommand,
    inviteUrl,
    result,
    tz,
  } = pageData;
  const mode = admission?.mode ?? (enabled ? 'restricted' : 'public');
  const companyMethods = methods.filter((method) => method.enabled && method.company);

  return (
    <Layout platformName={platformName} title="Access" username={username}>
      <PageStack className="void-admin-access-page">
        <SectionStack as="header" className="void-admin-access-intro">
          <h1>Access</h1>
          <p>Decide who can join this platform and manage invitations and individual grants.</p>
        </SectionStack>

        <section aria-labelledby="access-policy-heading">
          <AdminCard
            title="Who can join?"
            titleId="access-policy-heading"
            description="These rules decide who can create an account, and Void checks them again each time someone signs in."
            headerAccessory={
              <StatusBadge
                label={
                  mode === 'public'
                    ? 'Public'
                    : mode === 'company'
                      ? 'Company or approved'
                      : 'Approved only'
                }
                variant={mode === 'public' ? 'warning' : 'neutral'}
              />
            }
          >
            {refusedAtNextSignIn.total > 0 && (
              <Notice
                status="warning"
                title={`${refusedAtNextSignIn.total} existing ${refusedAtNextSignIn.total === 1 ? 'account is' : 'accounts are'} no longer admitted`}
                description={
                  <>
                    Nothing in these rules admits{' '}
                    {refusedAtNextSignIn.accounts.map((account, index) => (
                      <span key={account.id}>
                        {index > 0 && ', '}
                        <Link href={`/admin/users/${account.id}`}>{account.login}</Link>
                      </span>
                    ))}
                    {refusedAtNextSignIn.total > refusedAtNextSignIn.accounts.length &&
                      ` and ${refusedAtNextSignIn.total - refusedAtNextSignIn.accounts.length} more`}
                    . Void refuses them at their next sign-in and ends their sessions. Add a direct
                    grant below to keep someone.
                  </>
                }
              />
            )}
            {methods
              .filter((method) => method.companySignupOff)
              .map((method) => (
                <Notice
                  key={method.id}
                  status="warning"
                  title={`Company signup through ${method.label} is off`}
                  description={
                    <>
                      New people can’t join through this login until it has a required group or you
                      save a rule that no longer trusts it. Existing accounts keep signing in.{' '}
                      <Link href={`/admin/config/auth/connections/${method.id}`}>Add a group</Link>
                    </>
                  }
                />
              ))}
            {initialized ? (
              <SectionStack
                as="form"
                method="post"
                action="/admin/signup-control/policy"
                className="void-admin-access-form"
              >
                <input type="hidden" name="revision" defaultValue={revision ?? 0} />
                <FormSelector
                  label="Signup policy"
                  name="mode"
                  initialValue={mode}
                  options={[
                    { value: 'restricted', label: 'Only individually approved people' },
                    { value: 'company', label: 'Company-approved or individually approved people' },
                    { value: 'public', label: 'Anyone with an enabled login method' },
                  ]}
                  width={420}
                />
                <p>
                  {mode === 'restricted'
                    ? 'An invitation or direct grant is required before someone can create an account.'
                    : mode === 'company'
                      ? 'People who meet a selected company policy or have an individual grant can join.'
                      : 'Anyone with an enabled login method can join. Individual invitations are unnecessary.'}
                </p>
                <AdminCard
                  title="Company-approved methods"
                  headingLevel={3}
                  description="Select which existing login checks qualify someone when company signup is chosen."
                >
                  <div className="void-admin-access-checkboxes">
                    {companyMethods.map((method) => (
                      <FormCheckbox
                        key={method.id}
                        label={method.label}
                        name="connections"
                        submitValue={method.id}
                        initialValue={
                          admission?.mode === 'company' && admission.connections.includes(method.id)
                        }
                      />
                    ))}
                    {protection && (
                      <FormCheckbox
                        label="Anyone who passes Cloudflare Access protection"
                        name="access"
                        submitValue="true"
                        initialValue={admission?.mode === 'company' && admission.access}
                      />
                    )}
                    {companyMethods.length === 0 && !protection && (
                      <p>
                        No company-approved methods are available. Configure one in{' '}
                        <Link href="/admin/config/auth">Authentication</Link> before selecting this
                        policy.
                      </p>
                    )}
                  </div>
                </AdminCard>
                <p>
                  New accounts are ordinary users. Changing this policy does not change Cloudflare
                  Access protection.
                </p>
                <p>
                  Existing people the new rules no longer admit lose access at their next sign-in.
                  If a change would do that, you&apos;ll see who before it&apos;s saved.
                </p>
                <Button type="submit" variant="primary">
                  Save signup policy
                </Button>
              </SectionStack>
            ) : (
              <SectionStack as="div" className="void-admin-access-form">
                <p>
                  To use company-approved signup, first set up{' '}
                  <Link href="/admin/config/auth">Authentication settings</Link>.
                </p>
                <SectionStack
                  as="form"
                  method="post"
                  action="/admin/signup-control/toggle"
                  className="void-admin-access-form"
                >
                  <input type="hidden" name="enabled" defaultValue={String(!enabled)} />
                  <p>
                    Signup is{' '}
                    {enabled
                      ? 'restricted to approved people'
                      : 'open to anyone with an enabled login'}
                    .
                  </p>
                  <Button type="submit" variant="quiet">
                    {enabled ? 'Open signup' : 'Restrict signup'}
                  </Button>
                </SectionStack>
              </SectionStack>
            )}
          </AdminCard>
        </section>

        <section aria-labelledby="access-invite-heading">
          <AdminCard
            title="Invite people"
            titleId="access-invite-heading"
            description={
              mode === 'public'
                ? 'Signup is public. Share the platform address with anyone you want to join.'
                : emailEnabled
                  ? "Create an invitation for each email address. We'll email them connection instructions."
                  : 'Create an invitation for each email address. Since email is off, share the platform link below yourself.'
            }
            headerAccessory={
              <StatusBadge
                label={emailEnabled ? 'Email enabled' : 'Email not enabled'}
                variant={emailEnabled ? 'success' : 'neutral'}
              />
            }
          >
            {result === 'invited' && (
              <p role="status" className="void-admin-access-notice">
                {emailEnabled
                  ? 'Invitations created. Check the history below to see whether email was sent.'
                  : 'Invitations created. Share the platform link below with each person.'}
              </p>
            )}
            {mode !== 'public' && (
              <SectionStack
                as="form"
                method="post"
                action="/admin/invitations/send"
                className="void-admin-access-form"
              >
                <FormTextArea
                  label="Email addresses"
                  name="email"
                  placeholder="person@example.com, teammate@example.com"
                  required
                  width={440}
                />
                <p>
                  Each person must sign in with a login method that supplies the same verified email
                  address.
                </p>
                <Button type="submit" variant="primary">
                  {emailEnabled ? 'Invite and email' : 'Create invitations'}
                </Button>
              </SectionStack>
            )}
            <SectionStack as="div" className="void-admin-access-share">
              <h3>{emailEnabled ? 'Share connection details' : 'Share these details manually'}</h3>
              <CopyValue label="Platform invitation page" value={inviteUrl} />
              <CopyValue label="Void CLI connection command" value={connectCommand} />
            </SectionStack>
          </AdminCard>
        </section>

        <section aria-labelledby="access-grants-heading">
          <AdminCard
            title="Direct grants"
            titleId="access-grants-heading"
            description={
              <>
                Allow a GitHub username, email address or domain, or login identity to sign up.
                These rules do not create invitations or send email.
                {mode === 'public' && ' While signup is public, grants do not limit who can join.'}
              </>
            }
          >
            <form
              method="post"
              action="/admin/signup-control/add"
              className="void-admin-access-fields"
            >
              <FormSelector
                label="Grant type"
                name="type"
                initialValue="github"
                options={[
                  { value: 'github', label: 'GitHub username' },
                  { value: 'email', label: 'Email or domain pattern' },
                ]}
                width={210}
              />
              <FormTextArea
                label="Pattern"
                name="pattern"
                placeholder="alex, alex@example.org, *@example.org"
                required
                width={360}
              />
              <FormTextInput label="Note" name="note" placeholder="Optional" width={180} />
              <Button type="submit" variant="primary">
                Add grant
              </Button>
            </form>
            {connections.length > 0 && (
              <form
                method="post"
                action="/admin/signup-control/add"
                className="void-admin-access-fields"
              >
                <input type="hidden" name="type" defaultValue="identity" />
                <FormSelector
                  label="Login connection"
                  name="connectionId"
                  initialValue={connections[0]?.id ?? ''}
                  options={connections.map((connection) => ({
                    value: connection.id,
                    label: `${connection.label} (${connection.id})`,
                  }))}
                  width={250}
                  hasSearch
                />
                <FormTextInput
                  label="Provider subject"
                  name="subject"
                  placeholder="Exact provider subject"
                  required
                  maxLength={255}
                  width={340}
                />
                <FormTextInput label="Note" name="note" placeholder="Optional" width={180} />
                <Button type="submit" variant="primary">
                  Add identity
                </Button>
              </form>
            )}
            <p>
              Identity grants match the selected login connection and provider subject exactly,
              including case. Email is not inferred or linked.
            </p>
            <div className="void-admin-access-table">
              <AdminTable>
                <thead>
                  <tr>
                    <th>Type</th>
                    <th>Grant</th>
                    <th>Note</th>
                    <th>Accepted</th>
                    <th>Deployed</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {directEntries.map((entry) => (
                    <tr
                      key={
                        entry.type === 'identity'
                          ? `${entry.type}-${entry.connectionId}-${entry.subject}`
                          : `${entry.type}-${entry.pattern}`
                      }
                    >
                      <td>{entry.type}</td>
                      <td>
                        {entry.type === 'identity'
                          ? `${entry.connectionId}: ${entry.subject}`
                          : entry.pattern}
                      </td>
                      <td>{entry.note || '—'}</td>
                      <td>
                        <BooleanBadge value={entry.accepted} />
                      </td>
                      <td>
                        <BooleanBadge value={entry.deployed} />
                      </td>
                      <td>
                        <form method="post" action="/admin/signup-control/delete">
                          <GrantFields entry={entry} />
                          <Button type="submit" variant="quiet" tone="danger" size="small">
                            Remove
                          </Button>
                        </form>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </AdminTable>
            </div>
            {directEntries.length === 0 && <p>No direct grants yet.</p>}
          </AdminCard>
        </section>

        <section aria-labelledby="access-history-heading">
          <AdminCard
            title="Invitation history"
            titleId="access-history-heading"
            description="Invitation status and email delivery are tracked separately. Invitations do not expire."
            footer={
              totalPages > 1 ? (
                <Pagination page={page} totalPages={totalPages} baseUrl="/admin/signup-control" />
              ) : undefined
            }
          >
            <div className="void-admin-access-table">
              <AdminTable className="void-admin-invitations-table">
                <thead>
                  <tr>
                    <th>Email</th>
                    <th>Access</th>
                    <th>Email delivery</th>
                    <th>Invited by</th>
                    <th>Created</th>
                    <th>Accepted</th>
                    <th>Revoked</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {invitations.map((invitation) => (
                    <tr key={invitation.id}>
                      <td>{invitation.email}</td>
                      <td>
                        <StatusBadge
                          label={invitation.status}
                          variant={
                            invitation.status === 'pending'
                              ? 'warning'
                              : invitation.status === 'revoked'
                                ? 'error'
                                : 'success'
                          }
                        />
                      </td>
                      <td>
                        <DeliveryBadge status={invitation.email_delivery_status} />
                      </td>
                      <td>{invitation.invited_by_login ?? invitation.invited_by}</td>
                      <td>
                        {invitation.created_at ? formatDateTime(invitation.created_at, tz) : '—'}
                      </td>
                      <td>
                        {invitation.accepted_at ? formatDateTime(invitation.accepted_at, tz) : '—'}
                      </td>
                      <td>
                        {invitation.revoked_at ? (
                          <>
                            {formatDateTime(invitation.revoked_at, tz)} by{' '}
                            {invitation.revoked_by_login ?? invitation.revoked_by ?? '?'}
                          </>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td>
                        {invitation.status === 'pending' && (
                          <form method="post" action="/admin/invitations/revoke">
                            <input type="hidden" name="id" defaultValue={invitation.id} />
                            <Button type="submit" variant="quiet" tone="danger" size="small">
                              Revoke
                            </Button>
                          </form>
                        )}
                        {invitation.status === 'accepted' && invitation.hasSignupGrant && (
                          <form method="post" action="/admin/signup-control/delete">
                            <GrantFields entry={{ type: 'email', pattern: invitation.email }} />
                            <Button type="submit" variant="quiet" tone="danger" size="small">
                              Remove signup grant
                            </Button>
                          </form>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </AdminTable>
            </div>
            {invitations.length === 0 && <p>No invitations yet.</p>}
          </AdminCard>
        </section>
      </PageStack>
    </Layout>
  );
}
