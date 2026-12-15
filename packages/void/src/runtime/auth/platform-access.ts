/**
 * The sign-in Void adds for a request to a Void platform project protected by Cloudflare Access:
 * the visitor that platform dispatch verified is the signed-in user. Nothing to configure. Other
 * requests don't get the plugin, so the app's own sign-in methods apply.
 */
import type { BetterAuthOptions, BetterAuthPlugin, GenericEndpointContext } from 'better-auth';
import { APIError } from 'better-auth/api';
import {
  CLOUDFLARE_ACCESS_PLUGIN_ID,
  MISSING,
  accessSessionPlugin,
  dispatchCheck,
  startingAccessSession,
  takeoverMarker,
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

/**
 * For a minute after Access takes over an account, nothing else may start a session or add a login
 * for it: a sign-in, sign-up or password change that read the account before the takeover would
 * otherwise save one after it. Each check runs once the row exists, so a row saved before the
 * marker is deleted by the takeover, and one saved after it is deleted here.
 */
function withTakeoverGuard(options: BetterAuthOptions, bound: VoidAuthRequest): BetterAuthOptions {
  const hooks = options.databaseHooks;
  const guard = async (
    userId: string,
    ctx: GenericEndpointContext | null,
    remove: (ctx: GenericEndpointContext) => Promise<void>,
  ) => {
    if (!ctx || startingAccessSession.get(bound) === userId) {
      return;
    }
    const marker = await ctx.context.internalAdapter.findVerificationValue(takeoverMarker(userId));
    if (marker && new Date(marker.expiresAt).getTime() > Date.now()) {
      await remove(ctx);
      throw new APIError('UNAUTHORIZED', {
        code: 'ACCOUNT_TAKEN_OVER',
        message: 'This account was just signed in through Cloudflare Access. Try again later.',
      });
    }
  };
  return {
    ...options,
    databaseHooks: {
      ...hooks,
      session: {
        ...hooks?.session,
        create: {
          ...hooks?.session?.create,
          after: async (session, ctx) => {
            await guard(session.userId, ctx, (endpoint) =>
              endpoint.context.internalAdapter.deleteSession(session.token),
            );
            await hooks?.session?.create?.after?.(session, ctx);
          },
        },
      },
      account: {
        ...hooks?.account,
        create: {
          ...hooks?.account?.create,
          after: async (account, ctx) => {
            await guard(account.userId, ctx, (endpoint) =>
              endpoint.context.internalAdapter.deleteAccount(account.id),
            );
            await hooks?.account?.create?.after?.(account, ctx);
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
  // Every request to a platform Worker, since other sign-in happens on its public hosts.
  const checked = hasPlatformAccess() ? withTakeoverGuard(options, bound) : options;
  const plugin = platformAccessPlugin(bound);
  // First, so its 404 answers before another plugin's `onRequest` sees the request.
  return plugin ? { ...checked, plugins: [plugin, ...(checked.plugins ?? [])] } : checked;
}
