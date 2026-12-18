import { statSync } from 'node:fs';
import { setGlobalProxyFromEnv } from 'node:http';
import { getCloudflareAuthUseKeyringFromEnv } from '@cloudflare/workers-auth';
import {
  createCfAuth,
  createCfProfileStore,
  readUserPreferences,
  setKeyringPreference,
} from '@cloudflare/workers-auth/cf';
import type { CloudflareCommandResult, CloudflareOperation } from '@void/deploy-cloudflare';
import {
  CloudflareApiError,
  cloudflareApiKeyAuth,
  cloudflareBearerAuth,
  createCloudflareApi,
} from '@void/deploy-cloudflare/api';
import type { CloudflareApi, CloudflareApiAuth } from '@void/deploy-cloudflare/api';
import { createCloudflareLoginOutput } from './cloudflare-login-output.ts';
import type { CloudflareAuthLogger } from './cloudflare-login-output.ts';
import { cloudflareCliUserAgent, withCloudflareCliHeaders } from './cloudflare-request-headers.ts';
import { resolvePinnedApiBaseUrl } from './provision.ts';

/**
 * Void's Cloudflare sign-in, run in-process through `cf`'s own auth library. It reads and writes
 * the same profiles, directory bindings and keyring-encrypted store as the `cf` CLI, so a sign-in
 * made with either one works in the other.
 */

/** Credentials Void uses for a project, in the order it looks for them. */
export type CloudflareCredentials =
  | Readonly<{
      kind: 'api-key';
      auth: CloudflareApiAuth;
      /** The cf profile resolved for the project, which these credentials take precedence over. */
      profile: string;
      environmentVariable: 'CLOUDFLARE_API_KEY' | 'CF_API_KEY';
    }>
  | Readonly<{
      kind: 'api-token';
      auth: CloudflareApiAuth;
      profile: string;
      environmentVariable: 'CLOUDFLARE_API_TOKEN' | 'CF_API_TOKEN';
      token: string;
    }>
  | CloudflareOAuthCredentials;

/** The OAuth session saved in the project's cf profile. */
export type CloudflareOAuthCredentials = Readonly<{
  kind: 'oauth';
  auth: CloudflareApiAuth;
  profile: string;
  /** A current bearer, refreshed and saved before it was returned. */
  token: string;
  /** The OAuth scopes the login was granted, when the store recorded them. */
  scopes?: ReadonlyArray<string>;
}>;

export type CloudflareAccountSummary = Readonly<{ id: string; name: string }>;

/** Who Void is signed in to Cloudflare as for a project. */
export type CloudflareWhoami =
  | Readonly<{ loggedIn: false }>
  | Readonly<{
      loggedIn: true;
      accounts: ReadonlyArray<CloudflareAccountSummary>;
      email?: string;
      /** OAuth scopes. Absent for API tokens and keys, whose permissions Cloudflare doesn't list. */
      tokenPermissions?: ReadonlyArray<string>;
      profile: string;
      authType: 'Global API Key' | 'OAuth Token' | 'API Token';
    }>;

export type CloudflareProjectApiInit = Readonly<{
  /** Defaults to `CLOUDFLARE_API_BASE_URL`, or the API for the compliance region. */
  apiBaseUrl?: string;
  /** Sends each request; defaults to the global `fetch`. Cloudflare's CLI headers are added either way. */
  fetch?: typeof fetch;
}>;

const silentLogger: CloudflareAuthLogger = {
  debug() {},
  info() {},
  log() {},
  warn() {},
  error() {},
};

// Cloudflare refuses the memberships list to tokens that can't read it. cf then uses the
// account list alone.
const MEMBERSHIPS_INACCESSIBLE_CODES: ReadonlySet<number> = new Set([9106, 10_000]);

async function refusePrompt(): Promise<never> {
  throw new Error('Cloudflare sign-in cannot prompt here.');
}

let proxyConfigured = false;

/**
 * Send Cloudflare requests through `HTTP(S)_PROXY`, as the `cf` CLI did. Node's fetch ignores
 * those variables until told to read them, and the setting is process-wide. Every Cloudflare
 * request (sign-in, token refresh, API calls) starts in this module, so it is applied here.
 */
export function applyCloudflareProxyEnvironment(): void {
  if (proxyConfigured) {
    return;
  }
  proxyConfigured = true;
  const env = process.env;
  if (env.HTTP_PROXY || env.HTTPS_PROXY || env.http_proxy || env.https_proxy) {
    setGlobalProxyFromEnv();
  }
}

function cfAuth(root: string, logger: CloudflareAuthLogger = silentLogger) {
  applyCloudflareProxyEnvironment();
  // Void keeps browser sign-ins in the encrypted store unless the user opts out.
  process.env.CLOUDFLARE_AUTH_USE_KEYRING ??= 'true';
  const auth = createCfAuth({
    logger,
    // workers-auth sends this on its API calls; its OAuth requests set none, as in cf.
    userAgent: cloudflareCliUserAgent(),
    prompt: refusePrompt,
    select: refusePrompt,
    isNoDefaultValueProvidedError: () => false,
  });
  auth.setProfile(resolveCfProfile(root));
  return auth;
}

/**
 * The cf profile that holds Void's session for this project: `CLOUDFLARE_AUTH_PROFILE` when set,
 * otherwise the profile cf binds to the project root, otherwise the default profile.
 */
export function resolveCfProfile(root: string): string {
  return createCfProfileStore({ logger: silentLogger }).resolve({ cwd: root });
}

function environmentValue<Name extends string>(
  names: ReadonlyArray<Name>,
): { name: Name; value: string } | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) {
      return { name, value };
    }
  }
  return undefined;
}

/**
 * The credentials Void uses for the project at `root`: a Global API Key with its email, then an
 * API token, then the OAuth session in the project's cf profile. Returns null when there are none.
 */
export async function readCloudflareCredentials(
  root: string,
): Promise<CloudflareCredentials | null> {
  const key = environmentValue(['CLOUDFLARE_API_KEY', 'CF_API_KEY'] as const);
  const email = environmentValue(['CLOUDFLARE_EMAIL', 'CF_EMAIL'] as const);
  if (key && email) {
    return {
      kind: 'api-key',
      auth: cloudflareApiKeyAuth({ email: email.value, key: key.value }),
      profile: resolveCfProfile(root),
      environmentVariable: key.name,
    };
  }
  const token = environmentValue(['CLOUDFLARE_API_TOKEN', 'CF_API_TOKEN'] as const);
  if (token) {
    return {
      kind: 'api-token',
      auth: cloudflareBearerAuth(token.value),
      profile: resolveCfProfile(root),
      environmentVariable: token.name,
      token: token.value,
    };
  }
  return await readCloudflareProfileCredentials(root);
}

/**
 * The OAuth session in the project's cf profile, ignoring credentials in the environment. An
 * expired bearer is refreshed and saved first. Returns null when the profile has no session or
 * the refresh failed.
 */
export async function readCloudflareProfileCredentials(
  root: string,
): Promise<CloudflareOAuthCredentials | null> {
  const auth = cfAuth(root);
  const session = await readOAuthSession(root, auth);
  if (!session) {
    return null;
  }
  return {
    kind: 'oauth',
    // Asked per request, so an operation that outlives the bearer sends the refreshed one.
    auth: async () => {
      const current = await readOAuthSession(root, auth);
      if (!current) {
        throw new Error(
          'The Cloudflare sign-in expired and could not be refreshed. Run `void cloudflare login`.',
        );
      }
      return { Authorization: `Bearer ${current.token}` };
    },
    profile: auth.getActiveProfile(),
    token: session.token,
    ...(session.scopes ? { scopes: session.scopes } : {}),
  };
}

/** An OAuth sign-in as read from a cf profile's credential store. */
type CloudflareOAuthSession = Readonly<{
  token: string;
  /** When the bearer expires, in epoch milliseconds. */
  expiresAt: number;
  scopes?: ReadonlyArray<string>;
  /** The store file's modification time and size when it was read. */
  storeVersion: string;
}>;

/**
 * OAuth sign-ins read in this process, by credential store file. Each read of the encrypted store
 * asks the OS keychain for its key, which on macOS spawns `security`, and a deploy runs dozens of
 * Cloudflare operations. So the store is read once, and read again only when its file changes (a
 * sign-in, sign-out or refresh by any process) or the bearer expires.
 */
const oauthSessions = new Map<string, CloudflareOAuthSession>();
/** Reads in flight, so concurrent operations share one read and one refresh. */
const oauthSessionReads = new Map<string, Promise<CloudflareOAuthSession | null>>();

function credentialStoreVersion(path: string): string {
  try {
    const stats = statSync(path);
    return `${stats.mtimeMs}:${stats.size}`;
  } catch {
    return 'missing';
  }
}

async function readOAuthSession(
  root: string,
  auth: ReturnType<typeof cfAuth>,
): Promise<CloudflareOAuthSession | null> {
  const path = auth.getCredentialStore().path();
  const session = oauthSessions.get(path);
  if (
    session &&
    Date.now() < session.expiresAt &&
    session.storeVersion === credentialStoreVersion(path)
  ) {
    return session;
  }
  let reading = oauthSessionReads.get(path);
  if (!reading) {
    reading = readOAuthSessionFromStore(root, auth, path)
      .then((read) => {
        if (read) {
          oauthSessions.set(path, read);
        } else {
          oauthSessions.delete(path);
        }
        return read;
      })
      .finally(() => oauthSessionReads.delete(path));
    oauthSessionReads.set(path, reading);
  }
  return await reading;
}

async function readOAuthSessionFromStore(
  root: string,
  auth: ReturnType<typeof cfAuth>,
  path: string,
): Promise<CloudflareOAuthSession | null> {
  let stored = auth.readAuthCredentials();
  if (!stored?.oauth_token) {
    return null;
  }
  if (!(Date.now() < Date.parse(stored.expiration_time ?? ''))) {
    // Refreshes and saves the expired bearer, as cf does.
    if (!(await auth.getOAuthTokenFromLocalState())) {
      return null;
    }
    stored = auth.readAuthCredentials();
    if (!stored?.oauth_token) {
      return null;
    }
  }
  persistCfKeyringPreference(root);
  return {
    token: stored.oauth_token,
    expiresAt: Date.parse(stored.expiration_time ?? ''),
    ...(stored.scopes ? { scopes: stored.scopes } : {}),
    // After the read and any refresh, which may have rewritten the file.
    storeVersion: credentialStoreVersion(path),
  };
}

/** A Cloudflare API client for these credentials. */
export function cloudflareApiForCredentials(
  credentials: Pick<CloudflareCredentials, 'auth'>,
  init: CloudflareProjectApiInit = {},
): CloudflareApi {
  applyCloudflareProxyEnvironment();
  return createCloudflareApi({
    auth: credentials.auth,
    baseUrl: (init.apiBaseUrl ?? resolvePinnedApiBaseUrl()).replace(/\/+$/, ''),
    fetch: withCloudflareCliHeaders(init.fetch),
  });
}

/** A Cloudflare API client for one API token, such as the session bearer or a token a command was given. */
export function cloudflareApiForToken(
  token: string,
  init: CloudflareProjectApiInit = {},
): CloudflareApi {
  return cloudflareApiForCredentials({ auth: cloudflareBearerAuth(token) }, init);
}

/** A Cloudflare API client for the project's credentials. Throws when there are none. */
export async function cloudflareApiForProject(
  root: string,
  init: CloudflareProjectApiInit = {},
): Promise<CloudflareApi> {
  const credentials = await readCloudflareCredentials(root);
  if (!credentials) {
    throw new Error(
      'Cloudflare authentication is required. Set CLOUDFLARE_API_TOKEN in CI, or run `void cloudflare login` in an interactive terminal.',
    );
  }
  return cloudflareApiForCredentials(credentials, init);
}

/** Accounts the credentials can use, as cf lists them: every account the user is a member of. */
async function listCloudflareAccounts(
  api: CloudflareApi,
): Promise<Array<CloudflareAccountSummary>> {
  const [accounts, memberships] = await Promise.allSettled([
    api.paginate<{ id: string; name?: string }>('/accounts', { perPage: 50 }),
    api.paginate<{ account?: { id?: string } }>('/memberships', { perPage: 50 }),
  ]);
  if (accounts.status === 'rejected') {
    throw accounts.reason;
  }
  const summaries = accounts.value.map((account) => ({
    id: account.id,
    name: account.name ?? account.id,
  }));
  if (memberships.status === 'rejected') {
    const reason: unknown = memberships.reason;
    if (
      reason instanceof CloudflareApiError &&
      reason.codes.some((code) => MEMBERSHIPS_INACCESSIBLE_CODES.has(code)) &&
      summaries.length > 0
    ) {
      return summaries;
    }
    throw reason;
  }
  const members = new Set(memberships.value.map((membership) => membership.account?.id));
  return summaries.filter((account) => members.has(account.id));
}

/**
 * Who Void is signed in as for the project, read the way `cf auth whoami` does: the user, the
 * token's status for an API token, and the accounts. Credentials Cloudflare can't verify count
 * as signed out.
 */
export async function readCloudflareWhoami(
  root: string,
  init: CloudflareProjectApiInit = {},
): Promise<CloudflareWhoami> {
  const credentials = await readCloudflareCredentials(root);
  if (!credentials) {
    return { loggedIn: false };
  }
  const api = cloudflareApiForCredentials(credentials, init);
  const [verified, user, accounts] = await Promise.allSettled([
    credentials.kind === 'api-token'
      ? api.request<{ status?: string }>('GET', '/user/tokens/verify')
      : Promise.resolve(undefined),
    api.request<{ email?: unknown }>('GET', '/user'),
    listCloudflareAccounts(api),
  ]);
  const status = verified.status === 'fulfilled' ? verified.value?.status : undefined;
  const valid =
    status === 'active' || status === 'disabled' || status === 'expired'
      ? status === 'active'
      : user.status === 'fulfilled' || accounts.status === 'fulfilled';
  if (!valid) {
    return { loggedIn: false };
  }
  const email = user.status === 'fulfilled' ? user.value.email : undefined;
  return {
    loggedIn: true,
    accounts: accounts.status === 'fulfilled' ? accounts.value : [],
    ...(typeof email === 'string' && email ? { email } : {}),
    ...(credentials.kind === 'oauth' && credentials.scopes
      ? { tokenPermissions: credentials.scopes }
      : {}),
    profile: credentials.profile,
    authType:
      credentials.kind === 'api-key'
        ? 'Global API Key'
        : credentials.kind === 'oauth'
          ? 'OAuth Token'
          : 'API Token',
  };
}

export type CloudflareLoginInit = Readonly<{
  /** Stops waiting for the browser. The process should exit afterwards. */
  signal?: AbortSignal;
}>;

/**
 * Sign the project's cf profile in through the browser, with the device flow `cf auth login`
 * uses, and print Void's prompt with the code. A named profile is signed in, as
 * `cf auth create <profile>` would; otherwise the default profile, as `cf auth login --force`.
 */
export async function loginCloudflare(root: string, init: CloudflareLoginInit = {}): Promise<void> {
  const output = createCloudflareLoginOutput();
  const auth = cfAuth(root, output.logger);
  // The compliance region comes from CLOUDFLARE_COMPLIANCE_REGION, as it does for cf.
  const login = auth.login({}, { browser: true, device: true, profile: auth.getActiveProfile() });
  const signedIn = init.signal ? await untilAborted(login, init.signal) : await login;
  if (!signedIn) {
    throw new Error(output.problems() || 'Cloudflare sign-in did not complete.');
  }
  output.finish();
  persistCfKeyringPreference(root);
}

function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * Revoke and delete the saved sign-in of the project's cf profile. The profile and its directory
 * bindings stay, so the next login signs the same profile in again.
 */
export async function logoutCloudflare(root: string): Promise<void> {
  const auth = cfAuth(root);
  await auth.logout(auth.getActiveProfile());
}

/** Keep later cf logins on the encrypted store Void signed in with. */
export function persistCfKeyringPreference(root: string): void {
  if (
    getCloudflareAuthUseKeyringFromEnv() === false ||
    readUserPreferences().keyring_enabled === true
  ) {
    return;
  }
  const auth = cfAuth(root);
  if (
    !setKeyringPreference(true, {
      logger: silentLogger,
      getCredentialStore: auth.getCredentialStore,
    }).enabled
  ) {
    throw new Error('Cloudflare encrypted credential storage is unavailable.');
  }
}

function result(status: number, stderr = '', data?: unknown): CloudflareCommandResult {
  return { status, stdout: '', stderr, ...(data === undefined ? {} : { data }) };
}

const NO_OAUTH_BEARER = 'Cloudflare session has no OAuth bearer.';

/**
 * Run an `auth.*` operation in-process and report it the way the operation runner reports every
 * Cloudflare operation, so deploys and `void cloudflare` commands share one result shape.
 */
export async function runCloudflareAuthOperation(
  root: string,
  operation: CloudflareOperation,
  init: CloudflareLoginInit & CloudflareProjectApiInit = {},
): Promise<CloudflareCommandResult> {
  try {
    switch (operation.type) {
      case 'auth.whoami': {
        const whoami = await readCloudflareWhoami(
          root,
          init.apiBaseUrl ? { apiBaseUrl: init.apiBaseUrl } : {},
        );
        return whoami.loggedIn
          ? result(0, '', whoami)
          : result(1, 'Cloudflare authentication is required.', whoami);
      }
      case 'auth.login': {
        await loginCloudflare(root, init.signal ? { signal: init.signal } : {});
        return result(0);
      }
      case 'auth.logout': {
        await logoutCloudflare(root);
        return result(0);
      }
      case 'auth.token': {
        const credentials = await readCloudflareCredentials(root);
        if (!credentials) {
          return result(1, NO_OAUTH_BEARER);
        }
        // A Global API Key has no bearer. Mark it, so the caller can name the next step.
        if (credentials.kind === 'api-key') {
          return result(1, 'A Global API Key has no bearer token.', { type: 'api_key' });
        }
        return result(0, '', {
          type: credentials.kind === 'oauth' ? 'oauth' : 'api_token',
          token: credentials.token,
        });
      }
      default:
        throw new Error(`${operation.type} is not a Cloudflare authentication operation.`);
    }
  } catch (error) {
    return result(1, error instanceof Error ? error.message : String(error));
  }
}
