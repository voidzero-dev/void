import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { isolateCache } from '@void/deploy-core/async';
import type { IsolateCache } from '@void/deploy-core/async';
import { hasSignInHeader } from '@void/edge';
import { betterAuth } from 'better-auth';
import type { BetterAuthOptions, BetterAuthPlugin } from 'better-auth';
import { createAuthMiddleware } from 'better-auth/api';
import type { Context } from 'hono';
import type { VoidAuthMigrationSchema } from '../../auth/drizzle.ts';
import {
  VOID_EMAIL_AUTH_PROVIDER,
  getVoidAuthProviderEnvNames,
  getVoidAuthProviderSettingEnvNames,
  isVoidSocialAuthProvider,
} from '../../auth/providers.ts';
import type { VoidAuthProvider, VoidSocialAuthProvider } from '../../auth/providers.ts';
import { Buffer } from '../../cli/node-buffer.ts';
import type { MySqlAuthDateType } from '../../config.ts';
import { envContext } from '../env/raw.ts';
import { ranHandlerMiddleware } from '../handler/composition.ts';
import type { CloudContext } from '../handler/index.ts';
import { getRequestScope } from '../request-scope.ts';
import {
  hasRuleCachePolicy,
  isPageResponse,
  isUnchangedRouteResponse,
} from '../routing/cache-policy-source.ts';
import { isUnchangedStaticAsset } from '../routing/static-asset-marker.ts';
import { userConfigContext } from './config-context.ts';
import type { AuthState, VoidAuthConfig } from './index.ts';
import { platformAccessKey, withPlatformAccess } from './platform-access.ts';
import { bindVoidAuthRequest } from './request-plugins.ts';
import type { VoidAuthRequest } from './request-plugins.ts';
import {
  SHARED_CACHE_HEADERS,
  authDependentRequests,
  requestSessionCookies,
  withSessionCookie,
} from './response.ts';
import { readAuthState, withAuthState } from './state.ts';
import { isTrustedRequestOrigin } from './trusted-origin.ts';

export type VoidAuthDialect = 'sqlite' | 'postgresql' | 'mysql';

export type VoidAuthRuntimeOptions = {
  dialect: VoidAuthDialect;
  authDateType?: MySqlAuthDateType;
  providers: Array<VoidAuthProvider> | null;
  userConfig?: VoidAuthConfig;
  dev?: boolean;
};

export type VoidAuthEnv = Record<string, unknown> & {
  DB?: D1Database;
  DATABASE_URL?: string;
  HYPERDRIVE?: { connectionString?: string };
  BETTER_AUTH_SECRET?: string;
};

type AuthDatabase = NonNullable<BetterAuthOptions['database']>;
type ApplyMigrations = (
  env: VoidAuthEnv,
  migrationSchema: VoidAuthMigrationSchema,
) => Promise<void>;
type EmailPasswordOptions = NonNullable<BetterAuthOptions['emailAndPassword']>;
type PasswordOptions = NonNullable<EmailPasswordOptions['password']>;
type VoidAuthPasswordOptions = PasswordOptions & {
  hash: NonNullable<PasswordOptions['hash']>;
  verify: NonNullable<PasswordOptions['verify']>;
};

export type VoidAuthRuntimeApi = {
  resolveVoidAuthOptions(
    this: void,
    request: Request,
    env: VoidAuthEnv,
    runtime: VoidAuthRuntimeOptions,
    database: AuthDatabase,
  ): Promise<BetterAuthOptions>;
  createVoidAuth(
    this: void,
    request: Request,
    env: VoidAuthEnv,
    runtime: VoidAuthRuntimeOptions,
    database: AuthDatabase,
  ): Promise<ReturnType<typeof betterAuth>>;
  resolveVoidAuthState(
    this: void,
    request: Request,
    env: VoidAuthEnv,
    runtime: VoidAuthRuntimeOptions,
    database: AuthDatabase,
  ): Promise<AuthState | null>;
  runVoidAuthMiddleware(
    this: void,
    c: Context,
    next: () => Promise<void>,
    runtime: VoidAuthRuntimeOptions,
    database: AuthDatabase,
  ): Promise<void>;
  handleVoidAuthRequest(
    this: void,
    c: Context,
    runtime: VoidAuthRuntimeOptions,
    database: AuthDatabase,
  ): Promise<Response>;
  runVoidAuthMigrations(
    this: void,
    env: VoidAuthEnv,
    runtime: VoidAuthRuntimeOptions,
    migrationSchema: VoidAuthMigrationSchema,
  ): Promise<void>;
};

function resolveSecret(env: VoidAuthEnv, dev: boolean): string {
  const explicit =
    typeof env.BETTER_AUTH_SECRET === 'string' && env.BETTER_AUTH_SECRET.length > 0
      ? env.BETTER_AUTH_SECRET
      : undefined;
  if (explicit) {
    return explicit;
  }

  if (dev) {
    return 'void-dev-better-auth-secret-1234567890';
  }

  throw new Error('auth: Missing Better Auth secret. Set BETTER_AUTH_SECRET.');
}

function readEnvString(env: VoidAuthEnv, key: string): string | undefined {
  const value = env[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Local development uses `DATABASE_URL`; production uses the Hyperdrive binding. */
export function resolveConnectionString(
  env: VoidAuthEnv,
  database: 'PostgreSQL' | 'MySQL',
): string {
  const hyperdrive = env.HYPERDRIVE?.connectionString;
  const connectionString =
    readEnvString(env, 'DATABASE_URL') ??
    (typeof hyperdrive === 'string' && hyperdrive.length > 0 ? hyperdrive : undefined);
  if (!connectionString) {
    throw new Error(
      `auth: Better Auth requires DATABASE_URL for local ${database} dev or HYPERDRIVE in production.`,
    );
  }
  return connectionString;
}

const PASSWORD_SALT_LENGTH = 16;
const SCRYPT_KEY_LENGTH = 64;
const SCRYPT_OPTIONS = {
  N: 16_384,
  maxmem: 128 * 16_384 * 16 * 2,
  p: 1,
  r: 16,
} as const;

function derivePasswordKey(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, SCRYPT_KEY_LENGTH, SCRYPT_OPTIONS, (error, key) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(key);
    });
  });
}

export const voidAuthPassword: VoidAuthPasswordOptions = {
  async hash(password) {
    const salt = randomBytes(PASSWORD_SALT_LENGTH).toString('hex');
    const key = await derivePasswordKey(password, salt);
    return `${salt}:${key.toString('hex')}`;
  },
  async verify({ hash, password }) {
    const [salt, key, ...extra] = hash.split(':');
    if (!salt || !key || extra.length > 0) {
      return false;
    }

    const storedKey = Buffer.from(key, 'hex');
    if (key.length !== SCRYPT_KEY_LENGTH * 2 || storedKey.length !== SCRYPT_KEY_LENGTH) {
      return false;
    }

    const targetKey = await derivePasswordKey(password, salt);
    return timingSafeEqual(targetKey, storedKey);
  },
};

function resolveEmailAndPassword(
  configuredProviders: Array<VoidAuthProvider> | null,
): BetterAuthOptions['emailAndPassword'] | undefined {
  if (!configuredProviders || configuredProviders.includes(VOID_EMAIL_AUTH_PROVIDER)) {
    return {
      enabled: true,
      password: voidAuthPassword,
    };
  }
  return undefined;
}

type SocialProviderOptions = Record<string, string> & { clientId: string; clientSecret: string };

function resolveSocialProviderCredentials(
  env: VoidAuthEnv,
  provider: VoidSocialAuthProvider,
): SocialProviderOptions {
  const envNames = getVoidAuthProviderEnvNames(provider);
  const clientId = readEnvString(env, envNames.clientId);
  const clientSecret = readEnvString(env, envNames.clientSecret);

  if (!clientId || !clientSecret) {
    throw new Error(
      `auth: Missing credentials for provider '${provider}'. Set ${envNames.clientId} and ${envNames.clientSecret}, or remove '${provider}' from auth.providers.`,
    );
  }

  // auth.ts can supply settings that the env leaves out, so
  // assertSocialProviderSettings checks the final options.
  const settings: Record<string, string> = {};
  for (const [option, envName] of Object.entries(getVoidAuthProviderSettingEnvNames(provider))) {
    const value = readEnvString(env, envName);
    if (value) {
      settings[option] = value;
    }
  }

  return { ...settings, clientId, clientSecret };
}

/** Fail early when a configured provider still lacks a required setting after auth.ts runs. */
function assertSocialProviderSettings(
  options: BetterAuthOptions,
  configuredProviders: Array<VoidAuthProvider> | null,
): void {
  const socialProviders = options.socialProviders as Record<string, unknown> | undefined;
  for (const provider of configuredProviders ?? []) {
    if (!isVoidSocialAuthProvider(provider)) {
      continue;
    }
    // A function form resolves later, inside Better Auth; a disabled provider needs nothing.
    const config = socialProviders?.[provider];
    if (typeof config !== 'object' || config === null) {
      continue;
    }
    const values = config as Record<string, unknown>;
    if (values.enabled === false) {
      continue;
    }
    const missing = Object.entries(getVoidAuthProviderSettingEnvNames(provider)).filter(
      ([option]) => !values[option],
    );
    if (missing.length > 0) {
      const options = joinNames(missing.map(([option]) => option));
      throw new Error(
        `auth: Missing ${options} for the ${provider} provider. Set ${joinNames(missing.map(([, envName]) => envName))}, or set ${options} in auth.ts.`,
      );
    }
  }
}

/** `a`, `a and b`, `a, b and c`. */
function joinNames(names: Array<string>): string {
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
}

function resolveSocialProviders(
  env: VoidAuthEnv,
  configuredProviders: Array<VoidAuthProvider> | null,
): BetterAuthOptions['socialProviders'] | undefined {
  if (!configuredProviders) {
    return undefined;
  }

  const providers: Record<string, SocialProviderOptions> = {};

  for (const provider of configuredProviders) {
    if (!isVoidSocialAuthProvider(provider)) {
      continue;
    }
    providers[provider] = resolveSocialProviderCredentials(env, provider);
  }

  return Object.keys(providers).length > 0 ? providers : undefined;
}

// Bodies an inner auth pass already gave a browser-only policy, so the outer
// pass keeps it when `c.rewrite()` returns the same response.
const sharedPolicyBodies = new WeakMap<ReadableStream, { policy: string; status: number }>();

function appendAuthHeaders(
  c: Context,
  source: Headers | undefined,
  includeCachePolicy: boolean,
  staticAsset: boolean,
): void {
  if (!source) {
    return;
  }

  // A static file's policy belongs to the build output. A credentialed request
  // only makes it private, so a shared cache never keeps a copy served through
  // a Worker that user middleware may gate, while the browser still reuses it.
  if (staticAsset) {
    source.forEach((value, key) => {
      if (!['cache-control', 'pragma'].includes(key.toLowerCase())) {
        c.header(key, value, { append: key.toLowerCase() === 'set-cookie' });
      }
    });
    if (includeCachePolicy) {
      c.header(
        'Cache-Control',
        source.has('set-cookie')
          ? 'private, no-store'
          : privateCachePolicy(c.res.headers.get('cache-control')),
      );
      dropSharedCachePolicy(c);
    }
    return;
  }

  // `no-store`, or `private` with `no-cache`, keeps the response out of shared
  // caches and makes the browser ask before reusing it, which allows ETag + 304
  // (the ETag must differ per user). `private` alone lets the browser show the
  // response to the next account that signs in.
  const routePolicy = c.res.headers.get('cache-control');
  const routeDirectives = bareCacheDirectives(routePolicy);
  const keepRoutePolicy =
    routeDirectives.has('no-store') ||
    (routeDirectives.has('private') && routeDirectives.has('no-cache'));
  // A route handler that sends `public` with a max-age says the response is the
  // same for every user, so the browser may keep reusing it. That no longer
  // holds once middleware replaces the body (Hono keeps the old headers), for a
  // header rule, which covers every matching response, or with a cookie. A
  // Pages response never counts, whatever path reached it: it also carries
  // shared data and layouts. Neither does a route that ran
  // `defineHandler(middleware, handler)` middleware, which can change or
  // replace the handler's response, or answer without it.
  const body = c.res.body;
  const decided = body ? sharedPolicyBodies.get(body) : undefined;
  const sharedRoutePolicy =
    includeCachePolicy &&
    !keepRoutePolicy &&
    !isPageResponse(c) &&
    !ranHandlerMiddleware(c as CloudContext) &&
    !hasRuleCachePolicy(c) &&
    !source.has('set-cookie') &&
    !c.res.headers.has('set-cookie') &&
    ((decided?.policy === routePolicy && decided.status === c.res.status) ||
      (isUnchangedRouteResponse(c) &&
        routeDirectives.has('public') &&
        !routeDirectives.has('private') &&
        splitCacheDirectives(routePolicy ?? '').some((directive) =>
          /^max-age\s*=\s*(?:\d+|"\d+")$/i.test(directive),
        )));
  if (sharedRoutePolicy && body) {
    const policy = privateCachePolicy(routePolicy);
    c.header('Cache-Control', policy);
    sharedPolicyBodies.set(body, { policy, status: c.res.status });
  }
  source.forEach((value, key) => {
    // getSession's response policy belongs to the session endpoint. An anonymous
    // lookup must not make the application's public page or asset uncacheable.
    if (
      (!includeCachePolicy || keepRoutePolicy || sharedRoutePolicy) &&
      ['cache-control', 'pragma'].includes(key.toLowerCase())
    ) {
      return;
    }
    c.header(key, value, {
      append: key.toLowerCase() === 'set-cookie',
    });
  });
  const sessionDirectives = bareCacheDirectives(source.get('cache-control'));
  if (
    source.has('set-cookie') &&
    !keepRoutePolicy &&
    !['private', 'no-store', 'no-cache'].some((directive) => sessionDirectives.has(directive))
  ) {
    c.header('Cache-Control', 'private, no-store');
  }
  if (includeCachePolicy || source.has('set-cookie')) {
    dropSharedCachePolicy(c);
  }
}

// A CDN may follow these ahead of Cache-Control, so a private response drops
// them, including values a header rule set.
function dropSharedCachePolicy(c: Context): void {
  for (const name of SHARED_CACHE_HEADERS) {
    if (c.res.headers.has(name)) {
      c.header(name, undefined);
    }
  }
}

// Lowercased Cache-Control directive names that carry no value. Commas inside a
// quoted value do not split directives, so `no-cache="a,private"` has no `private`.
function bareCacheDirectives(policy: string | null): Set<string> {
  const directives = (policy ?? '').match(/(?:[^",]|"(?:[^"\\]|\\.)*"?)+/g) ?? [];
  return new Set(
    directives
      .map((directive) => directive.trim().toLowerCase())
      .filter((directive) => !directive.includes('=')),
  );
}

/**
 * True when the response sets a Better Auth cookie, such as the session from a
 * sign-in reached through a rewrite or fallback. A cookie the app sets itself
 * keeps the route's own cache policy.
 */
function setsAuthCookie(
  headers: Headers,
  advanced:
    | { cookiePrefix?: string; cookies?: Record<string, { name?: string } | undefined> }
    | undefined,
): boolean {
  const prefix = `${advanced?.cookiePrefix || 'better-auth'}.`;
  const custom = new Set<string>();
  for (const cookie of Object.values(advanced?.cookies ?? {})) {
    if (cookie?.name) {
      custom.add(cookie.name);
    }
  }
  return headers.getSetCookie().some((value) => {
    let name = cookieName(value);
    for (const secure of ['__Secure-', '__Host-']) {
      if (name.startsWith(secure)) {
        name = name.slice(secure.length);
      }
    }
    return name.startsWith(prefix) || custom.has(name);
  });
}

/**
 * The same policy for one browser only: `public`, `proxy-revalidate`,
 * `s-maxage` and a field-scoped `private` give way to a leading `private`.
 * A policy that is already private or no-store stays as it is.
 */
export function privateCachePolicy(policy: string | null): string {
  if (policy === null) {
    return 'private, no-store';
  }
  const directives = splitCacheDirectives(policy);
  if (directives.length === 0) {
    return 'private, no-store';
  }
  const lowered = directives.map((directive) => directive.toLowerCase());
  if (lowered.includes('private') || lowered.includes('no-store')) {
    return policy;
  }
  const kept = directives.filter((_directive, index) => {
    const directive = lowered[index];
    const equals = directive.indexOf('=');
    const name = (equals === -1 ? directive : directive.slice(0, equals)).trim();
    return !['public', 'proxy-revalidate', 's-maxage', 'private'].includes(name);
  });
  return ['private', ...kept].join(', ');
}

// Cache-Control directives split on commas outside quoted values, trimmed.
function splitCacheDirectives(policy: string): Array<string> {
  const directives: Array<string> = [];
  let start = 0;
  let quoted = false;
  for (let index = 0; index < policy.length; index++) {
    const char = policy[index];
    if (quoted && char === '\\') {
      index++;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === ',' && !quoted) {
      directives.push(policy.slice(start, index));
      start = index + 1;
    }
  }
  directives.push(policy.slice(start));
  return directives.flatMap((directive) => {
    const value = directive.trim();
    return value ? [value] : [];
  });
}

function resolveUserConfig(
  userConfig: VoidAuthConfig | undefined,
  defaults: BetterAuthOptions,
  origin: string,
  env: VoidAuthEnv,
  dialect: VoidAuthDialect,
): BetterAuthOptions {
  const mergeEmailAndPasswordDefaults = (options: BetterAuthOptions): BetterAuthOptions => {
    if (!defaults.emailAndPassword?.password || !options.emailAndPassword) {
      return options;
    }

    return {
      ...options,
      emailAndPassword: {
        ...options.emailAndPassword,
        password: options.emailAndPassword.password ?? defaults.emailAndPassword.password,
      },
    };
  };

  if (!userConfig) {
    return defaults;
  }

  if (typeof userConfig === 'function') {
    return mergeEmailAndPasswordDefaults(
      userConfig(userConfigContext(defaults, env, dialect, origin)),
    );
  }

  return mergeEmailAndPasswordDefaults({ ...defaults, ...userConfig });
}

/**
 * The request one auth middleware pass, `/api/auth` call or WebSocket session lookup serves.
 * Auth instances are shared, so their plugins read it from here. `cookies` collects what
 * `auth.api.*` calls set during the pass's route, once the middleware starts collecting.
 * Its own storage rather than a request local, so a rewrite's inner pass ends with its route.
 */
type VoidAuthPass = {
  request: Request;
  cookies: Array<string> | null;
  /** See `VoidAuthRequest`. */
  discardsCookies: boolean;
};

const authPasses = new AsyncLocalStorage<VoidAuthPass>();

function currentAuthPass(): VoidAuthPass {
  const pass = authPasses.getStore();
  if (!pass) {
    throw new Error('auth: Better Auth read the request outside an auth pass.');
  }
  return pass;
}

/** The pass for a request whose response answers it, so its cookies go where the request came from. */
function answeringPass(request: Request): VoidAuthPass {
  return { request, cookies: null, discardsCookies: getRequestScope()?.calledByApp === true };
}

/**
 * Collects the cookies `auth.api.*` calls set for the current pass. Router calls
 * (`auth.handler`) return their cookies on their own response. Better Auth runs
 * plugin `after` hooks in array order, so the plugin goes last to see cookies set
 * by earlier hooks.
 */
const cookieForwarder: BetterAuthPlugin = {
  id: 'void-cookies',
  hooks: {
    after: [
      {
        matcher: (ctx) =>
          !!authPasses.getStore()?.cookies && !('_flag' in ctx && ctx._flag === 'router'),
        handler: createAuthMiddleware(async (ctx) => {
          const headers = ctx.context.responseHeaders;
          if (headers instanceof Headers) {
            authPasses.getStore()?.cookies?.push(...headers.getSetCookie());
          }
        }),
      },
    ],
  },
};

// Instances are keyed by the identity of the objects they are built from.
const objectIds = new WeakMap<object, number>();
let nextObjectId = 0;

function objectId(value: object): number {
  let id = objectIds.get(value);
  if (id === undefined) {
    id = nextObjectId++;
    objectIds.set(value, id);
  }
  return id;
}

/**
 * The headers every session lookup for `request` uses: the browser's own, with the session
 * cookie this request already resolved or started (see requestSessionCookies) in place of the
 * one it sent. Returns headers rather than a new Request, so the request body stays unread.
 */
function lookupHeaders(request: Request): Headers {
  const pair = requestSessionCookies.get(request);
  if (!pair) {
    return request.headers;
  }
  const headers = new Headers(request.headers);
  headers.set('cookie', withSessionCookie(headers.get('cookie'), pair));
  return headers;
}

function cookieName(cookie: string): string {
  const pair = cookie.split(';', 1)[0] ?? '';
  const equals = pair.indexOf('=');
  return (equals === -1 ? pair : pair.slice(0, equals)).trim();
}

// A browser stores one cookie per name, domain and path. Domains ignore case
// and a leading dot; paths are case-sensitive. Missing or invalid paths default
// to the request directory.
function cookieKey(cookie: string, defaultPath: string): string {
  let domain = '';
  let path = defaultPath;
  for (const attribute of cookie.split(';').slice(1)) {
    const equals = attribute.indexOf('=');
    const name = (equals === -1 ? attribute : attribute.slice(0, equals)).trim().toLowerCase();
    const value = equals === -1 ? '' : attribute.slice(equals + 1).trim();
    if (name === 'domain') {
      domain = value.replace(/^\./, '').toLowerCase();
    } else if (name === 'path') {
      path = value.startsWith('/') ? value : defaultPath;
    }
  }
  return `${cookieName(cookie)};${domain};${path}`;
}

/**
 * The session lookup's headers with only the cookies the browser should still
 * receive: the last one for each key. The lookup runs first, then the
 * `auth.api.*` calls in order. A cookie the route sent itself, such as an
 * `asResponse` result, keeps its place among those calls when it came from
 * one; otherwise, as with an `/api/auth` response, it is the latest.
 */
function mergeAuthCookies(
  lookup: Headers | undefined,
  forwarded: Array<string>,
  sent: Array<string>,
  requestUrl: string,
): Headers | undefined {
  if (forwarded.length === 0 && !lookup?.has('set-cookie')) {
    return lookup;
  }
  const requestPath = new URL(requestUrl).pathname;
  const lastSlash = requestPath.lastIndexOf('/');
  const defaultPath = lastSlash <= 0 ? '/' : requestPath.slice(0, lastSlash);
  // `at` is the position among the `auth.api.*` calls, and -1 for the lookup.
  const latest = new Map<string, { cookie: string; at: number }>();
  for (const cookie of lookup?.getSetCookie() ?? []) {
    latest.set(cookieKey(cookie, defaultPath), { cookie, at: -1 });
  }
  forwarded.forEach((cookie, at) => latest.set(cookieKey(cookie, defaultPath), { cookie, at }));
  const sentByKey = new Map(sent.map((cookie) => [cookieKey(cookie, defaultPath), cookie]));
  const headers = new Headers(lookup);
  headers.delete('set-cookie');
  for (const [key, { cookie, at }] of latest) {
    const routeCookie = sentByKey.get(key);
    const sentAt = routeCookie === undefined ? -1 : forwarded.lastIndexOf(routeCookie);
    if (routeCookie === undefined || (sentAt !== -1 && at > sentAt)) {
      headers.append('set-cookie', cookie);
    }
  }
  return headers;
}

/**
 * Headers used to look up the signed-in session for app routes and WebSockets.
 *
 * The session cookie is SameSite=Lax, so a page on another origin of the same
 * site (for example a sibling subdomain) can still send it with a WebSocket
 * handshake or a POST that needs no CORS preflight. For those requests the
 * cookie only counts when the Origin is the request origin or one Better Auth
 * trusts, following Better Auth's own origin check for its endpoints. The
 * request is not rejected; it is resolved without a user.
 */
function sessionHeaders(request: Request, trusted: boolean): Headers {
  const headers = lookupHeaders(request);
  if (trusted || !headers.has('cookie')) {
    return headers;
  }

  const withoutCookie = new Headers(headers);
  withoutCookie.delete('cookie');
  console.warn(
    `auth: Ignored the session cookie on a ${request.method} request from ${headers.get('origin')}. Add this origin to auth trustedOrigins if it should use the signed-in session.`,
  );
  return withoutCookie;
}

const LOOPBACK_IP = /^(127\.|::1$|::ffff:127\.)/;

/**
 * The client IP set by Cloudflare's edge, or null outside a deployed Worker.
 * `request.cf` keeps a client-supplied header from being trusted on Node, Bun
 * or Deno, and local previews report a loopback address. Void platform apps
 * run in an untrusted Workers for Platforms namespace, which hides
 * `request.cf`, so they are recognized by the `__PROJECT_ID` binding the
 * platform injects.
 */
function cloudflareClientIp(request: Request): string | null {
  const cf = (request as { cf?: unknown }).cf;
  const onVoidPlatform = typeof envContext.getStore()?.__PROJECT_ID === 'string';
  if ((typeof cf !== 'object' || cf === null) && !onVoidPlatform) {
    return null;
  }
  const ip = request.headers.get('cf-connecting-ip');
  if (!ip || LOOPBACK_IP.test(ip)) {
    return null;
  }
  return ip;
}

/**
 * Better Auth enables rate limiting only when NODE_ENV is "production", which
 * Workers never set. Turn it on for deployed Cloudflare requests and key it by
 * Cloudflare's client IP header. Explicit user settings still win.
 */
function applyCloudflareRateLimitDefaults(options: BetterAuthOptions): BetterAuthOptions {
  return {
    ...options,
    rateLimit: {
      ...options.rateLimit,
      enabled: options.rateLimit?.enabled ?? true,
    },
    advanced: {
      ...options.advanced,
      ipAddress: options.advanced?.ipAddress ?? { ipAddressHeaders: ['cf-connecting-ip'] },
    },
  };
}

/** An app with auth of its own: an `auth.ts`, or `auth.providers` in `void.config.ts`. */
function hasOwnAuth(runtime: VoidAuthRuntimeOptions): boolean {
  return runtime.userConfig !== undefined || (runtime.providers?.length ?? 0) > 0;
}

export function createVoidAuthRuntime(
  dialect: VoidAuthDialect,
  applyMigrations: ApplyMigrations,
): VoidAuthRuntimeApi {
  function assertDialect(received: VoidAuthDialect): void {
    if (received !== dialect) {
      throw new Error(`auth: Runtime mismatch. Expected ${dialect}, received '${received}'.`);
    }
  }

  async function resolveVoidAuthOptions(
    request: Request,
    env: VoidAuthEnv,
    runtime: VoidAuthRuntimeOptions,
    database: AuthDatabase,
  ): Promise<BetterAuthOptions> {
    assertDialect(runtime.dialect);

    const origin = new URL(request.url).origin;
    const emailAndPassword = resolveEmailAndPassword(runtime.providers);
    const socialProviders = resolveSocialProviders(env, runtime.providers);

    const defaults: BetterAuthOptions = {
      baseURL: origin,
      basePath: '/api/auth',
      secret: resolveSecret(env, runtime.dev === true),
      // oxlint-disable-next-line typescript/no-unsafe-assignment -- The package typecheck resolves Better Auth's database options.
      database,
      ...(emailAndPassword ? { emailAndPassword } : {}),
      ...(socialProviders ? { socialProviders } : {}),
      trustedOrigins: [origin],
    };

    const bound: VoidAuthRequest = {
      // The instance serves later requests too (see createVoidAuth), so this is always the
      // current pass's request, never the one the instance was built for.
      get request() {
        return currentAuthPass().request;
      },
      get discardsCookies() {
        return currentAuthPass().discardsCookies;
      },
      dev: runtime.dev === true,
    };
    const options = resolveUserConfig(runtime.userConfig, defaults, origin, env, dialect);
    // An app with auth of its own keeps it whatever the project's protection; it opts in to
    // Access with `cloudflareAccess()`.
    const resolved = bindVoidAuthRequest(
      hasOwnAuth(runtime)
        ? options
        : withPlatformAccess(options, bound, { request, dev: runtime.dev === true }),
      bound,
    );
    assertSocialProviderSettings(resolved, runtime.providers);
    return runtime.dev !== true && cloudflareClientIp(request)
      ? applyCloudflareRateLimitDefaults(resolved)
      : resolved;
  }

  // Under the env first: a host that passes a new env with each request, as the Node server
  // does, then keeps no instances.
  const instancesByEnv = new WeakMap<object, IsolateCache<string, ReturnType<typeof betterAuth>>>();

  /**
   * The Better Auth instance for `request`, built once per isolate for each origin, app config,
   * database and env. Everything else it uses from a request comes from the current pass: its
   * plugins read `VoidAuthRequest.request`, and `database` reaches the request's connection
   * itself.
   *
   * An `auth.ts` function gets a new instance for each request instead. It may open a connection
   * of its own, and in Workers only the request that opened a connection can use it.
   */
  async function createVoidAuth(
    request: Request,
    env: VoidAuthEnv,
    runtime: VoidAuthRuntimeOptions,
    database: AuthDatabase,
  ): Promise<ReturnType<typeof betterAuth>> {
    const build = async () => {
      const options = await resolveVoidAuthOptions(request, env, runtime, database);
      const auth = betterAuth<BetterAuthOptions>({
        ...options,
        plugins: [...(options.plugins ?? []), cookieForwarder],
      });
      // Keep only a settled context: another request must not wait on this one's.
      await auth.$context;
      return auth;
    };
    if (typeof runtime.userConfig === 'function') {
      return build();
    }
    let instances = instancesByEnv.get(env);
    if (!instances) {
      instances = isolateCache({ max: 16 });
      instancesByEnv.set(env, instances);
    }
    const key = [
      objectId(runtime),
      // oxlint-disable-next-line typescript/no-unsafe-argument -- The package typecheck resolves Better Auth's database options.
      objectId(database),
      new URL(request.url).origin,
      hasOwnAuth(runtime) ? '' : platformAccessKey({ request, dev: runtime.dev === true }),
      runtime.dev !== true && cloudflareClientIp(request) !== null,
    ].join('\n');
    return instances.get(key, build);
  }

  async function resolveVoidAuthState(
    request: Request,
    env: VoidAuthEnv,
    runtime: VoidAuthRuntimeOptions,
    database: AuthDatabase,
  ): Promise<AuthState | null> {
    // A room's lookup. It returns no cookies, and the Worker has answered with its own.
    return authPasses.run({ request, cookies: null, discardsCookies: true }, async () => {
      const auth = await createVoidAuth(request, env, runtime, database);
      const trusted = await isTrustedRequestOrigin(request, auth.options, auth.$context);
      const result = await auth.api.getSession({
        headers: sessionHeaders(request, trusted),
        asResponse: false,
        returnHeaders: true,
      });
      return result.response ?? null;
    });
  }

  async function runVoidAuthMiddleware(
    c: Context,
    next: () => Promise<void>,
    runtime: VoidAuthRuntimeOptions,
    database: AuthDatabase,
  ): Promise<void> {
    // Skip auth for internal routes (cron, queue, migration, binding proxy).
    // Still set user/session to null so downstream middleware that checks
    // these context variables gets the expected sentinel (not undefined).
    if (c.req.path.startsWith('/__')) {
      c.set('user', null);
      c.set('session', null);
      return withAuthState({ user: null, state: null, ignoresVisitor: true }, next);
    }

    const pass = answeringPass(c.req.raw);
    return authPasses.run(pass, () => runAuthPass(c, next, runtime, database, pass));
  }

  async function runAuthPass(
    c: Context,
    next: () => Promise<void>,
    runtime: VoidAuthRuntimeOptions,
    database: AuthDatabase,
    pass: VoidAuthPass,
  ): Promise<void> {
    const requestUrl = c.originalUrl?.()?.href ?? c.req.raw.url;
    // The app's auth configuration can make calls too. Until the decision they are for nobody, unless
    // this is a rewrite, whose request already has one.
    const undecided = { user: null, state: null, ignoresVisitor: true, ...readAuthState() };
    const auth = await withAuthState(undecided, () =>
      createVoidAuth(c.req.raw, c.env as VoidAuthEnv, runtime, database),
    );
    c.set('__voidAuth', auth);

    const trusted = await isTrustedRequestOrigin(c.req.raw, auth.options, auth.$context);
    const result = await withAuthState({ ...undecided, ignoresVisitor: !trusted }, () =>
      auth.api.getSession({
        headers: sessionHeaders(c.req.raw, trusted),
        asResponse: false,
        returnHeaders: true,
      }),
    );

    const state = result.response ?? null;
    c.set('user', state?.user ?? null);
    c.set('session', state?.session ?? null);

    const lookupCookies = result.headers?.getSetCookie() ?? [];
    if (lookupCookies.length > 0) {
      const { name } = (await auth.$context).authCookies.sessionToken;
      const pair = lookupCookies
        .map((cookie) => cookie.split(';', 1)[0] ?? '')
        .find((cookie) => cookieName(cookie) === name);
      // An empty value clears the cookie; the room then finds no session either way.
      if (pair && pair !== `${name}=`) {
        requestSessionCookies.set(c.req.raw, pair);
      }
    }

    const authEndpoint = c.req.path === '/api/auth' || c.req.path.startsWith('/api/auth/');
    if (authEndpoint) {
      authDependentRequests.add(c.req.raw);
    }

    // The session lookup's own cookies are already in `result.headers`.
    const forwardedCookies: Array<string> = [];
    pass.cookies = forwardedCookies;
    await withAuthState({ user: state?.user ?? null, state, ignoresVisitor: !trusted }, next);

    // `auth.api.*` calls skip Better Auth's origin check, so a cross-site form
    // post must not sign the browser in or out through an app route.
    let forwarded = forwardedCookies;
    if (forwarded.length > 0 && !trusted) {
      console.warn(
        `auth: Did not send cookies set by auth.api calls on a ${c.req.method} request from ${c.req.header('origin')}. Add this origin to auth trustedOrigins if it should change the session.`,
      );
      forwarded = [];
    }
    const headers = mergeAuthCookies(
      result.headers,
      forwarded,
      c.res.headers.getSetCookie(),
      requestUrl,
    );

    const credentialed = hasSignInHeader(c.req.raw.headers);
    appendAuthHeaders(
      c,
      headers,
      state !== null ||
        credentialed ||
        headers?.has('set-cookie') === true ||
        setsAuthCookie(c.res.headers, auth.options.advanced) ||
        authEndpoint,
      isUnchangedStaticAsset(c),
    );
  }

  async function handleVoidAuthRequest(
    c: Context,
    runtime: VoidAuthRuntimeOptions,
    database: AuthDatabase,
  ): Promise<Response> {
    // Inside the middleware's pass, unless the middleware didn't run.
    const auth = c.get('__voidAuth') as ReturnType<typeof betterAuth> | undefined;
    if (auth) {
      return auth.handler(c.req.raw);
    }
    return authPasses.run(answeringPass(c.req.raw), async () => {
      const created = await createVoidAuth(c.req.raw, c.env as VoidAuthEnv, runtime, database);
      return created.handler(c.req.raw);
    });
  }

  async function runVoidAuthMigrations(
    env: VoidAuthEnv,
    runtime: VoidAuthRuntimeOptions,
    migrationSchema: VoidAuthMigrationSchema,
  ): Promise<void> {
    assertDialect(runtime.dialect);
    assertDialect(migrationSchema.dialect);
    await applyMigrations(env, migrationSchema);
  }

  return {
    resolveVoidAuthOptions,
    createVoidAuth,
    resolveVoidAuthState,
    runVoidAuthMiddleware,
    handleVoidAuthRequest,
    runVoidAuthMigrations,
  };
}
