/** @jsxImportSource react */

import { Button } from '@nkzw/design';
import { Link } from '@void/react';
import { CircleAlert } from 'lucide-react';
import { AuthPage } from './AuthPage.tsx';
export function AdminErrorPage({
  message,
  status,
  platformName,
}: {
  message: string;
  status: number;
  platformName: string;
}) {
  return (
    <AuthPage platformName={platformName}>
      <CircleAlert size={32} aria-label="Error" />
      <div className="void-auth-lead">
        <h1 id="void-auth-title">{status === 401 ? 'Sign in again' : 'Unable to continue'}</h1>
        <p>{message}</p>
      </div>
      {status === 401 ? (
        <form method="post" action="/admin/logout">
          <Button variant="primary" type="submit">
            Sign in again
          </Button>
        </form>
      ) : (
        <Link className="nkzw-button" data-variant="primary" href="/admin/">
          Refresh dashboard
        </Link>
      )}
    </AuthPage>
  );
}
