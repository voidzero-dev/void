/**
 * The sign-in Void adds to every app with Void auth: on a Void platform project protected by
 * Cloudflare Access, the visitor that platform dispatch verified is the signed-in user. Nothing
 * to configure. Elsewhere it does nothing, so the app's own sign-in methods apply.
 */
import type { BetterAuthOptions, BetterAuthPlugin } from 'better-auth';
import {
  CLOUDFLARE_ACCESS_PLUGIN_ID,
  MISSING,
  accessSessionPlugin,
  dispatchCheck,
} from './access-session.ts';
import type { CloudflareAccessIdentity } from './access-session.ts';
import { DEV_ACCESS_EMAIL, readDispatchAccess } from './dispatch-access.ts';
import { withVoidAuthRequest } from './request-plugins.ts';
import type { VoidAuthRequest } from './request-plugins.ts';

const PLATFORM_ACCESS_PLUGIN_ID = 'void-platform-access';

/** The plugin for a request that isn't behind Access that Void manages: no hooks, no blocked paths. */
const INACTIVE: BetterAuthPlugin = { id: PLATFORM_ACCESS_PLUGIN_ID };

/** `VOID_DEV_ACCESS_EMAIL`, which only the routing module Void compiles for its dev server sets. */
function devAccessIdentity(bound: VoidAuthRequest): CloudflareAccessIdentity | null {
  if (!bound.dev) {
    return null;
  }
  const email = (globalThis as { [DEV_ACCESS_EMAIL]?: unknown })[DEV_ACCESS_EMAIL];
  return typeof email === 'string' ? { email: email.toLowerCase(), name: null } : null;
}

/**
 * Whether the request is protected decides everything: dispatch sets `Void-Access-Project` on
 * every request to a protected project's host, and only there. On `void dev`,
 * `VOID_DEV_ACCESS_EMAIL` makes every request a protected one from that person.
 */
function bindPlatformAccess(bound: VoidAuthRequest): BetterAuthPlugin {
  if (readDispatchAccess(bound.request.headers) !== undefined) {
    return accessSessionPlugin({
      id: PLATFORM_ACCESS_PLUGIN_ID,
      // A rewrite can look the session up again with the new request's headers; dispatch's
      // headers carry over, and a request without them is someone Access didn't vouch for.
      source: async (headers) => {
        const dispatched = readDispatchAccess(headers);
        return dispatched === undefined ? MISSING : dispatchCheck(dispatched.identity);
      },
      devIdentity: null,
      bound,
    });
  }
  const devIdentity = devAccessIdentity(bound);
  if (devIdentity) {
    return accessSessionPlugin({
      id: PLATFORM_ACCESS_PLUGIN_ID,
      source: async () => MISSING,
      devIdentity,
      bound,
    });
  }
  return INACTIVE;
}

/**
 * Adds the Void platform Access sign-in to `options`, unless the app signs people in with
 * `cloudflareAccess()` itself, which then decides alone as before.
 */
export function withPlatformAccess(options: BetterAuthOptions): BetterAuthOptions {
  if (options.plugins?.some((plugin) => plugin.id === CLOUDFLARE_ACCESS_PLUGIN_ID)) {
    return options;
  }
  return {
    ...options,
    plugins: [...(options.plugins ?? []), withVoidAuthRequest(INACTIVE, bindPlatformAccess)],
  };
}
