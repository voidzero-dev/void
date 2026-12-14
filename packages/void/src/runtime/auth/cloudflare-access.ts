import type { BetterAuthPlugin, Session, User } from 'better-auth';
import { createAuthMiddleware } from 'better-auth/api';
import { deleteSessionCookie, setSessionCookie } from 'better-auth/cookies';
import { getSessionDefaultFields, parseSessionOutput, parseUserOutput } from 'better-auth/db';
import { nonEmptyString, resolveIdentitySource } from './cloudflare-access-identity.ts';
import type {
  AccessCheck,
  AccessIdentitySource,
  CloudflareAccessIdentity,
} from './cloudflare-access-identity.ts';
import { withVoidAuthRequest } from './request-plugins.ts';
import type { VoidAuthRequest } from './request-plugins.ts';
import { isTrustedRequestOrigin } from './trusted-origin.ts';

export type CloudflareAccessOptions = {
  /**
   * Your Zero Trust team domain, such as `https://your-team.cloudflareaccess.com`.
   * It is the tokens' issuer and serves their signing keys.
   */
  teamDomain: string;
  /**
   * The Application Audience (AUD) tag of the Access application in front of
   * the app, or several. A token must carry one. An empty value signs nobody in.
   */
  audience: string | ReadonlyArray<string>;
  /**
   * The user to sign in on Void's dev server when a request carries no Access
   * token. Ignored in production builds.
   */
  devUser?: { email: string; name?: string };
};

/**
 * Better Auth endpoints an Access app serves. The others (update-user,
 * list-sessions, revoke-session and so on) trust the session cookie without
 * this plugin's check, so a stolen cookie could use them.
 */
const ALLOWED_AUTH_PATHS = new Set(['/get-session', '/sign-out']);

function isAllowedAuthPath(pathname: string, basePath: string): boolean {
  const base = basePath.replace(/\/+$/, '');
  if (pathname !== base && !pathname.startsWith(`${base}/`)) {
    return false;
  }
  return ALLOWED_AUTH_PATHS.has(pathname.slice(base.length).replace(/\/+$/, ''));
}

type SessionAction =
  | { kind: 'keep' }
  | { kind: 'hide' }
  | { kind: 'drop' }
  | { kind: 'start'; identity: CloudflareAccessIdentity }
  | { kind: 'connect'; identity: CloudflareAccessIdentity };

/** Which session a request without a matching one may begin, if any. */
type SessionStart = 'session' | 'connection' | null;

/**
 * A session is kept only while its requests carry a verified token for the
 * same person (or, on the dev server, while a request without a token belongs
 * to the dev user). A verified token for someone else starts their session in
 * its place, when the request may start one; on a WebSocket upgrade, the
 * connection gets that person without saving a session. When the token couldn't be
 * checked, the request is signed out but the session is kept, so an outage of
 * the certs endpoint doesn't end everyone's session. Anything else ends it.
 */
function decideSession(input: {
  access: AccessCheck;
  devIdentity: CloudflareAccessIdentity | null;
  sessionEmail: string | null;
  start: SessionStart;
}): SessionAction {
  const { access } = input;
  const identity =
    access.status === 'verified'
      ? access.identity
      : access.status === 'missing'
        ? input.devIdentity
        : null;
  if (identity && input.sessionEmail === identity.email) {
    return { kind: 'keep' };
  }
  if (identity && input.start === 'session') {
    return { kind: 'start', identity };
  }
  if (identity && input.start === 'connection') {
    return { kind: 'connect', identity };
  }
  if (input.sessionEmail === null) {
    return { kind: 'keep' };
  }
  return access.status === 'unavailable' ? { kind: 'hide' } : { kind: 'drop' };
}

/** The user's email and session token from `/get-session`'s result. */
function readReturnedSession(returned: unknown): { email: string; token: string | null } | null {
  if (typeof returned !== 'object' || returned === null || !('user' in returned)) {
    return null;
  }
  const user = returned.user;
  const email =
    typeof user === 'object' && user !== null && 'email' in user
      ? nonEmptyString(user.email)?.toLowerCase()
      : null;
  if (!email) {
    return null;
  }
  const session = 'session' in returned ? returned.session : null;
  const token =
    typeof session === 'object' && session !== null && 'token' in session
      ? nonEmptyString(session.token)
      : null;
  return { email, token };
}

function emailLocalPart(email: string): string {
  const at = email.indexOf('@');
  return (at === -1 ? email : email.slice(0, at)).trim() || email;
}

/** How long a connection's unsaved session claims to last. Nothing renews it. */
const CONNECTION_SESSION_MS = 5 * 60 * 1000;

type AuthMiddlewareContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

/** Finds or creates the identity's user. A user still named after their email takes the token's name. */
async function upsertUser(ctx: AuthMiddlewareContext, identity: CloudflareAccessIdentity) {
  const adapter = ctx.context.internalAdapter;
  const fallbackName = emailLocalPart(identity.email);
  const found = await adapter.findUserByEmail(identity.email);
  let user = found?.user ?? null;
  if (!user) {
    try {
      user = await adapter.createUser(
        { email: identity.email, name: identity.name ?? fallbackName, emailVerified: true },
        { method: 'cloudflare-access' },
      );
    } catch {
      // Another request created the same user first.
      user = (await adapter.findUserByEmail(identity.email))?.user ?? null;
    }
  } else if (identity.name && identity.name !== user.name && user.name === fallbackName) {
    user = await adapter.updateUser(user.id, { name: identity.name });
  }
  return user;
}

/**
 * A session for one WebSocket connection. It is never saved and its token is
 * never sent, so nothing can look it up or refresh it later.
 */
function connectionSession(ctx: AuthMiddlewareContext, user: User): Session {
  const now = new Date();
  return {
    ...getSessionDefaultFields(ctx.context.options),
    id: crypto.randomUUID(),
    token: crypto.randomUUID(),
    userId: user.id,
    expiresAt: new Date(now.getTime() + CONNECTION_SESSION_MS),
    createdAt: now,
    updatedAt: now,
  };
}

function createPlugin(
  source: AccessIdentitySource,
  devUser: CloudflareAccessOptions['devUser'],
  bound: VoidAuthRequest | null,
): BetterAuthPlugin {
  // Only Void's dev server sets `dev`; outside a Void request there is none.
  const devEmail = bound?.dev ? nonEmptyString(devUser?.email)?.toLowerCase() : null;
  const devIdentity: CloudflareAccessIdentity | null = devEmail
    ? { email: devEmail, name: nonEmptyString(devUser?.name) }
    : null;
  // Void looks the session up in its middleware and again in the `/api/auth` handler, with
  // the same request's cookies. A plugin bound to one request starts at most one session, so
  // the second lookup reuses it instead of leaving an orphaned row behind.
  let started: { email: string; user: User; session: Session } | null = null;
  return {
    id: 'cloudflare-access',
    onRequest: async (request, ctx) => {
      const basePath = ctx.options.basePath ?? '/api/auth';
      if (!isAllowedAuthPath(new URL(request.url).pathname, basePath)) {
        return { response: new Response('Not Found', { status: 404 }) };
      }
      return undefined;
    },
    hooks: {
      after: [
        {
          matcher: (ctx) => ctx.path === '/get-session',
          handler: createAuthMiddleware(async (ctx) => {
            const headers = ctx.headers ?? ctx.request?.headers;
            if (!headers) {
              return;
            }
            const current = readReturnedSession(ctx.context.returned);
            // Signing in follows Void's rule for using the session cookie, so a cross-origin
            // POST or WebSocket can't sign the visitor in. A WebSocket upgrade saves no
            // session: a browser page's socket already sends its page's cookie, and a client
            // that keeps no cookies would leave a session row per connection. Without the
            // request there is nothing to check, so nobody signs in.
            const request = bound?.request ?? ctx.request;
            const start: SessionStart =
              !request || !(await isTrustedRequestOrigin(request, ctx.context.options, ctx.context))
                ? null
                : request.headers.get('upgrade')?.toLowerCase() === 'websocket'
                  ? 'connection'
                  : 'session';
            const action = decideSession({
              access: await source(headers),
              devIdentity,
              sessionEmail: current?.email ?? null,
              start,
            });
            if (action.kind === 'keep') {
              return;
            }
            let state = null;
            if (action.kind !== 'hide') {
              // Whether it's dropped or replaced, the current session ends here.
              if (current?.token) {
                try {
                  await ctx.context.internalAdapter.deleteSession(current.token);
                } catch (error) {
                  ctx.context.logger.error('Failed to delete a session', error);
                }
              }
              if (action.kind === 'start') {
                if (started?.email !== action.identity.email) {
                  const user = await upsertUser(ctx, action.identity);
                  const session = user
                    ? await ctx.context.internalAdapter.createSession(user.id)
                    : null;
                  started =
                    user && session && bound
                      ? { email: action.identity.email, user, session }
                      : null;
                  if (user && session) {
                    await setSessionCookie(ctx, { user, session });
                    state = { user, session };
                  }
                } else {
                  await setSessionCookie(ctx, started);
                  state = { user: started.user, session: started.session };
                }
              }
              if (action.kind === 'connect') {
                const user = await upsertUser(ctx, action.identity);
                state = user && { user, session: connectionSession(ctx, user) };
              }
              // A connection's session sets no cookie, so clear the cookie of one that ended here.
              if (action.kind === 'connect' ? current : !state) {
                deleteSessionCookie(ctx);
              }
            }
            // Fields marked `returned: false` stay out of the response and `getUser()`, as in
            // Better Auth's own session lookup.
            const output = state && {
              user: parseUserOutput(ctx.context.options, state.user),
              session: parseSessionOutput(ctx.context.options, state.session),
            };
            ctx.context.session = output;
            return ctx.json(output);
          }),
        },
      ],
    },
  };
}

/**
 * Signs visitors in from the Cloudflare Access token in front of the app. Each
 * session lookup verifies the request's `cf-access-jwt-assertion`, creates the
 * user from its claims on first sight, and starts a session. A WebSocket
 * upgrade without a session gets the token's user for that connection only and
 * saves no session. A session lasts only while its requests carry a verified
 * token for the same person.
 *
 * The app serves only Better Auth's `get-session` and `sign-out` endpoints.
 */
export function cloudflareAccess(options: CloudflareAccessOptions): BetterAuthPlugin {
  const source = resolveIdentitySource(options);
  return withVoidAuthRequest(createPlugin(source, options.devUser, null), (request) =>
    createPlugin(source, options.devUser, request),
  );
}
