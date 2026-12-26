/** @jsxImportSource react */

import { Button } from '@nkzw/design';
import { CircleAlert } from 'lucide-react';
import { AuthPage } from './AuthPage.tsx';

export function LoginErrorPage({
  message,
  details = [],
  platformName,
}: {
  message: string;
  details?: ReadonlyArray<string>;
  platformName: string;
}) {
  return (
    <AuthPage platformName={platformName}>
      <CircleAlert size={32} aria-label="Error" />
      <div className="void-auth-lead">
        <h1 id="void-auth-title">Login failed</h1>
        <p>{message}</p>
      </div>
      {details.map((detail) => (
        <p key={detail} className="void-auth-note">
          {detail}
        </p>
      ))}
      <form method="post" action="/admin/logout">
        <Button variant="primary" type="submit">
          Start a new sign-in
        </Button>
      </form>
    </AuthPage>
  );
}
