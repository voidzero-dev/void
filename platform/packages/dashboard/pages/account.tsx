import { Button } from '@nkzw/design';
import type { Props } from './account.server.ts';

export const layout = 'dashboard';

export default function AccountPage({ methods, error }: Props) {
  return (
    <main className="wrapper dashboard-page">
      <h1>Linked login methods</h1>
      <p>
        Sign in to your existing account again before linking another method. You will review and
        confirm the new identity before it is linked.
      </p>
      {error && <p>{error}</p>}
      <div className="dashboard-stack">
        {methods.map((method) => (
          <form key={method.id} method="post">
            <input type="hidden" name="connectionId" value={method.id} />
            <Button type="submit" variant="primary">{`Link ${method.label}`}</Button>
          </form>
        ))}
      </div>
      <h2>Sessions</h2>
      <p>
        Sign out of every browser, CLI and connected app that uses your account. Project deploy
        tokens keep working.
      </p>
      <form method="post">
        <input type="hidden" name="intent" value="sign-out-everywhere" />
        <Button type="submit" variant="quiet">
          Sign out everywhere
        </Button>
      </form>
      <a href="/">Back to account</a>
    </main>
  );
}
