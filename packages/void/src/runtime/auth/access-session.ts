/**
 * Sessions from a Cloudflare Access identity, shared by `cloudflareAccess()` and the sign-in Void
 * adds for protected Void platform projects. It imports nothing from jose, so the built-in sign-in
 * doesn't load a token verifier that it never uses.
 */
import type { BetterAuthPlugin, Session, User } from 'better-auth';
import { createAuthMiddleware } from 'better-auth/api';
import { deleteSessionCookie, setSessionCookie } from 'better-auth/cookies';
import { getSessionDefaultFields, parseSessionOutput, parseUserOutput } from 'better-auth/db';
import { nonEmptyString } from './dispatch-access.ts';
import type { AccessIdentity } from './dispatch-access.ts';
import type { VoidAuthRequest } from './request-plugins.ts';
import { isTrustedRequestOrigin } from './trusted-origin.ts';

/** `cloudflareAccess()`'s plugin ID. With it in `auth.ts`, Void doesn't add its own Access sign-in. */
export const CLOUDFLARE_ACCESS_PLUGIN_ID = 'cloudflare-access';

export type CloudflareAccessIdentity = { email: string; name: string | null };

/**
 * Who a request is from: `verified` with an identity, `missing` when it
 * presents none, `invalid` when what it presents proves nothing, or
 * `unavailable` when it couldn't be checked (the team's signing keys couldn't
 * be fetched).
 */
export type AccessCheck =
  | { status: 'verified'; identity: CloudflareAccessIdentity }
  | { status: 'missing' }
  | { status: 'invalid' }
  | { status: 'unavailable' };

export const MISSING: AccessCheck = { status: 'missing' };
export const INVALID: AccessCheck = { status: 'invalid' };
export const UNAVAILABLE: AccessCheck = { status: 'unavailable' };

/** Where a request's identity comes from: a verified token, or what platform dispatch verified. */
export type AccessIdentitySource = (headers: Headers) => Promise<AccessCheck>;

/** A plain ASCII address: `toLowerCase` folds some non-ASCII letters into ASCII ones. */
export const ASCII_EMAIL: RegExp = /^[!-?A-~]+@[!-?A-~]+$/;

/** The dispatch identity as a session identity, with the session's email rules. */
export function dispatchCheck(identity: AccessIdentity | null): AccessCheck {
  if (!identity) {
    return MISSING;
  }
  return ASCII_EMAIL.test(identity.email)
    ? { status: 'verified', identity: { email: identity.email.toLowerCase(), name: identity.name } }
    : INVALID;
}

/**
 * Better Auth endpoints an Access app serves. The others (update-user,
 * list-sessions, revoke-session and so on) trust the session cookie without
 * the Access check, so a stolen cookie could use them.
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
 * A session is kept only while its requests carry a verified identity for the
 * same person (or, on the dev server, while a request without one belongs
 * to the dev user). A verified identity for someone else starts their session in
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

type AuthMiddlewareContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

/**
 * How long after a takeover only Access may start a session or add a login for the account. It
 * only has to outlast a sign-in request that read the account before the takeover, such as one
 * still hashing a password.
 */
const TAKEOVER_GUARD_MS = 60_000;

/** The `verification` row that marks a recent takeover of the user. It expires on its own. */
function takeoverMarker(userId: string): string {
  return `void-access-takeover:${userId}`;
}

/**
 * The `verification` row that records a session Access started while a takeover holds. Only Access
 * writes it, server side, so another request can't make its session look like Access's.
 */
function accessSessionRecord(sessionId: string): string {
  return `void-access-session:${sessionId}`;
}

/** The auth context hooks and endpoints see. */
export type AccessAuthContext = AuthMiddlewareContext['context'];

/**
 * An unexpired `verification` row with this identifier, in one indexed read. The guard asks on every
 * session lookup, so it reads through the adapter: `internalAdapter.findVerificationValue` also
 * sweeps expired rows, a scan and a delete on each fresh Better Auth instance, which Void builds
 * for every request. Better Auth's own verification flows still sweep expired markers. Rows are
 * written through the adapter too, so the identifier is stored as written whatever
 * `verification.storeIdentifier` says.
 */
async function findUnexpired(
  context: AccessAuthContext,
  identifier: string,
): Promise<{ expiresAt: Date } | null> {
  return await context.adapter.findOne<{ expiresAt: Date }>({
    model: 'verification',
    where: [
      { field: 'identifier', value: identifier },
      { field: 'expiresAt', operator: 'gt', value: new Date() },
    ],
  });
}

async function writeVerification(
  context: AccessAuthContext,
  data: { identifier: string; value: string; expiresAt: Date },
): Promise<void> {
  const now = new Date();
  await context.adapter.create({
    model: 'verification',
    data: { ...data, createdAt: now, updatedAt: now },
  });
}

/** The user's takeover marker while it holds, otherwise `null`. */
export async function activeTakeover(
  context: AccessAuthContext,
  userId: string,
): Promise<{ expiresAt: Date } | null> {
  return await findUnexpired(context, takeoverMarker(userId));
}

/**
 * Each plugin table that holds a way to sign in as its user, with the field that names the user:
 * passkeys, API keys, two-factor secrets and backup codes, and Sign-In with Ethereum wallets. The
 * field is named rather than found from `references`, which `apikey.referenceId` doesn't declare.
 */
const CREDENTIAL_OWNERS = {
  passkey: 'userId',
  apikey: 'referenceId',
  twoFactor: 'userId',
  walletAddress: 'userId',
};

/** User fields that plugins sign people in with, and their values once Access takes over. */
const CREDENTIAL_USER_FIELDS = {
  phoneNumber: null,
  phoneNumberVerified: false,
  twoFactorEnabled: false,
};

/**
 * Deletes every way into the account but its sessions: linked accounts (passwords, social and
 * OAuth sign-in) and the rows of each credential table the app's plugins add. Returns the user
 * fields to clear, so the caller can write them with its last update. `better-auth/db`'s
 * `revokeUnprovenAccountAccess` isn't enough: it covers linked accounts and sessions only, not
 * plugin credentials, and nothing holds off a sign-in already under way.
 */
async function deleteCredentials(
  context: AccessAuthContext,
  userId: string,
): Promise<Record<string, unknown>> {
  await context.internalAdapter.deleteAccounts(userId);
  for (const [model, field] of Object.entries(CREDENTIAL_OWNERS)) {
    if (context.tables[model]?.fields[field]) {
      await context.adapter.deleteMany({ model, where: [{ field, value: userId }] });
    }
  }
  const userFields = context.tables.user?.fields ?? {};
  return Object.fromEntries(
    Object.entries(CREDENTIAL_USER_FIELDS).filter(([field]) => field in userFields),
  );
}

/**
 * Takes over an account whose email nobody verified, for the person Access verified. Anyone could
 * have signed up with that email while the project was public, so every way into the account goes,
 * then its sessions. A marker written first lets platform Workers refuse, and wipe again after, any
 * other request that touches the account for a minute (see `repeatTakeoverWipe`), which covers
 * sign-ins already under way. The email is marked verified last, in the same write that clears
 * plugin user fields: if a step fails, the account stays unverified and the next Access sign-in
 * tries again.
 */
async function adoptUnverifiedUser(ctx: AuthMiddlewareContext, user: User): Promise<User> {
  const { internalAdapter } = ctx.context;
  await writeVerification(ctx.context, {
    identifier: takeoverMarker(user.id),
    value: user.id,
    expiresAt: new Date(Date.now() + TAKEOVER_GUARD_MS),
  });
  const cleared = await deleteCredentials(ctx.context, user.id);
  await internalAdapter.deleteUserSessions(user.id);
  return await internalAdapter.updateUser(user.id, { ...cleared, emailVerified: true });
}

/**
 * Runs the takeover's wipe again while its marker holds, for a request that touched the account
 * and wasn't Access's: every credential and linked account, and every session but those Access
 * started. Whatever the request saved, before or after the takeover, goes with them.
 */
export async function repeatTakeoverWipe(
  context: AccessAuthContext,
  userId: string,
): Promise<void> {
  const cleared = await deleteCredentials(context, userId);
  const others: Array<string> = [];
  for (const session of await context.internalAdapter.listSessions(userId)) {
    if (!(await findUnexpired(context, accessSessionRecord(session.id)))) {
      others.push(session.token);
    }
  }
  if (others.length > 0) {
    await context.internalAdapter.deleteSessions(others);
  }
  if (Object.keys(cleared).length > 0) {
    await context.internalAdapter.updateUser(userId, cleared);
  }
}

/**
 * Records a session Access started, so `repeatTakeoverWipe` keeps it while the user's takeover
 * holds. A wipe that lands between the session and its record ends it, and Access starts another
 * on the person's next request.
 */
async function recordAccessSession(context: AccessAuthContext, session: Session): Promise<void> {
  const takeover = await activeTakeover(context, session.userId);
  if (takeover) {
    await writeVerification(context, {
      identifier: accessSessionRecord(session.id),
      value: session.userId,
      expiresAt: takeover.expiresAt,
    });
  }
}

/**
 * Finds or creates the identity's user. An existing user whose email isn't verified is taken over
 * (see `adoptUnverifiedUser`). A user still named after their email takes the token's name.
 */
async function upsertUser(ctx: AuthMiddlewareContext, identity: CloudflareAccessIdentity) {
  const adapter = ctx.context.internalAdapter;
  const fallbackName = emailLocalPart(identity.email);
  let user = (await adapter.findUserByEmail(identity.email))?.user ?? null;
  if (!user) {
    try {
      return await adapter.createUser(
        { email: identity.email, name: identity.name ?? fallbackName, emailVerified: true },
        { method: 'cloudflare-access' },
      );
    } catch {
      // Another request created the same user first, perhaps a password sign-up.
      user = (await adapter.findUserByEmail(identity.email))?.user ?? null;
      if (!user) {
        return null;
      }
    }
  }
  if (!user.emailVerified) {
    try {
      user = await adoptUnverifiedUser(ctx, user);
    } catch (error) {
      // Signing in now would hand the person an account someone else may still get into.
      ctx.context.logger.error('Failed to take over an unverified account', error);
      return null;
    }
  }
  if (identity.name && identity.name !== user.name && user.name === fallbackName) {
    user = await adapter.updateUser(user.id, { name: identity.name });
  }
  return user;
}

/**
 * A session for one WebSocket connection. It is never saved and its token is
 * never sent, so nothing can look it up or refresh it later. It claims a saved
 * session's lifetime, so app code doesn't see a long-lived socket as expired.
 */
function connectionSession(ctx: AuthMiddlewareContext, user: User): Session {
  const now = new Date();
  return {
    ...getSessionDefaultFields(ctx.context.options),
    id: crypto.randomUUID(),
    token: crypto.randomUUID(),
    userId: user.id,
    expiresAt: new Date(now.getTime() + ctx.context.sessionConfig.expiresIn * 1000),
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * A plugin that signs visitors in from `source`. It serves only the session lookup and sign-out
 * under the auth base path, and each session lookup keeps, replaces or ends the session to match
 * the request's identity. `devIdentity` stands in when a request presents none.
 */
export function accessSessionPlugin(options: {
  id: string;
  source: AccessIdentitySource;
  devIdentity: CloudflareAccessIdentity | null;
  bound: VoidAuthRequest | null;
}): BetterAuthPlugin {
  const { source, devIdentity, bound } = options;
  // Void looks the session up in its middleware and again in the `/api/auth` handler, with
  // the same request's cookies. A plugin bound to one request starts at most one session, so
  // the second lookup reuses it instead of leaving an orphaned row behind.
  let started: { email: string; user: User; session: Session } | null = null;
  return {
    id: options.id,
    onRequest: async (request, ctx) => {
      // The same base path Better Auth's router strips before matching an endpoint.
      if (!isAllowedAuthPath(new URL(request.url).pathname, new URL(ctx.baseURL).pathname)) {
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
                  if (session) {
                    await recordAccessSession(ctx.context, session);
                  }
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
