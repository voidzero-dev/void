/**
 * Project workload identity (design record 0107). The proxy signs short-lived
 * tokens for a project, and the API publishes the public keys. Both Workers
 * receive the same installation secrets, so this module has no runtime state
 * beyond a per-isolate cache of imported keys.
 */

export const WORKLOAD_IDENTITY_ISSUER_PATH = '/oidc';
export const WORKLOAD_IDENTITY_SUBJECT_PREFIX = 'project:';
export const WORKLOAD_IDENTITY_MIN_LIFETIME_SECONDS = 60;
export const WORKLOAD_IDENTITY_MAX_LIFETIME_SECONDS = 900;
export const WORKLOAD_IDENTITY_DEFAULT_LIFETIME_SECONDS = 300;
/** Relying parties may cache the JWKS this long, so rotation waits at least this long. */
export const WORKLOAD_IDENTITY_JWKS_MAX_AGE_SECONDS = 3600;

const ALGORITHM = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;
const PRIVATE_RSA_FIELDS = ['n', 'e', 'd', 'p', 'q', 'dp', 'dq', 'qi'] as const;
const KID = /^[A-Za-z0-9._-]{1,64}$/;
const AUDIENCE = /^[!-~]{1,256}$/;

export type WorkloadIdentityEnv = Readonly<{
  WORKLOAD_IDENTITY_KEYS_JSON?: string;
  WORKLOAD_IDENTITY_ACTIVE_KID?: string;
}>;

export type WorkloadIdentityJwks = Readonly<{ keys: ReadonlyArray<PublicJwk> }>;

export type PublicJwk = Readonly<{
  kty: 'RSA';
  n: string;
  e: string;
  kid: string;
  alg: 'RS256';
  use: 'sig';
}>;

type PrivateRsaJwk = Readonly<Record<(typeof PRIVATE_RSA_FIELDS)[number], string>>;

export type WorkloadIdentityKeys = Readonly<{
  activeKid: string;
  privateKeys: ReadonlyMap<string, PrivateRsaJwk>;
}>;

export class WorkloadIdentityConfigError extends Error {
  override name = 'WorkloadIdentityConfigError';
}

/**
 * The issuer to bind into tenant Workers, or undefined while workload identity
 * is off. A broken key set is logged and treated as off, so deploys continue
 * and tenant code gets the SDK's "not enabled" error instead of failed mints.
 */
export function workloadIdentityBindingIssuer(
  env: WorkloadIdentityEnv & Readonly<{ WORKLOAD_IDENTITY_ISSUER?: string }>,
): string | undefined {
  if (!env.WORKLOAD_IDENTITY_ISSUER) {
    return undefined;
  }
  try {
    return parseWorkloadIdentityKeys(env) ? env.WORKLOAD_IDENTITY_ISSUER : undefined;
  } catch (error) {
    console.error('[workload-identity] invalid key configuration; not binding:', error);
    return undefined;
  }
}

/** Parses the installation key set. Returns null when the feature is not configured. */
export function parseWorkloadIdentityKeys(env: WorkloadIdentityEnv): WorkloadIdentityKeys | null {
  const raw = env.WORKLOAD_IDENTITY_KEYS_JSON;
  const activeKid = env.WORKLOAD_IDENTITY_ACTIVE_KID;
  if (!raw && !activeKid) {
    return null;
  }
  if (!raw || !activeKid) {
    throw new WorkloadIdentityConfigError(
      'WORKLOAD_IDENTITY_KEYS_JSON and WORKLOAD_IDENTITY_ACTIVE_KID must be set together.',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new WorkloadIdentityConfigError('WORKLOAD_IDENTITY_KEYS_JSON must be valid JSON.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new WorkloadIdentityConfigError('WORKLOAD_IDENTITY_KEYS_JSON must be a JSON object.');
  }
  const privateKeys = new Map<string, PrivateRsaJwk>();
  for (const [kid, value] of Object.entries(parsed)) {
    if (!KID.test(kid)) {
      throw new WorkloadIdentityConfigError(`Workload identity key ID "${kid}" is not valid.`);
    }
    privateKeys.set(kid, privateRsaJwk(kid, value));
  }
  if (!privateKeys.has(activeKid)) {
    throw new WorkloadIdentityConfigError(
      `WORKLOAD_IDENTITY_ACTIVE_KID "${activeKid}" is missing from WORKLOAD_IDENTITY_KEYS_JSON.`,
    );
  }
  return { activeKid, privateKeys };
}

function privateRsaJwk(kid: string, value: unknown): PrivateRsaJwk {
  if (typeof value !== 'object' || value === null) {
    throw new WorkloadIdentityConfigError(`Workload identity key "${kid}" must be a JWK object.`);
  }
  const jwk = value as Record<string, unknown>;
  if (jwk.kty !== 'RSA') {
    throw new WorkloadIdentityConfigError(`Workload identity key "${kid}" must be an RSA key.`);
  }
  const fields: Partial<Record<(typeof PRIVATE_RSA_FIELDS)[number], string>> = {};
  for (const field of PRIVATE_RSA_FIELDS) {
    const fieldValue = jwk[field];
    if (typeof fieldValue !== 'string' || fieldValue.length === 0) {
      throw new WorkloadIdentityConfigError(
        `Workload identity key "${kid}" must be a private RSA JWK (missing "${field}").`,
      );
    }
    fields[field] = fieldValue;
  }
  return fields as PrivateRsaJwk;
}

/** The public half of every retained key, for the JWKS. */
export function workloadIdentityJwks(keys: WorkloadIdentityKeys): WorkloadIdentityJwks {
  return {
    keys: [...keys.privateKeys].map(([kid, jwk]) => ({
      kty: 'RSA',
      n: jwk.n,
      e: jwk.e,
      kid,
      alg: 'RS256',
      use: 'sig',
    })),
  };
}

export function workloadIdentityIssuer(apiOrigin: string): string {
  return `${new URL(apiOrigin).origin}${WORKLOAD_IDENTITY_ISSUER_PATH}`;
}

export const WORKLOAD_IDENTITY_DISCOVERY_PATH = `${WORKLOAD_IDENTITY_ISSUER_PATH}/.well-known/openid-configuration`;
export const WORKLOAD_IDENTITY_JWKS_PATH = `${WORKLOAD_IDENTITY_ISSUER_PATH}/.well-known/jwks.json`;

/**
 * Federation services fetch these anonymously. Company Access protection
 * makes `/oidc/.well-known/*` public at the edge, so the API must not ask for
 * an Access assertion on them either.
 */
export function isWorkloadIdentityDiscoveryRequest(method: string, path: string): boolean {
  return (
    (method === 'GET' || method === 'HEAD') &&
    (path === WORKLOAD_IDENTITY_DISCOVERY_PATH || path === WORKLOAD_IDENTITY_JWKS_PATH)
  );
}

export function workloadIdentitySubject(projectId: string): string {
  return `${WORKLOAD_IDENTITY_SUBJECT_PREFIX}${projectId}`;
}

export function isWorkloadIdentityAudience(value: unknown): value is string {
  return typeof value === 'string' && AUDIENCE.test(value);
}

/** The requested lifetime, or null when it is outside the allowed range. */
export function workloadIdentityLifetime(value: unknown): number | null {
  if (value === undefined) {
    return WORKLOAD_IDENTITY_DEFAULT_LIFETIME_SECONDS;
  }
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= WORKLOAD_IDENTITY_MIN_LIFETIME_SECONDS &&
    value <= WORKLOAD_IDENTITY_MAX_LIFETIME_SECONDS
    ? value
    : null;
}

const importedKeys = new Map<string, Promise<CryptoKey>>();

/** @internal Exposed for testing only. */
export function clearWorkloadIdentityKeyCache(): void {
  importedKeys.clear();
}

function signingKey(kid: string, jwk: PrivateRsaJwk): Promise<CryptoKey> {
  const cacheKey = `${kid}:${jwk.n}`;
  let key = importedKeys.get(cacheKey);
  if (!key) {
    key = crypto.subtle.importKey('jwk', { kty: 'RSA', ...jwk }, ALGORITHM, false, ['sign']);
    importedKeys.set(cacheKey, key);
    key.catch(() => importedKeys.delete(cacheKey));
  }
  return key;
}

const encoder = new TextEncoder();

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  let binary = '';
  for (const byte of bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function encodeJson(value: unknown): string {
  return base64url(encoder.encode(JSON.stringify(value)));
}

export type WorkloadTokenRequest = Readonly<{
  issuer: string;
  projectId: string;
  audience: string;
  lifetimeSeconds: number;
  /** Seconds since the epoch. */
  now: number;
  jti: string;
}>;

/** Signs a token with the active key. Callers validate the audience and lifetime first. */
export async function signWorkloadToken(
  keys: WorkloadIdentityKeys,
  request: WorkloadTokenRequest,
): Promise<{ token: string; expiresAt: number }> {
  const kid = keys.activeKid;
  const jwk = keys.privateKeys.get(kid);
  if (!jwk) {
    throw new WorkloadIdentityConfigError(`Active workload identity key "${kid}" is missing.`);
  }
  const expiresAt = request.now + request.lifetimeSeconds;
  const signingInput = `${encodeJson({ alg: 'RS256', typ: 'JWT', kid })}.${encodeJson({
    iss: request.issuer,
    sub: workloadIdentitySubject(request.projectId),
    aud: request.audience,
    iat: request.now,
    nbf: request.now,
    exp: expiresAt,
    jti: request.jti,
  })}`;
  const signature = await crypto.subtle.sign(
    ALGORITHM,
    await signingKey(kid, jwk),
    encoder.encode(signingInput),
  );
  return { token: `${signingInput}.${base64url(signature)}`, expiresAt };
}
