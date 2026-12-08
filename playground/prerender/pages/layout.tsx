import { Link } from '@void/react';
import type { ReactNode } from 'react';
import './styles.css';

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <div className="example-container">
      <header>
        <nav aria-label="Playground">
          <Link href="/">Route Prerendering Playground</Link> |{' '}
          <a href="https://void.cloud/guide/edge/prerendering#prerendering-routes">
            Route prerendering guide
          </a>
        </nav>
      </header>
      <hr />
      <main>{children}</main>
    </div>
  );
}
