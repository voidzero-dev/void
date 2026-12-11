import type { BetterAuthClientOptions, BetterAuthClientPlugin } from 'better-auth/client';
import { notifySessionChange } from '../../pages/session-change.ts';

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
            notifySessionChange();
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
