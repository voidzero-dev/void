/** @jsxImportSource react */

import { Button } from '@nkzw/design';
import { useRequest, useView } from 'react-fate';
import type { Invitation } from '../../../types.ts';
import { InvitationsView, invitationsRequest } from '../../fate/views.ts';
import type { AdminPageProps } from '../page-utils.ts';
import { AdminTable } from './AdminTable.tsx';
import { formatDateTime } from './format.ts';
import { FormTextArea } from './FormControls.tsx';
import { Layout } from './Layout.tsx';
import { Pagination } from './Pagination.tsx';
import { SectionStack } from './SectionStack.tsx';
import { StatusBadge } from './StatusBadge.tsx';

function InvitationBadge({ status }: { status: Invitation['status'] }) {
  return (
    <StatusBadge
      label={status}
      variant={status === 'pending' ? 'warning' : status === 'revoked' ? 'error' : 'neutral'}
    />
  );
}

export function InvitationsPage({ path, platformName, username }: AdminPageProps) {
  const { invitations: ref } = useRequest(invitationsRequest(path));
  const pageData = useView(InvitationsView, ref);
  if (!pageData) {
    throw new Error('Invitations are unavailable.');
  }
  const { invitations, page, totalPages, tz } = pageData;
  return (
    <Layout platformName={platformName} title="Invitations" username={username}>
      <SectionStack>
        <h1>Invitations</h1>

        <form method="post" action="/admin/invitations/send" className="void-admin-inline-form">
          <FormTextArea
            label="Email addresses"
            name="email"
            placeholder="user@example.com, teammate@example.com"
            required
            width={360}
          />
          <Button type="submit" variant="primary">
            Send Invites
          </Button>
        </form>

        <AdminTable>
          <thead>
            <tr>
              <th>Email</th>
              <th>Status</th>
              <th>Invited By</th>
              <th>Sent</th>
              <th>Accepted At</th>
              <th>Revoked</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {invitations.map((inv) => (
              <tr key={inv.id}>
                <td>{inv.email}</td>
                <td>
                  <InvitationBadge status={inv.status} />
                </td>
                <td>{inv.invited_by_login ?? inv.invited_by}</td>
                <td>{inv.created_at ? formatDateTime(inv.created_at, tz) : '-'}</td>
                <td>{inv.accepted_at ? formatDateTime(inv.accepted_at, tz) : '-'}</td>
                <td>
                  {inv.revoked_at ? (
                    <>
                      {formatDateTime(inv.revoked_at, tz)} by{' '}
                      {inv.revoked_by_login ?? inv.revoked_by ?? '?'}
                    </>
                  ) : (
                    '-'
                  )}
                </td>
                <td>
                  {inv.status === 'pending' && (
                    <form
                      method="post"
                      action="/admin/invitations/revoke"
                      style={{ display: 'inline' }}
                    >
                      <input type="hidden" name="id" defaultValue={inv.id} />
                      <Button type="submit" variant="quiet" tone="danger" size="small">
                        Revoke
                      </Button>
                    </form>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </AdminTable>

        {invitations.length === 0 && (
          <p>
            <em>No invitations yet.</em>
          </p>
        )}

        <Pagination page={page} totalPages={totalPages} baseUrl="/admin/invitations" />
      </SectionStack>
    </Layout>
  );
}
