/** @jsxImportSource react */

import { Link } from '@void/react';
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
      <div className="void-auth-status void-auth-status-error" aria-label="Error">
        !
      </div>
      <div className="void-auth-lead">
        <h1 id="void-auth-title">{status === 401 ? 'Sign in again' : 'Unable to continue'}</h1>
        <p>{message}</p>
      </div>
      {status === 401 ? (
        <form method="post" action="/admin/logout">
          <button className="void-auth-button void-auth-button-primary" type="submit">
            Sign in again
          </button>
        </form>
      ) : (
        <Link className="void-auth-button void-auth-button-primary" href="/admin/">
          Refresh dashboard
        </Link>
      )}
    </AuthPage>
  );
}
