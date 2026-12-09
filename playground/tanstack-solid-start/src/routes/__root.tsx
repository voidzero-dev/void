import { HeadContent, Link, Scripts, createRootRoute } from '@tanstack/solid-router';
import type { JSX } from 'solid-js';
import { HydrationScript } from 'solid-js/web';

export const Route = createRootRoute({
  head: () => ({
    meta: [
      // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- HTML declares the canonical UTF-8 encoding label.
      { charset: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
    ],
  }),
  shellComponent: RootDocument,
});

function RootDocument(props: { children: JSX.Element }) {
  return (
    <html lang="en">
      <head>
        <HydrationScript />
      </head>
      <body>
        <HeadContent />
        <nav style={{ padding: '8px', display: 'flex', gap: '16px' }}>
          <Link to="/" activeProps={{ style: { 'font-weight': 'bold' } }}>
            Home
          </Link>
          <Link to="/users" activeProps={{ style: { 'font-weight': 'bold' } }}>
            Users
          </Link>
        </nav>
        <hr />
        {props.children}
        <Scripts />
      </body>
    </html>
  );
}
