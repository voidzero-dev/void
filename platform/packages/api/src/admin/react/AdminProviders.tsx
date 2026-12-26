/** @jsxImportSource react */

import { useShared } from '@void/react';
import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { FateClient } from 'react-fate';
import { createAdminFateClient } from '../fate/client.ts';
import { AdminFateErrorBoundary } from './AdminFateErrorBoundary.tsx';
import { useAdminPrefetch } from './prefetch.ts';

type AdminShared = {
  platformName?: string;
  adminFateSession?: string;
  adminFateSnapshot?: Parameters<ReturnType<typeof createAdminFateClient>['hydrate']>[0];
  adminPageUrl?: string;
};

export function AdminProviders({ children }: { children: ReactNode }) {
  const shared = useShared<AdminShared>();
  const session = shared.adminFateSession ?? 'guest';
  const fate = useMemo(() => {
    const client = createAdminFateClient({
      requestMode: 'stale-while-revalidate',
      url: typeof window === 'undefined' ? 'http://localhost/admin/fate' : '/admin/fate',
      fetch: (input, init) =>
        fetch(input, {
          ...init,
          credentials: 'same-origin',
        }).then((response) => {
          if (response.redirected && new URL(response.url).pathname === '/admin/login') {
            window.location.assign('/admin/login');
            throw new Error('Administrator session expired.');
          }
          return response;
        }),
    });
    if (shared.adminFateSnapshot) {
      client.hydrate(shared.adminFateSnapshot);
    }
    return client;
    // The snapshot bootstraps SSR once; a client survives navigations until the session changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);
  return (
    <div {...useAdminPrefetch(fate)}>
      <FateClient client={fate} key={session}>
        <AdminFateErrorBoundary
          key={shared.adminPageUrl}
          platformName={shared.platformName ?? 'Void Platform'}
        >
          {children}
        </AdminFateErrorBoundary>
      </FateClient>
    </div>
  );
}
