import { createAuthClient as createBetterAuthClient } from 'better-auth/svelte';
import { withPagesCache } from './pages-cache.ts';

export const createAuthClient = ((options) =>
  createBetterAuthClient(withPagesCache(options))) as typeof createBetterAuthClient;
type BetterAuthClientInstance = ReturnType<typeof createAuthClient>;
export const auth: BetterAuthClientInstance = createAuthClient({ basePath: '/api/auth' });
