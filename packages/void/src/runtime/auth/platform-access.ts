/**
 * The sign-in Void adds for a request to a Void platform project protected by Cloudflare Access:
 * the visitor that platform dispatch verified is the signed-in user. Nothing to configure. Other
 * requests don't get the plugin, so the app's own sign-in methods apply.
 */
import type { BetterAuthOptions, BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { deleteSessionCookie } from 'better-auth/cookies';
import { readAppCallScope } from '../app-call/state.ts';
import {
  MISSING,
  accessSessionPlugin,
  dispatchCheck,
  activeTakeover,
  repeatTakeoverWipe,
} from './access-session.ts';
import type { CloudflareAccessIdentity } from './access-session.ts';
import { DEV_ACCESS_EMAIL, hasPlatformAccess, readDispatchAccess } from './dispatch-access.ts';
import type { VoidAuthRequest } from './request-plugins.ts';

const PLATFORM_ACCESS_PLUGIN_ID = 'void-platform-access';

/** `VOID_DEV_ACCESS_EMAIL`, which only the routing module Void compiles for its dev server sets. */
function devAccessIdentity(bound: VoidAuthRequest): CloudflareAccessIdentity | null {
  // A call from another dev server is for the person it carries, which this sign-in doesn't take.
  if (!bound.dev || readAppCallScope()?.incoming) {
    return null;
  }
  const email = (globalThis as { [DEV_ACCESS_EMAIL]?: unknown })[DEV_ACCESS_EMAIL];
  return typeof email === 'string' ? { email: email.toLowerCase(), name: null } : null;
}

/**
 * Whether the request the instance is built for (`built`) is protected decides everything:
 * dispatch sets `Void-Access-Project` on every request to a protected project's host, and only
 * there. On `void dev`, `VOID_DEV_ACCESS_EMAIL` makes every request a protected one from that
 * person. The plugin reads each later request from `bound`.
 */
function platformAccessPlugin(
  bound: VoidAuthRequest,
  built: VoidAuthRequest,
): BetterAuthPlugin | null {
  if (dispatchManagesAccess(built)) {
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
      guardTakeover: true,
      appCallUsers: null,
    });
  }
  const devIdentity = devAccessIdentity(built);
  if (devIdentity) {
    return accessSessionPlugin({
      id: PLATFORM_ACCESS_PLUGIN_ID,
      source: async () => MISSING,
      devIdentity,
      bound,
      guardTakeover: true,
      appCallUsers: null,
    });
  }
  return null;
}

function dispatchManagesAccess(bound: VoidAuthRequest): boolean {
  return readDispatchAccess(bound.request.headers) !== undefined;
}

/**
 * What `withPlatformAccess` adds for this request, as a string. Requests with the same key get the
 * same plugins, so they can share one auth instance.
 */
export function platformAccessKey(bound: VoidAuthRequest): string {
  const signIn = dispatchManagesAccess(bound)
    ? 'dispatch'
    : (devAccessIdentity(bound)?.email ?? '');
  return `${signIn}:${hasPlatformAccess()}`;
}

const TAKEOVER_GUARD_PLUGIN_ID = 'void-access-takeover-guard';

type TakeoverGuardContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

/** The email Access verified for this request, if it has one. */
function verifiedAccessEmail(bound: VoidAuthRequest): string | null {
  const dispatched = readDispatchAccess(bound.request.headers);
  if (dispatched === undefined) {
    return devAccessIdentity(bound)?.email ?? null;
  }
  const check = dispatchCheck(dispatched.identity);
  return check.status === 'verified' ? check.identity.email : null;
}

/** The users an auth request touched, with their emails: its session's, a new session's, or one it returned. */
function touchedUsers(ctx: TakeoverGuardContext): Map<string, string | null> {
  const users = new Map<string, string | null>();
  const add = (user: unknown) => {
    if (typeof user === 'object' && user !== null && 'id' in user && typeof user.id === 'string') {
      const email = 'email' in user && typeof user.email === 'string' ? user.email : null;
      users.set(user.id, email?.toLowerCase() ?? null);
    }
  };
  add(ctx.context.session?.user);
  add(ctx.context.newSession?.user);
  const returned: unknown = ctx.context.returned;
  if (typeof returned === 'object' && returned !== null && 'user' in returned) {
    add(returned.user);
  }
  return users;
}

/**
 * For a minute after Access takes over an account, only Access may touch it. After every auth
 * endpoint on a platform Worker, including the session lookup behind each page, this finds the
 * users the request touched. For one whose takeover still holds, unless Access verified that
 * person on this request, it runs the wipe again, clears the session cookies (cached session data
 * included) and refuses: a 401, or no session from a lookup. That covers a password or session the
 * request saved, by whichever path, before the response leaves.
 */
function takeoverGuardPlugin(bound: VoidAuthRequest): BetterAuthPlugin {
  return {
    id: TAKEOVER_GUARD_PLUGIN_ID,
    hooks: {
      after: [
        {
          matcher: () => true,
          handler: createAuthMiddleware(async (ctx) => {
            const verified = verifiedAccessEmail(bound);
            for (const [userId, email] of touchedUsers(ctx)) {
              if (
                (verified !== null && email === verified) ||
                !(await activeTakeover(ctx.context, userId))
              ) {
                continue;
              }
              await repeatTakeoverWipe(ctx.context, userId);
              deleteSessionCookie(ctx);
              if (ctx.path === '/get-session') {
                return ctx.json(null);
              }
              throw new APIError('UNAUTHORIZED', {
                code: 'ACCOUNT_TAKEN_OVER',
                message:
                  'This account was just signed in through Cloudflare Access. Try again later.',
              });
            }
            return undefined;
          }),
        },
      ],
    },
  };
}

/**
 * Adds the Void platform Access sign-in to the options for a protected request. Only for an app
 * with no auth of its own (see `resolveVoidAuthOptions`). `built` is the request the instance
 * is built for, the one `platformAccessKey` keyed it by; `bound` is each later request.
 */
export function withPlatformAccess(
  options: BetterAuthOptions,
  bound: VoidAuthRequest,
  built: VoidAuthRequest,
): BetterAuthOptions {
  const plugin = platformAccessPlugin(bound, built);
  // On every request to a platform Worker, since other sign-in happens on its public hosts.
  const guard = hasPlatformAccess() ? takeoverGuardPlugin(bound) : null;
  if (!plugin && !guard) {
    return options;
  }
  // The sign-in first, so its 404 answers before another plugin's `onRequest` sees the request.
  // The guard last, so it sees what every other after-hook did.
  return {
    ...options,
    plugins: [...(plugin ? [plugin] : []), ...(options.plugins ?? []), ...(guard ? [guard] : [])],
  };
}
