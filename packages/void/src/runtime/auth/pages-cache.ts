import type { BetterAuthClientOptions, BetterAuthClientPlugin } from 'better-auth/client';
import { notifySessionChange } from '../../pages/session-change.ts';
import { isPlainObject } from '../../shared/plain-object.ts';

const pagesCachePlugin = {
  id: 'void-pages-cache',
  fetchPlugins: [
    {
      id: 'void-pages-cache',
      name: 'void-pages-cache',
      hooks: {
        // Runs before the auth call resolves, so a visit right after
        // `await auth.signOut()` already misses the old session's pages.
        // Reading the session uses GET; calls that change it do not.
        onSuccess(context) {
          if ((context.request.method ?? 'GET').toUpperCase() !== 'GET') {
            // A social redirect or a sign-up awaiting verification has not
            // started a session yet. Better Auth returns a user and token when it has.
            const data: unknown = context.data;
            const path = new URL(context.request.url, 'http://localhost').pathname;
            notifySessionChange(
              path.endsWith('/sign-out') ||
                path.endsWith('/revoke-sessions') ||
                (isPlainObject(data) && isPlainObject(data.user) && typeof data.token === 'string'),
            );
          }
        },
      },
    },
  ],
} satisfies BetterAuthClientPlugin;

/** Adds the plugin that clears the Pages page-data cache when the session changes. */
export function withPagesCache<Options extends BetterAuthClientOptions>(
  options?: Options,
): Options {
  return {
    ...options,
    plugins: [...(options?.plugins ?? []), pagesCachePlugin],
  } as Options;
}
