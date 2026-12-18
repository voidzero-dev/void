import { Link, useRouter } from '@void/react';
import { useEffect, useState } from 'react';
import type { PagePrefetch } from 'void/routes';
import type { Props } from './[id].server.ts';

// Records each call so the browser tests can check when Void prefetches this page.
// An app would start this page's requests in its data client here.
export const prefetch: PagePrefetch<'/users/[id]'> = ({ params, url, context, signal }) => {
  const test = window as Window & {
    __userPrefetches?: Array<{ id: string; path: string; appName: string; dataClient: string }>;
    __failUserPrefetch?: string;
    __userPrefetchSignals?: Record<string, AbortSignal>;
  };
  (test.__userPrefetches ??= []).push({
    id: params.id,
    path: url.pathname,
    appName: context.appName,
    dataClient: context.dataClient,
  });
  (test.__userPrefetchSignals ??= {})[url.pathname] = signal;
  if (test.__failUserPrefetch === url.pathname) {
    test.__failUserPrefetch = undefined;
    return Promise.reject(new Error('Prefetch failed'));
  }
  return Promise.resolve();
};

export default function UserDetailPage({ user }: Props) {
  const router = useRouter();
  // Lets the browser tests check the signal the page reads while it renders.
  useState(() => {
    if (typeof window !== 'undefined') {
      (window as Window & { __userRenderSignal?: AbortSignal }).__userRenderSignal =
        router.prefetchSignal;
    }
  });
  // Lets the browser tests refresh this page and read `isPrefetched`.
  useEffect(() => {
    (window as Window & { __userRouter?: typeof router }).__userRouter = router;
  }, [router]);
  return (
    <div>
      <h1>{user.name}</h1>
      <p>Email: {user.email}</p>
      <Link href="/users" prefetch>
        &larr; Back to Users
      </Link>
    </div>
  );
}
