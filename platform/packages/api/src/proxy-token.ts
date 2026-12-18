import { PlatformKey, signWithProxyKey, verifyWithProxyKey } from '@void/platform/platform-key';
import type { ProxyKeyring } from '@void/platform/platform-key';
import { isProjectId } from './id.ts';

/**
 * Tenant proxy tokens.
 *
 * A tenant Worker authenticates to the platform with `__VOID_PROXY_TOKEN`:
 * `<gen>.<mac>`, where the MAC is HMAC-SHA256 under the proxy keyring's
 * `proxy-token` key over the project id and the generation. Both the API
 * (which derives the keyring from the root key) and the proxy (which holds
 * only `PLATFORM_PROXY_KEY`) can sign and verify them.
 *
 * Generation 0 was base64url(HMAC-SHA256(root key, projectId)), 43 characters
 * with no dot. Only the API holds the root key, so the proxy forwards such a
 * token to the API (see `proxy-token-generation-zero.ts`), and nothing mints one
 * any more.
 *
 * ROUTING `proxy-token:<projectId>` holds the accept floor `{"gen": F}`. A
 * token is accepted when its MAC is valid and its generation is at least F.
 * A missing key is floor 0.
 *
 * Every check runs `isProjectId` and the syntax check before any crypto, and
 * the MAC before any KV read, so a forged token never costs a KV read.
 */

export const PROXY_TOKEN_STATE_KEY_PREFIX = 'proxy-token:';

export function proxyTokenStateKey(projectId: string): string {
  return `${PROXY_TOKEN_STATE_KEY_PREFIX}${projectId}`;
}

/** Accept floor. */
export type ProxyTokenState = Readonly<{ gen: number }>;

/** The floor of a project that never had one written. */
export const MISSING_PROXY_TOKEN_STATE: ProxyTokenState = Object.freeze({ gen: 0 });

/** KV `cacheTtl` for floor reads on request paths (the KV minimum). */
export const PROXY_TOKEN_KV_CACHE_TTL_SECONDS = 30;
/** How long a proxy isolate serves a floor it has read. */
export const PROXY_TOKEN_ISOLATE_TTL_MS = 15_000;

/** The floor could not be read or is malformed. Callers fail closed. */
export class ProxyTokenStateError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ProxyTokenStateError';
  }
}

function isStateGeneration(gen: unknown): gen is number {
  return (
    typeof gen === 'number' &&
    Number.isSafeInteger(gen) &&
    gen >= 0 &&
    gen < Number.MAX_SAFE_INTEGER
  );
}

/** Missing state is floor 0. Anything other than `{"gen": <safe integer >= 0>}` throws. */
export function parseProxyTokenState(raw: string | null | undefined): ProxyTokenState {
  if (raw === null || raw === undefined) {
    return MISSING_PROXY_TOKEN_STATE;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new ProxyTokenStateError('proxy token state is not JSON', { cause: error });
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ProxyTokenStateError('proxy token state is not an object');
  }
  const gen = (value as { gen?: unknown }).gen;
  if (!isStateGeneration(gen)) {
    throw new ProxyTokenStateError('proxy token state has an invalid generation');
  }
  return { gen };
}

export function serializeProxyTokenState(state: ProxyTokenState): string {
  if (!isStateGeneration(state.gen)) {
    throw new ProxyTokenStateError('proxy token state has an invalid generation');
  }
  return JSON.stringify({ gen: state.gen });
}

/**
 * The floor a deleted project keeps. Issued generations are a Postgres
 * `integer`, far below it, so no token is accepted.
 */
export const CLOSED_PROXY_TOKEN_STATE = serializeProxyTokenState({
  gen: Number.MAX_SAFE_INTEGER - 1,
});

export function isAcceptedGeneration(state: ProxyTokenState, gen: number): boolean {
  return gen >= state.gen;
}

// --- Encoding ---

const MAC = /^[A-Za-z0-9_-]{43}$/;
const GENERATION_TOKEN = /^([1-9][0-9]{0,15})\.([A-Za-z0-9_-]{43})$/;

function proxyTokenMessage(projectId: string, gen: number): string {
  return `void-proxy-token:${projectId}:${gen}`;
}

/**
 * Whether `token` has the shape of a generation-0 token, which only the API can
 * check. Remove on or after 2027-03-17, with `proxy-token-generation-zero.ts`.
 */
export function isGenerationZeroProxyToken(token: string): boolean {
  return MAC.test(token);
}

// --- Tenant tokens ---

/** The token for generation `gen`, which is at least 1. */
export async function deriveProxyToken(
  keyring: ProxyKeyring,
  projectId: string,
  gen: number,
): Promise<string> {
  if (!isProjectId(projectId)) {
    throw new Error('invalid project id');
  }
  if (!Number.isSafeInteger(gen) || gen < 1) {
    throw new RangeError(`invalid proxy token generation: ${gen}`);
  }
  return `${gen}.${await signWithProxyKey(keyring, 'proxy-token', proxyTokenMessage(projectId, gen))}`;
}

/** The token's generation when its MAC is valid for `projectId`, else null. No I/O. */
export async function proxyTokenGeneration(
  keyring: ProxyKeyring,
  projectId: string,
  token: string,
): Promise<number | null> {
  if (!isProjectId(projectId)) {
    return null;
  }
  const match = GENERATION_TOKEN.exec(token);
  if (!match) {
    return null;
  }
  const gen = Number(match[1]);
  if (!Number.isSafeInteger(gen)) {
    return null;
  }
  const valid = await verifyWithProxyKey(
    keyring,
    'proxy-token',
    proxyTokenMessage(projectId, gen),
    match[2],
  );
  return valid ? gen : null;
}

/**
 * Reads the accept floor. A KV error or a malformed value throws
 * `ProxyTokenStateError`.
 */
export async function readProxyTokenState(
  routing: Pick<KVNamespace, 'get'>,
  projectId: string,
  options?: Readonly<{ cacheTtl?: number }>,
): Promise<ProxyTokenState> {
  let raw: string | null;
  try {
    raw =
      options?.cacheTtl === undefined
        ? await routing.get(proxyTokenStateKey(projectId))
        : await routing.get(proxyTokenStateKey(projectId), { cacheTtl: options.cacheTtl });
  } catch (error) {
    throw new ProxyTokenStateError('proxy token state unavailable', { cause: error });
  }
  return parseProxyTokenState(raw);
}

/**
 * MAC first, then the floor. `readState` runs only for a token with a valid
 * MAC; a `ProxyTokenStateError` from it propagates.
 */
export async function verifyProxyToken(
  input: Readonly<{
    keyring: ProxyKeyring;
    projectId: string;
    token: string;
    readState: () => Promise<ProxyTokenState>;
  }>,
): Promise<boolean> {
  const gen = await proxyTokenGeneration(input.keyring, input.projectId, input.token);
  if (gen === null) {
    return false;
  }
  const state = await input.readState();
  if (!isAcceptedGeneration(state, gen)) {
    console.warn('[proxy-token] rejected generation', {
      projectId: input.projectId,
      gen,
      floor: state.gen,
    });
    return false;
  }
  return true;
}

// --- Isolate cache ---

export type ProxyTokenStateCache = Readonly<{
  read(routing: Pick<KVNamespace, 'get'>, projectId: string): Promise<ProxyTokenState>;
  clear(): void;
}>;

/**
 * Floors read with `cacheTtl`, kept for `ttlMs` (missing keys too). Errors are
 * never cached, and an expired entry is never served when KV fails.
 */
export function createProxyTokenStateCache(
  options?: Readonly<{ maxEntries?: number; ttlMs?: number; now?: () => number }>,
): ProxyTokenStateCache {
  const maxEntries = options?.maxEntries ?? 1000;
  const ttlMs = options?.ttlMs ?? PROXY_TOKEN_ISOLATE_TTL_MS;
  const now = options?.now ?? Date.now;
  const entries = new Map<string, { state: ProxyTokenState; fetchedAt: number }>();

  return {
    async read(routing, projectId) {
      const entry = entries.get(projectId);
      if (entry && now() - entry.fetchedAt < ttlMs) {
        return entry.state;
      }
      entries.delete(projectId);
      const state = await readProxyTokenState(routing, projectId, {
        cacheTtl: PROXY_TOKEN_KV_CACHE_TTL_SECONDS,
      });
      entries.set(projectId, { state, fetchedAt: now() });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        entries.delete(oldest);
      }
      return state;
    },
    clear() {
      entries.clear();
    },
  };
}

// --- Proxy-to-API metadata auth ---

/** Header the proxy uses to authenticate itself to the API's internal routes. */
export const PROXY_INTERNAL_AUTH_HEADER = 'x-void-proxy-internal';

export type ProxyInternalRoute = 'resolve-worker' | 'resolve-resource' | 'ai-logging';

function proxyInternalMessage(route: ProxyInternalRoute, projectId: string): string {
  return `void-proxy-internal\n${route}\n${projectId}`;
}

/**
 * Proxy credential for one metadata route and project. Platform only: never
 * put it in a Worker binding, KV, a response body or a log.
 */
export function deriveProxyInternalAuth(
  keyring: ProxyKeyring,
  route: ProxyInternalRoute,
  projectId: string,
): Promise<string> {
  return signWithProxyKey(keyring, 'proxy-internal', proxyInternalMessage(route, projectId));
}

/** Never throws on bad input. */
export async function verifyProxyInternalAuth(
  keyring: ProxyKeyring,
  route: ProxyInternalRoute,
  projectId: string,
  value: string,
): Promise<boolean> {
  if (!MAC.test(value)) {
    return false;
  }
  return verifyWithProxyKey(
    keyring,
    'proxy-internal',
    proxyInternalMessage(route, projectId),
    value,
  );
}

// --- Bearer authorization (proxy to API) ---

/**
 * The one API route the proxy asks to authorize a bearer: a person's session for
 * remote development, or a project credential such as a build's prerender token.
 * While generation-0 tenant Workers remain, it also checks their tokens.
 */
export const PROXY_AUTHORIZATION_PATH = '/internal/authorize-proxy';

export type ProxyAuthorizationRequest =
  | Readonly<{
      kind: 'bearer';
      bearer: string;
      /** The proxy's own origin, the audience of a Cloudflare Access assertion. */
      proxyOrigin: string;
      /** Omitted to check the bearer alone, before the proxy reads the request body. */
      projectId?: string;
      accessAssertion?: string;
    }>
  | Readonly<{ kind: 'generation-zero-token'; projectId: string; token: string }>;

/** What the bearer acts as. A credential is pinned to its project. */
export type ProxyAuthorizationGrant =
  | Readonly<{ principal: 'session' }>
  | Readonly<{ principal: 'credential'; projectId: string }>
  | Readonly<{ principal: 'tenant' }>;

/** Why the API refused. Each has its own message at the proxy. */
export type ProxyAuthorizationRefusal =
  | 'invalid_token'
  | 'session_revoked'
  | 'credential_revoked'
  | 'deploy_build_inactive'
  | 'parent_credential_inactive'
  | 'credential_scope_missing'
  | 'credential_project_mismatch'
  | 'forbidden'
  | 'company_identity_required'
  | 'project_token_state_unavailable';

function proxyAuthorizationMessage(body: string): string {
  return `void-proxy-internal\nauthorize-proxy\n${body}`;
}

/**
 * Signs the exact request body, so the bearer, project and Access audience
 * cannot be swapped under a captured header.
 */
export function signProxyAuthorization(keyring: ProxyKeyring, body: string): Promise<string> {
  return signWithProxyKey(keyring, 'proxy-internal', proxyAuthorizationMessage(body));
}

export function verifyProxyAuthorization(
  keyring: ProxyKeyring,
  body: string,
  value: string,
): Promise<boolean> {
  return verifyWithProxyKey(keyring, 'proxy-internal', proxyAuthorizationMessage(body), value);
}

// --- AI usage tag ---

/**
 * The project value the proxy writes into AI Gateway metadata and the usage
 * query filters on: `<projectId>.<22 base64url MAC characters>`. Only the
 * platform can compute it, so gateway rows written by anyone else never count
 * toward a project's AI usage.
 *
 * Platform only: never put it in a Worker binding or a response. Rotating
 * JWT_SECRET changes every tag, so counted AI usage restarts for the current
 * billing period. The project id is not validated here.
 */
export async function deriveAiUsageTag(keyring: ProxyKeyring, projectId: string): Promise<string> {
  const mac = await signWithProxyKey(keyring, 'ai-usage', `void-ai-usage\n${projectId}`);
  return `${projectId}.${mac.slice(0, 22)}`;
}

// --- Security scan tag ---

/**
 * The value the security scan model proxy writes into AI Gateway metadata as
 * `{"securityScan": tag}`: `<scanId>.<22 base64url MAC characters>` under its own
 * derived key. Scan calls never carry `projectId`, so they do not count toward a
 * project's AI allowance, and only the platform can make a tag the scan cost query
 * trusts. Platform only, like `deriveAiUsageTag`. The scan id is not validated here.
 */
export async function deriveSecurityScanTag(root: string, scanId: string): Promise<string> {
  const mac = await PlatformKey.sign(root, 'security-scan', `void-security-scan\n${scanId}`);
  return `${scanId}.${mac.slice(0, 22)}`;
}
