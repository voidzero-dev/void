import type { AppCallPerson } from '@void/edge/app-call';
/**
 * Sessions from a Cloudflare Access identity, shared by `cloudflareAccess()` and the sign-in Void
 * adds for protected Void platform projects. It imports nothing from jose, so the built-in sign-in
 * doesn't load a token verifier that it never uses.
 */
import type { BetterAuthPlugin, Session, User } from 'better-auth';
import { createAuthMiddleware } from 'better-auth/api';
import { deleteSessionCookie, setSessionCookie } from 'better-auth/cookies';
import {
  getSessionDefaultFields,
  parseSessionOutput,
  parseUserOutput,
  revokeUnprovenAccountAccess,
} from 'better-auth/db';
import { readAppCallScope } from '../app-call/state.ts';
import { nonEmptyString } from './dispatch-access.ts';
import type { AccessIdentity } from './dispatch-access.ts';
import type { VoidAuthRequest } from './request-plugins.ts';
import { isTrustedRequestOrigin } from './trusted-origin.ts';

/** `cloudflareAccess()`'s plugin ID. */
export const CLOUDFLARE_ACCESS_PLUGIN_ID = 'cloudflare-access';

export type CloudflareAccessIdentity = { email: string; name: string | null };

/**
 * Whether a call from another app (`callApp()`) gets a local user for its person: none (`null`),
 * only an existing one whose email is verified, or that and a new one when nobody has the email.
 */
export type AppCallUsers = 'existing' | 'create' | null;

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
  | { kind: 'refresh'; user: User }
  | { kind: 'hide' }
  | { kind: 'drop' }
  | { kind: 'start'; identity: CloudflareAccessIdentity }
  | { kind: 'connect'; identity: CloudflareAccessIdentity };

/**
 * Which session a request without a matching one may begin, if any. One for a `connection` is never
 * saved, and also serves a request whose cookies the browser doesn't get.
 */
type SessionStart = 'session' | 'connection' | null;

/** The person a request is from: the verified identity, or on the dev server the dev user. */
function requestIdentity(
  access: AccessCheck,
  devIdentity: CloudflareAccessIdentity | null,
): CloudflareAccessIdentity | null {
  return access.status === 'verified'
    ? access.identity
    : access.status === 'missing'
      ? devIdentity
      : null;
}

/**
 * A session is kept only while its requests carry a verified identity for the
 * same person (or, on the dev server, while a request without one belongs
 * to the dev user), and while that person's account kept it (see `accessAccount`).
 * A verified identity for someone else starts their session in its place, when the
 * request may start one; on a WebSocket upgrade, or where the browser doesn't get
 * the cookies, that person is signed in for the connection or request only. When
 * the token couldn't be checked, the request is signed out but the session is kept,
 * so an outage of the certs endpoint doesn't end everyone's session. Anything else
 * ends it.
 */
function decideSession(input: {
  access: AccessCheck;
  identity: CloudflareAccessIdentity | null;
  account: AccessAccount | null;
  session: ReturnedSession | null;
  start: SessionStart;
}): SessionAction {
  const { identity, account, session } = input;
  if (identity && !account) {
    // The account couldn't be set up, so nobody signs in.
    return session ? { kind: 'drop' } : { kind: 'keep' };
  }
  if (identity && account && !account.sessionsEnded && session?.user.id === account.user.id) {
    return account.user === session.user
      ? { kind: 'keep' }
      : { kind: 'refresh', user: account.user };
  }
  if (identity && input.start === 'session') {
    return { kind: 'start', identity };
  }
  if (identity && input.start === 'connection') {
    return { kind: 'connect', identity };
  }
  if (!session) {
    return { kind: 'keep' };
  }
  return input.access.status === 'unavailable' ? { kind: 'hide' } : { kind: 'drop' };
}

type ReturnedSession = { user: User; session: Session };

/** `/get-session`'s result, when it found a session. */
function readReturnedSession(returned: unknown): ReturnedSession | null {
  if (typeof returned !== 'object' || returned === null) {
    return null;
  }
  const { user, session } = returned as Partial<ReturnedSession>;
  return user && session && nonEmptyString(user.email) && nonEmptyString(session.token)
    ? { user, session }
    : null;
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
 * Takes over an account whose email nobody verified, for the person Access verified. Anyone could
 * have signed up with that email while the project was public, so Better Auth's
 * `revokeUnprovenAccountAccess`, which email proofs such as magic links use for the same case,
 * deletes its linked accounts and sessions, then marks the email verified. With `guard`, a marker
 * written first lets platform Workers refuse, and clean up after, any other request that touches
 * the account for a minute (see `repeatTakeoverWipe`), which covers sign-ins already under way.
 */
async function adoptUnverifiedUser(
  ctx: AuthMiddlewareContext,
  user: User,
  guard: boolean,
): Promise<User | null> {
  if (guard) {
    await writeVerification(ctx.context, {
      identifier: takeoverMarker(user.id),
      value: user.id,
      expiresAt: new Date(Date.now() + TAKEOVER_GUARD_MS),
    });
  }
  return await revokeUnprovenAccountAccess(ctx, user.id);
}

/**
 * Cleans up again while a takeover's marker holds, for a request that touched the account and
 * wasn't Access's: every linked account, and every session but those Access started. Whatever
 * the request saved, before or after the takeover, goes with them.
 */
export async function repeatTakeoverWipe(
  context: AccessAuthContext,
  userId: string,
): Promise<void> {
  await context.internalAdapter.deleteAccounts(userId);
  const others: Array<string> = [];
  for (const session of await context.internalAdapter.listSessions(userId)) {
    if (!(await findUnexpired(context, accessSessionRecord(session.id)))) {
      others.push(session.token);
    }
  }
  if (others.length > 0) {
    await context.internalAdapter.deleteSessions(others);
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
 * The identity's user, after bringing it up to date: `sessionsEnded` when that ended the user's
 * sessions, so the current one can't continue.
 */
type AccessAccount = { user: User; sessionsEnded: boolean };

/**
 * Finds or creates the identity's user, on every lookup with an identity, whether or not the
 * request already has a session for that email. `sessionUser` is that session's user, when it
 * has one, and saves a query: an account with nothing to change costs none.
 *
 * - An existing user whose email isn't verified is taken over (see `adoptUnverifiedUser`), which
 *   ends its sessions, when Access verified the identity. `takeOver` is `null` for the dev user,
 *   whose email nobody proved, so that account stays as it is. `guard` adds the platform's guard.
 * - A user still named after their email takes the token's name. Void names a user that way only
 *   when Access gave no name; any other name is one the person chose, and stays.
 *
 * Returns `null` when the account couldn't be set up.
 */
async function accessAccount(
  ctx: AuthMiddlewareContext,
  identity: CloudflareAccessIdentity,
  sessionUser: User | null,
  takeOver: { guard: boolean } | null,
): Promise<AccessAccount | null> {
  const adapter = ctx.context.internalAdapter;
  const fallbackName = emailLocalPart(identity.email);
  let user = sessionUser ?? (await adapter.findUserByEmail(identity.email))?.user ?? null;
  if (!user) {
    try {
      const created = await adapter.createUser(
        { email: identity.email, name: identity.name ?? fallbackName, emailVerified: true },
        { method: 'cloudflare-access' },
      );
      return { user: created, sessionsEnded: false };
    } catch {
      // Another request created the same user first, perhaps a password sign-up.
      user = (await adapter.findUserByEmail(identity.email))?.user ?? null;
      if (!user) {
        return null;
      }
    }
  }
  let sessionsEnded = false;
  // Access verified the email, so app calls may match this account from now on, and nothing a
  // stranger could have added before then may still get into it.
  if (takeOver && !user.emailVerified) {
    try {
      const adopted = await adoptUnverifiedUser(ctx, user, takeOver.guard);
      // While another request holds Better Auth's cleanup lock, it returns the user as it finds
      // it after a wait, which can still be unverified, or verified for an email changed meanwhile.
      if (!adopted?.emailVerified || adopted.email.toLowerCase() !== identity.email) {
        return null;
      }
      user = adopted;
      sessionsEnded = true;
    } catch (error) {
      // Signing in now would hand the person an account someone else may still get into.
      ctx.context.logger.error('Failed to take over an unverified account', error);
      return null;
    }
  }
  if (identity.name && identity.name !== user.name && user.name === fallbackName) {
    user = await adapter.updateUser(user.id, { name: identity.name });
  }
  return { user, sessionsEnded };
}

/**
 * The local user an app call gets for its person, under `appCallUsers`. It never changes an
 * account: one whose email nobody verified is never matched, and `'create'` makes no second
 * account beside it. That account moves to Access only on the person's own visit.
 */
async function appCallUser(
  ctx: AuthMiddlewareContext,
  person: AppCallPerson,
  appCallUsers: 'existing' | 'create',
): Promise<User | null> {
  const access = dispatchCheck(person);
  if (access.status !== 'verified') {
    return null;
  }
  const { email, name } = access.identity;
  const adapter = ctx.context.internalAdapter;
  const existing = (await adapter.findUserByEmail(email))?.user ?? null;
  if (existing || appCallUsers !== 'create') {
    return existing?.emailVerified ? existing : null;
  }
  try {
    return await adapter.createUser(
      { email, name: name ?? emailLocalPart(email), emailVerified: true },
      { method: 'cloudflare-access' },
    );
  } catch {
    // Another request created the same user first, perhaps a password sign-up.
    const raced = (await adapter.findUserByEmail(email))?.user ?? null;
    return raced?.emailVerified ? raced : null;
  }
}

/**
 * A session for one WebSocket connection or call. It is never saved and its token is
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
 * the request's identity. `devIdentity` stands in when a request presents none. An unverified
 * account with the visitor's email loses what a stranger could have added before Access verified
 * it. `guardTakeover` is for Void's own sign-in on a platform, whose Workers also refuse other
 * requests that touch the account for a minute after.
 */
export function accessSessionPlugin(options: {
  id: string;
  source: AccessIdentitySource;
  devIdentity: CloudflareAccessIdentity | null;
  bound: VoidAuthRequest | null;
  guardTakeover: boolean;
  appCallUsers: AppCallUsers;
}): BetterAuthPlugin {
  const { source, devIdentity, bound, guardTakeover, appCallUsers } = options;
  // Void looks the session up in its middleware and again in the `/api/auth` handler, with
  // the same request's cookies. One request starts at most one session, so the second lookup
  // reuses it instead of leaving an orphaned row behind. The plugin serves many requests.
  const startedFor = new WeakMap<Request, { email: string; user: User; session: Session }>();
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
            // A call from another app: the person it carries, if this app takes them, for this
            // request only. No saved session, no cookie, and the request's own session (which a
            // platform call can't carry) doesn't count.
            const appCall = readAppCallScope()?.incoming;
            if (appCall) {
              const user =
                appCall.person && appCallUsers
                  ? await appCallUser(ctx, appCall.person, appCallUsers)
                  : null;
              const output = user && {
                user: parseUserOutput(ctx.context.options, user),
                session: parseSessionOutput(ctx.context.options, connectionSession(ctx, user)),
              };
              ctx.context.session = output;
              return ctx.json(output);
            }
            const current = readReturnedSession(ctx.context.returned);
            // Signing in follows Void's rule for using the session cookie, so a cross-origin
            // POST or WebSocket can't sign the visitor in. A WebSocket upgrade saves no
            // session: a browser page's socket already sends its page's cookie, and a client
            // that keeps no cookies would leave a session row per connection. Without the
            // request there is nothing to check, so nobody signs in.
            const request = bound?.request ?? ctx.request;
            const discardsCookies = bound?.discardsCookies === true;
            const start: SessionStart =
              !request || !(await isTrustedRequestOrigin(request, ctx.context.options, ctx.context))
                ? null
                : discardsCookies || request.headers.get('upgrade')?.toLowerCase() === 'websocket'
                  ? 'connection'
                  : 'session';
            const started = bound ? startedFor.get(bound.request) : undefined;
            const access = await source(headers);
            const identity = requestIdentity(access, devIdentity);
            // The session this request already started, when Void looks it up again.
            const account: AccessAccount | null = !identity
              ? null
              : started?.email === identity.email
                ? { user: started.user, sessionsEnded: false }
                : await accessAccount(
                    ctx,
                    identity,
                    current?.user.email.toLowerCase() === identity.email ? current.user : null,
                    access.status === 'verified' ? { guard: guardTakeover } : null,
                  );
            const action = decideSession({ access, identity, account, session: current, start });
            if (action.kind === 'keep') {
              return;
            }
            let state = null;
            if (action.kind === 'refresh' && current) {
              // Re-set the cookie too, so session data cached in it shows the change.
              state = { user: action.user, session: current.session };
              await setSessionCookie(ctx, state);
            } else if (action.kind !== 'hide') {
              // Whether it's dropped or replaced, the current session ends here.
              if (current && !discardsCookies) {
                try {
                  await ctx.context.internalAdapter.deleteSession(current.session.token);
                } catch (error) {
                  ctx.context.logger.error('Failed to delete a session', error);
                }
              }
              if (action.kind === 'start') {
                if (started?.email !== action.identity.email) {
                  const user = account?.user ?? null;
                  const session = user
                    ? await ctx.context.internalAdapter.createSession(user.id)
                    : null;
                  if (session && guardTakeover) {
                    await recordAccessSession(ctx.context, session);
                  }
                  if (bound && user && session) {
                    startedFor.set(bound.request, { email: action.identity.email, user, session });
                  } else if (bound) {
                    startedFor.delete(bound.request);
                  }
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
                const user = account?.user ?? null;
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
