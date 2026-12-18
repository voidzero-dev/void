import { Link, useRouter } from '@void/solid';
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

export default function UserDetailPage(props: Props) {
  const router = useRouter();
  // Lets the browser tests refresh this page and read `isPrefetched`.
  if (typeof window !== 'undefined') {
    (window as Window & { __userRouter?: typeof router }).__userRouter = router;
    // The signal the page reads while it renders.
    (window as Window & { __userRenderSignal?: AbortSignal }).__userRenderSignal =
      router.prefetchSignal;
  }
  return (
    <div>
      <h1>{props.user.name}</h1>
      <p>Email: {props.user.email}</p>
      <Link href="/users" prefetch>
        &larr; Back to Users
      </Link>
    </div>
  );
}
