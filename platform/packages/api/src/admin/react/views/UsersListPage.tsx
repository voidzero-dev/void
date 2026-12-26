/** @jsxImportSource react */

import { Avatar, Button, Tooltip } from '@nkzw/design';
import { Link } from '@void/react';
import { useRequest, useView } from 'react-fate';
import { UsersPageView, usersPageRequest, pageMode } from '../../fate/views.ts';
import type { AdminPageProps } from '../page-utils.ts';
import { useResettableState } from '../use-resettable-state.ts';
import { AdminTable } from './AdminTable.tsx';
import { formatDateTime } from './format.ts';
import { Layout } from './Layout.tsx';
import { Pagination } from './Pagination.tsx';
import { SearchForm } from './SearchForm.tsx';
import { SectionStack } from './SectionStack.tsx';
import { StatusBadge } from './StatusBadge.tsx';

export function UsersListPage({ path, platformName, username }: AdminPageProps) {
  const { usersPage: ref } = useRequest(usersPageRequest(path), { mode: pageMode.directory });
  const pageData = useView(UsersPageView, ref);
  if (!pageData) {
    throw new Error('Users page data is unavailable.');
  }
  const { users, search, page, totalPages, tz } = pageData;
  const [filter, setFilter] = useResettableState(search);
  const selectedUser = pageData.suggestions.find((item) => item.id === search);
  return (
    <Layout platformName={platformName} title="Users" username={username}>
      <SectionStack>
        <h1>Users</h1>
        <SearchForm
          action="/admin/users"
          kind="users"
          label="Search users"
          value={filter ?? ''}
          onChange={setFilter}
          initialValue={search}
          initialSelection={selectedUser}
        />
        <AdminTable className="void-admin-users-table">
          <thead>
            <tr>
              <th>Login</th>
              <th>Provider</th>
              <th>Email</th>
              <th>Plan</th>
              <th>Role</th>
              <th>Status</th>
              <th>Created</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {users.map((user) => (
              <tr key={user.id}>
                <td>
                  <div className="void-person">
                    <Avatar decorative size="small" variant="color" name={user.login} />
                    <Link
                      className="void-admin-resource-link void-admin-user-link"
                      href={`/admin/users/${user.id}`}
                      title={user.login}
                    >
                      {user.login}
                    </Link>
                  </div>
                </td>
                <td>{user.provider}</td>
                <td>
                  <Tooltip content={user.email} disabled={!user.email}>
                    <span className="void-ellipsis" tabIndex={0}>
                      {user.email ?? '-'}
                    </span>
                  </Tooltip>
                </td>
                <td>{user.plan}</td>
                <td>{user.role}</td>
                <td>
                  <StatusBadge
                    label={user.suspended_reason ? 'suspended' : 'active'}
                    variant={user.suspended_reason ? 'warning' : 'success'}
                  />
                </td>
                <td>{formatDateTime(user.created_at, tz)}</td>
                <td>
                  <form
                    method="post"
                    action={`/admin/users/${user.id}/delete`}
                    data-confirm={`Delete user "${user.login}" and all their projects?`}
                  >
                    <Button type="submit" variant="quiet" tone="danger" size="small">
                      Delete
                    </Button>
                  </form>
                </td>
              </tr>
            ))}
          </tbody>
        </AdminTable>
        {users.length === 0 && (
          <p>
            <em>No users found.</em>
          </p>
        )}
        {page !== null && page !== undefined && totalPages !== null && totalPages !== undefined && (
          <Pagination page={page} totalPages={totalPages} baseUrl="/admin/users" />
        )}
      </SectionStack>
    </Layout>
  );
}
