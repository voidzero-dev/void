import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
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
import { isUnchangedStaticAsset } from '../routing/static-asset-marker.ts';
import { authContext } from './index.ts';
import type { AuthState, VoidAuthConfig, VoidAuthConfigObject } from './index.ts';
import { SHARED_CACHE_HEADERS, authDependentRequests } from './response.ts';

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
  const routeDirectives = bareCacheDirectives(c.res.headers.get('cache-control'));
  const keepRoutePolicy =
    routeDirectives.has('no-store') ||
    (routeDirectives.has('private') && routeDirectives.has('no-cache'));
  source.forEach((value, key) => {
    // getSession's response policy belongs to the session endpoint. An anonymous
    // lookup must not make the application's public page or asset uncacheable.
    if (
      (!includeCachePolicy || keepRoutePolicy) &&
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
 * The same policy for one browser only: `public`, `proxy-revalidate`,
 * `s-maxage` and a field-scoped `private` give way to a leading `private`.
 * A policy that is already private or no-store stays as it is.
 */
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

function safeRequestOrigin(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

function isIsolateScopedConfig(
  userConfig: VoidAuthConfig | undefined,
): userConfig is VoidAuthConfigObject & { instanceScope: 'isolate' } {
  return (
    typeof userConfig === 'object' && userConfig !== null && userConfig.instanceScope === 'isolate'
  );
}

async function resolveIsolateTrustedOrigins(
  request: Request | undefined,
  userTrusted: BetterAuthOptions['trustedOrigins'],
): Promise<Array<string>> {
  const origins: Array<string> = [];
  const reqOrigin = request ? safeRequestOrigin(request.url) : undefined;
  if (reqOrigin) {
    origins.push(reqOrigin);
  }
  if (typeof userTrusted === 'function') {
    for (const origin of await userTrusted(request)) {
      if (origin) {
        origins.push(origin);
      }
    }
  } else if (Array.isArray(userTrusted)) {
    origins.push(...userTrusted);
  }
  return origins;
}

function resolveUserConfig(
  userConfig: VoidAuthConfig | undefined,
  defaults: BetterAuthOptions,
  request: Request,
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
    return mergeEmailAndPasswordDefaults(userConfig({ defaults, request, env, dialect }));
  }

  const { instanceScope, ...rest } = userConfig;
  const merged = mergeEmailAndPasswordDefaults({ ...defaults, ...rest });
  if (instanceScope === 'isolate') {
    return {
      ...merged,
      trustedOrigins: (req?: Request) =>
        resolveIsolateTrustedOrigins(req, userConfig.trustedOrigins),
    };
  }
  return merged;
}

type CookieForwarderState = { collecting: boolean; cookies: Array<string> };
const isolateCookieStorage = new AsyncLocalStorage<CookieForwarderState>();
const isolateCookiePlugin: BetterAuthPlugin = {
  id: 'void-cookies',
  hooks: {
    after: [
      {
        matcher: (ctx) =>
          (isolateCookieStorage.getStore()?.collecting ?? false) &&
          !('_flag' in ctx && ctx._flag === 'router'),
        handler: createAuthMiddleware(async (ctx) => {
          const store = isolateCookieStorage.getStore();
          const headers = ctx.context.responseHeaders;
          if (store && headers instanceof Headers) {
            store.cookies.push(...headers.getSetCookie());
          }
        }),
      },
    ],
  },
};

type CookieForwarder = {
  plugin: BetterAuthPlugin;
  start(): void;
  cookies(): Array<string>;
};

function createRequestCookieController(isolate: boolean) {
  if (isolate) {
    const store: CookieForwarderState = { collecting: false, cookies: [] };
    return {
      plugins: [] as Array<BetterAuthPlugin>,
      start() {
        store.collecting = true;
      },
      cookies: () => store.cookies,
      run: <T>(fn: () => Promise<T>) => isolateCookieStorage.run(store, fn),
    };
  }
  const forwarder = createCookieForwarder();
  return {
    plugins: [forwarder.plugin],
    start: () => forwarder.start(),
    cookies: () => forwarder.cookies(),
    run: <T>(fn: () => Promise<T>) => fn(),
  };
}

/**
 * Collects cookies that `auth.api.*` calls set while a request runs. Router
 * calls (`auth.handler`) return their cookies on their own response. Better
 * Auth runs plugin `after` hooks in array order, so the plugin goes last to
 * see cookies set by earlier hooks.
 */
function createCookieForwarder(): CookieForwarder {
  let collecting = false;
  const cookies: Array<string> = [];
  const plugin: BetterAuthPlugin = {
    id: 'void-cookies',
    hooks: {
      after: [
        {
          matcher: (ctx) => collecting && !('_flag' in ctx && ctx._flag === 'router'),
          handler: createAuthMiddleware(async (ctx) => {
            const headers = ctx.context.responseHeaders;
            if (headers instanceof Headers) {
              cookies.push(...headers.getSetCookie());
            }
          }),
        },
      ],
    },
  };
  return {
    plugin,
    start() {
      collecting = true;
    },
    cookies: () => cookies,
  };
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

const SESSION_SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// An http page never counts for an https request. An https page counts for an
// http request on the same host: Vite HTTPS dev and preview hand WebSocket
// upgrades to the Worker with an http:// URL.
function isRequestOrigin(origin: string, requestUrl: string): boolean {
  try {
    const from = new URL(origin);
    const to = new URL(requestUrl);
    return from.host === to.host && (from.protocol === to.protocol || from.protocol === 'https:');
  } catch {
    return false;
  }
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
async function sessionHeaders(
  request: Request,
  auth: ReturnType<typeof betterAuth>,
): Promise<Headers> {
  const headers = request.headers;
  if (!headers.has('cookie') || (await isTrustedRequestOrigin(request, auth))) {
    return headers;
  }

  const withoutCookie = new Headers(headers);
  withoutCookie.delete('cookie');
  console.warn(
    `auth: Ignored the session cookie on a ${request.method} request from ${headers.get('origin')}. Add this origin to auth trustedOrigins if it should use the signed-in session.`,
  );
  return withoutCookie;
}

/**
 * True when the request may use and change the signed-in session: a safe
 * method, or a request from its own origin or one Better Auth trusts.
 */
async function isTrustedRequestOrigin(
  request: Request,
  auth: ReturnType<typeof betterAuth>,
): Promise<boolean> {
  const headers = request.headers;
  if (
    SESSION_SAFE_METHODS.has(request.method) &&
    headers.get('upgrade')?.toLowerCase() !== 'websocket'
  ) {
    return true;
  }
  const origin = headers.get('origin');
  if (!origin || isRequestOrigin(origin, request.url)) {
    return true;
  }
  if (origin === 'null' && headers.get('sec-fetch-site') === 'same-origin') {
    return true;
  }

  // Better Auth skips its origin check when CSRF checks are off, and treats
  // `disableOriginCheck: true` the same way while `disableCSRFCheck` is unset.
  const advanced = auth.options.advanced;
  if (
    advanced?.disableCSRFCheck === true ||
    (advanced?.disableOriginCheck === true && advanced.disableCSRFCheck === undefined)
  ) {
    return true;
  }

  const context = await auth.$context;
  if (context.isTrustedOrigin(origin, { allowRelativePaths: false })) {
    return true;
  }
  // The function form is evaluated per request by Better Auth, while the
  // context list was built once without a request. `isTrustedOrigin` matches
  // against `this.trustedOrigins`, so reuse it to keep wildcard patterns.
  const trustedOrigins = auth.options.trustedOrigins;
  if (typeof trustedOrigins === 'function') {
    const requestOrigins = (await trustedOrigins(request)).filter((value): value is string =>
      Boolean(value),
    );
    if (
      context.isTrustedOrigin.call({ trustedOrigins: requestOrigins }, origin, {
        allowRelativePaths: false,
      })
    ) {
      return true;
    }
  }

  return false;
}

const LOOPBACK_IP = /^(127\.|::1$|::ffff:127\.)/;

/**
 * The client IP set by Cloudflare's edge, or null outside a deployed Worker.
 * `request.cf` keeps a client-supplied header from being trusted on Node, Bun
 * or Deno, and local previews report a loopback address.
 */
function cloudflareClientIp(request: Request): string | null {
  const cf = (request as { cf?: unknown }).cf;
  if (typeof cf !== 'object' || cf === null) {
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

export function createVoidAuthRuntime(
  dialect: VoidAuthDialect,
  applyMigrations: ApplyMigrations,
): VoidAuthRuntimeApi {
  const isolateInstances = new WeakMap<VoidAuthConfigObject, ReturnType<typeof betterAuth>>();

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
    const isolate = isIsolateScopedConfig(runtime.userConfig);

    const defaults: BetterAuthOptions = {
      baseURL: origin,
      basePath: '/api/auth',
      secret: resolveSecret(env, runtime.dev === true),
      // oxlint-disable-next-line typescript/no-unsafe-assignment -- The package typecheck resolves Better Auth's database options.
      database,
      ...(emailAndPassword ? { emailAndPassword } : {}),
      ...(socialProviders ? { socialProviders } : {}),
      trustedOrigins: isolate
        ? (req?: Request) => {
            const reqOrigin = req ? safeRequestOrigin(req.url) : undefined;
            return reqOrigin ? [reqOrigin] : [];
          }
        : [origin],
    };

    const resolved = resolveUserConfig(runtime.userConfig, defaults, request, env, dialect);
    assertSocialProviderSettings(resolved, runtime.providers);
    return runtime.dev !== true && cloudflareClientIp(request)
      ? applyCloudflareRateLimitDefaults(resolved)
      : resolved;
  }

  async function createVoidAuth(
    request: Request,
    env: VoidAuthEnv,
    runtime: VoidAuthRuntimeOptions,
    database: AuthDatabase,
    plugins: Array<BetterAuthPlugin> = [],
  ): Promise<ReturnType<typeof betterAuth>> {
    const configObj = isIsolateScopedConfig(runtime.userConfig) ? runtime.userConfig : undefined;
    if (configObj && plugins.length === 0) {
      const cached = isolateInstances.get(configObj);
      if (cached) {
        return cached;
      }
    }

    // Build options and initialize Better Auth inside the active request instead of caching an
    // in-flight promise, so concurrent/subsequent requests never await setup from an ended request.
    const effectivePlugins = configObj && plugins.length === 0 ? [isolateCookiePlugin] : plugins;
    const options = await resolveVoidAuthOptions(request, env, runtime, database);
    const auth =
      effectivePlugins.length === 0
        ? betterAuth(options)
        : betterAuth<BetterAuthOptions>({
            ...options,
            plugins: [...(options.plugins ?? []), ...effectivePlugins],
          });

    if (configObj && plugins.length === 0 && !isolateInstances.has(configObj)) {
      isolateInstances.set(configObj, auth);
    }
    return auth;
  }

  async function resolveVoidAuthState(
    request: Request,
    env: VoidAuthEnv,
    runtime: VoidAuthRuntimeOptions,
    database: AuthDatabase,
  ): Promise<AuthState | null> {
    const auth = await createVoidAuth(request, env, runtime, database);
    const result = await auth.api.getSession({
      headers: await sessionHeaders(request, auth),
      asResponse: false,
      returnHeaders: true,
    });

    return result.response ?? null;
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
      return next();
    }

    const requestUrl = c.originalUrl?.()?.href ?? c.req.raw.url;
    const forwarder = createRequestCookieController(isIsolateScopedConfig(runtime.userConfig));
    const auth = await createVoidAuth(
      c.req.raw,
      c.env as VoidAuthEnv,
      runtime,
      database,
      forwarder.plugins,
    );
    c.set('__voidAuth', auth);

    const result = await auth.api.getSession({
      headers: await sessionHeaders(c.req.raw, auth),
      asResponse: false,
      returnHeaders: true,
    });

    const state = result.response ?? null;
    c.set('user', state?.user ?? null);
    c.set('session', state?.session ?? null);

    const authEndpoint = c.req.path === '/api/auth' || c.req.path.startsWith('/api/auth/');
    if (authEndpoint) {
      authDependentRequests.add(c.req.raw);
    }

    // The session lookup's own cookies are already in `result.headers`.
    forwarder.start();
    await forwarder.run(() =>
      authContext.run({ user: state?.user ?? null, state }, async () => {
        await next();
      }),
    );

    // `auth.api.*` calls skip Better Auth's origin check, so a cross-site form
    // post must not sign the browser in or out through an app route.
    let forwarded = forwarder.cookies();
    if (forwarded.length > 0 && !(await isTrustedRequestOrigin(c.req.raw, auth))) {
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

    const credentialed = ['cookie', 'authorization', 'cf-access-jwt-assertion'].some((header) =>
      c.req.raw.headers.has(header),
    );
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
    const existingAuth = c.get('__voidAuth') as ReturnType<typeof betterAuth> | undefined;
    if (existingAuth) {
      return existingAuth.handler(c.req.raw);
    }

    const auth = await createVoidAuth(c.req.raw, c.env as VoidAuthEnv, runtime, database);
    return auth.handler(c.req.raw);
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
