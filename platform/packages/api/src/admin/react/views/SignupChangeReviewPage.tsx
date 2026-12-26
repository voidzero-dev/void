/** @jsxImportSource react */

import { Button } from '@nkzw/design';
import { Link } from '@void/react';
import { UserX } from 'lucide-react';
import type { RefusedAccounts } from '../../../auth/identities.ts';
import { AdminTable } from './AdminTable.tsx';
import { Layout } from './Layout.tsx';
import { Notice } from './Notice.tsx';
import { SectionStack } from './SectionStack.tsx';

/** Shown before an Access change that existing accounts would no longer pass at sign-in. */
export function SignupChangeReviewPage({
  change,
  changed,
  refused,
  action,
  returnTo,
  fields,
  platformName,
  username,
}: {
  change: string;
  changed: boolean;
  refused: RefusedAccounts;
  action: string;
  returnTo: string;
  fields: ReadonlyArray<readonly [name: string, value: string]>;
  platformName: string;
  username?: string;
}) {
  const more = refused.total - refused.accounts.length;
  return (
    <Layout platformName={platformName} title="Review access change" username={username}>
      <SectionStack>
        <h1>Review access change</h1>
        {changed && <p>The affected accounts changed. Review the updated list before saving.</p>}
        <Notice
          status="warning"
          title={`${refused.total} existing ${refused.total === 1 ? 'account' : 'accounts'} will lose access`}
          description={`${change} leaves nothing that admits ${refused.total === 1 ? 'this account' : 'these accounts'}. Void refuses each one at its next sign-in, then ends its sessions and revokes the project deploy tokens it created. Add a direct grant first to keep someone.`}
        />
        <AdminTable>
          <thead>
            <tr>
              <th>Account</th>
              <th>Email</th>
            </tr>
          </thead>
          <tbody>
            {refused.accounts.map((account) => (
              <tr key={account.id}>
                <td>
                  <span className="void-admin-access-refused-account">
                    <UserX size={16} aria-hidden />
                    <Link className="void-admin-resource-link" href={`/admin/users/${account.id}`}>
                      {account.login}
                    </Link>
                  </span>
                </td>
                <td>{account.email ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </AdminTable>
        {more > 0 && <p>And {more} more.</p>}
        <form method="post" action={action} className="void-admin-team-actions">
          {fields.map(([name, value], index) => (
            <input key={`${name}:${index}`} type="hidden" name={name} defaultValue={value} />
          ))}
          <Button type="submit" variant="quiet" tone="danger">
            Save anyway
          </Button>
          <Link href={returnTo} className="nkzw-button" data-variant="quiet">
            Cancel
          </Link>
        </form>
      </SectionStack>
    </Layout>
  );
}
