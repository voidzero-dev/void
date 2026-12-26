/** @jsxImportSource react */

import { Button } from '@nkzw/design';
import { useMemo, useState } from 'react';
import type { ProjectMemberRole } from '../../../types.ts';
import { AdminEntityTypeahead } from './AdminEntityTypeahead.tsx';
import type { AdminEntitySuggestion } from './AdminEntityTypeahead.tsx';
import { AdminTable } from './AdminTable.tsx';
import { formatDateTime } from './format.ts';
import { FormSelector } from './FormControls.tsx';
import { PageStack } from './PageStack.tsx';
import { SectionStack } from './SectionStack.tsx';

type TeamMember = Readonly<{
  user: Readonly<{ id: string; login: string; email: string | null }>;
  role: ProjectMemberRole;
  createdAt: string;
}>;
type PendingInvitation = Readonly<{
  id: string;
  targetUserId: string;
  email: string;
  role: ProjectMemberRole;
  expiresAt: string;
}>;
const roleOptions = [
  { value: 'reader', label: 'Reader' },
  { value: 'collaborator', label: 'Collaborator' },
  { value: 'admin', label: 'Admin' },
];

export function ProjectTeamSection({
  projectId,
  owner,
  members,
  invitations,
  tz,
}: {
  projectId: string;
  owner: Readonly<{ id: string; login: string }> | null;
  members: ReadonlyArray<TeamMember>;
  invitations: ReadonlyArray<PendingInvitation>;
  tz?: string;
}) {
  const [selected, setSelected] = useState<AdminEntitySuggestion | null>(null);
  const excluded = useMemo(
    () => new Set([...(owner ? [owner.id] : []), ...members.map(({ user }) => user.id)]),
    [owner, members],
  );

  return (
    <PageStack as="section" id="team" className="void-admin-project-team">
      <SectionStack>
        <h2>Team members ({members.length + 1})</h2>
        <p>Add an existing platform user to this project with the selected role.</p>
        <div className="void-admin-team-table-scroll">
          <AdminTable>
            <thead>
              <tr>
                <th>User</th>
                <th>Role</th>
                <th>Joined</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  {owner ? (
                    <a className="void-admin-resource-link" href={`/admin/users/${owner.id}`}>
                      {owner.login}
                    </a>
                  ) : (
                    'Owner account unavailable'
                  )}
                </td>
                <td>Owner</td>
                <td>—</td>
                <td>
                  <a
                    href="#owner-transfer"
                    className="nkzw-button"
                    data-variant="quiet"
                    data-size="small"
                  >
                    Transfer ownership
                  </a>
                </td>
              </tr>
              {members.map(({ user, role, createdAt }) => (
                <tr key={user.id}>
                  <td>
                    <a className="void-admin-resource-link" href={`/admin/users/${user.id}`}>
                      {user.login}
                    </a>
                    {user.email && <span className="void-admin-team-email">{user.email}</span>}
                  </td>
                  <td>{role}</td>
                  <td>{formatDateTime(createdAt, tz)}</td>
                  <td>
                    <div className="void-admin-team-actions">
                      <form
                        method="post"
                        action={`/admin/projects/${projectId}/team/${user.id}/role`}
                      >
                        <FormSelector
                          label={`Role for ${user.login}`}
                          name="role"
                          options={roleOptions}
                          initialValue={role}
                          width={160}
                        />
                        <Button type="submit" variant="primary" size="small">
                          Save role
                        </Button>
                      </form>
                      <form
                        method="post"
                        action={`/admin/projects/${projectId}/team/${user.id}/remove`}
                        data-confirm={`Remove ${user.login} from this project?`}
                      >
                        <Button type="submit" variant="quiet" tone="danger" size="small">
                          Remove
                        </Button>
                      </form>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </AdminTable>
        </div>
      </SectionStack>

      <SectionStack>
        <h3>Add team member</h3>
        <form
          className="void-admin-team-add"
          method="post"
          action={`/admin/projects/${projectId}/team/add`}
        >
          <AdminEntityTypeahead
            label="Search registered users"
            selected={selected}
            onChange={setSelected}
            excludedIds={excluded}
          />
          <input type="hidden" name="userId" value={selected?.id ?? ''} />
          <FormSelector
            label="Project role"
            name="role"
            options={roleOptions}
            initialValue="reader"
            width={180}
          />
          <Button type="submit" disabled={!selected} variant="primary">
            Add member
          </Button>
        </form>
      </SectionStack>

      {invitations.length > 0 && (
        <SectionStack>
          <h3>Pending invitations ({invitations.length})</h3>
          <p>
            If email delivery is unavailable, share the invitation ID and ask the user to run{' '}
            <code>void project team accept &lt;invitation-id&gt;</code>.
          </p>
          <div className="void-admin-team-table-scroll">
            <AdminTable>
              <thead>
                <tr>
                  <th>Email</th>
                  <th>Role</th>
                  <th>Invitation ID</th>
                  <th>Expires</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {invitations.map((invitation) => (
                  <tr key={invitation.id}>
                    <td>{invitation.email}</td>
                    <td>{invitation.role}</td>
                    <td>
                      <code>{invitation.id}</code>
                    </td>
                    <td>{formatDateTime(invitation.expiresAt, tz)}</td>
                    <td>
                      <form
                        method="post"
                        action={`/admin/projects/${projectId}/team/invitations/${invitation.id}/revoke`}
                        data-confirm={`Revoke the invitation for ${invitation.email}?`}
                      >
                        <Button type="submit" variant="quiet" tone="danger" size="small">
                          Revoke
                        </Button>
                      </form>
                    </td>
                  </tr>
                ))}
              </tbody>
            </AdminTable>
          </div>
        </SectionStack>
      )}
    </PageStack>
  );
}
