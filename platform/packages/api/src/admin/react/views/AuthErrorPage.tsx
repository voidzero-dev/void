/** @jsxImportSource react */

import { Button } from '@nkzw/design';
import { Layout } from './Layout.tsx';
import { SectionStack } from './SectionStack.tsx';

export function AuthErrorPage({
  message,
  platformName,
  username,
}: {
  message: string;
  platformName: string;
  username?: string;
}) {
  return (
    <Layout platformName={platformName} title="Authentication settings" username={username}>
      <SectionStack as="form" method="post" action="/admin/logout">
        <h1>Authentication settings</h1>
        <p>{message}</p>
        <Button type="submit" variant="primary">
          Sign in again
        </Button>
      </SectionStack>
    </Layout>
  );
}
