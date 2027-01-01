import { Button } from '@nkzw/design';
import type { Props } from './index.server.ts';

export const layout = 'dashboard';

export default function AuthenticatedPage({ user }: Props) {
  return (
    <main className="dashboard-main">
      <section className="wrapper wrapper--ticks dashboard-page dashboard-home">
        <div className="dashboard-stack dashboard-overview">
          <div className="dashboard-stack">
            <h1 className="dashboard-heading">You’re signed in.</h1>
            <p className="dashboard-description">
              Authenticated as <strong className="dashboard-identity">{user.login}</strong>.
            </p>
          </div>
          <div className="dashboard-actions">
            <a href="/projects" className="nkzw-button" data-variant="primary">
              Projects
            </a>
            <a href="/account" className="nkzw-button" data-variant="quiet">
              Manage login methods
            </a>
            <form method="post" action="/logout">
              <Button type="submit" variant="quiet">
                Sign out
              </Button>
            </form>
          </div>
        </div>
      </section>
    </main>
  );
}
