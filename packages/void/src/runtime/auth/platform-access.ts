/**
 * The sign-in Void adds for a request to a Void platform project protected by Cloudflare Access:
 * the visitor that platform dispatch verified is the signed-in user. Nothing to configure. Other
 * requests don't get the plugin, so the app's own sign-in methods apply.
 */
import type { BetterAuthOptions, BetterAuthPlugin } from 'better-auth';
import { APIError } from 'better-auth/api';
import {
  CLOUDFLARE_ACCESS_PLUGIN_ID,
  MISSING,
  accessSessionPlugin,
  dispatchCheck,
} from './access-session.ts';
import type { CloudflareAccessIdentity } from './access-session.ts';
import { DEV_ACCESS_EMAIL, hasPlatformAccess, readDispatchAccess } from './dispatch-access.ts';
import type { VoidAuthRequest } from './request-plugins.ts';

const PLATFORM_ACCESS_PLUGIN_ID = 'void-platform-access';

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
function platformAccessPlugin(bound: VoidAuthRequest): BetterAuthPlugin | null {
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
  return null;
}

/** Better Auth's password sign-ins: each reads the password login, checks it, then starts a session. */
const PASSWORD_SIGN_IN_PATHS = new Set([
  '/sign-in/email',
  '/sign-in/username',
  '/sign-in/phone-number',
]);

/**
 * Access sign-in deletes the password logins of an account whose email nobody verified, then its
 * sessions. A password sign-in on a host without Access could read the password login before that
 * and start its session after. Checking for the password login once the session exists closes the
 * gap: if the check still finds it, Access sign-in hasn't deleted it yet, and will delete this
 * session along with the others.
 */
function withPasswordSessionCheck(options: BetterAuthOptions): BetterAuthOptions {
  const hooks = options.databaseHooks;
  const after = hooks?.session?.create?.after;
  return {
    ...options,
    databaseHooks: {
      ...hooks,
      session: {
        ...hooks?.session,
        create: {
          ...hooks?.session?.create,
          after: async (session, ctx) => {
            if (ctx && PASSWORD_SIGN_IN_PATHS.has(ctx.path)) {
              const accounts = await ctx.context.internalAdapter.findAccounts(session.userId);
              if (!accounts.some((account) => account.providerId === 'credential')) {
                await ctx.context.internalAdapter.deleteSession(session.token);
                throw new APIError('UNAUTHORIZED', {
                  code: 'INVALID_EMAIL_OR_PASSWORD',
                  message: 'Invalid email or password',
                });
              }
            }
            await after?.(session, ctx);
          },
        },
      },
    },
  };
}

/**
 * Adds the Void platform Access sign-in to the options for a protected request, unless the app
 * signs people in with `cloudflareAccess()` itself, which then decides alone as before.
 */
export function withPlatformAccess(
  options: BetterAuthOptions,
  bound: VoidAuthRequest,
): BetterAuthOptions {
  if (options.plugins?.some((plugin) => plugin.id === CLOUDFLARE_ACCESS_PLUGIN_ID)) {
    return options;
  }
  // Every request to a platform Worker, since password sign-in happens on its public hosts.
  const checked = hasPlatformAccess() ? withPasswordSessionCheck(options) : options;
  const plugin = platformAccessPlugin(bound);
  // First, so its 404 answers before another plugin's `onRequest` sees the request.
  return plugin ? { ...checked, plugins: [plugin, ...(checked.plugins ?? [])] } : checked;
}
