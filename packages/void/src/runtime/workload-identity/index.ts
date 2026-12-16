/**
 * The `void/workload-identity` entry (platform design record 0104). A project on a Void platform
 * with workload identity turned on gets short-lived tokens that prove which project it is, for a
 * cloud provider's workload identity federation or for another project to verify.
 */
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { getRawRuntimeEnv } from '../env/raw.ts';

export type WorkloadToken = Readonly<{
  /** An opaque JWT. Pass it on as is; do not parse it or depend on its algorithm. */
  token: string;
  /** Seconds since the epoch. */
  expiresAt: number;
}>;

export type WorkloadTokenOptions = Readonly<{
  /** The relying party: a cloud provider's expected audience, or `project:<id>` for a project. */
  audience: string;
  /** The longest the token may live, from 60 to 900. The default is 300. */
  lifetimeSeconds?: number;
}>;

export type WorkloadIdentity = Readonly<{ projectId: string }>;

type IdentityBinding = Readonly<{
  token(options: WorkloadTokenOptions): Promise<WorkloadToken>;
}>;

const SUBJECT_PREFIX = 'project:';
const UNAVAILABLE =
  'Workload identity needs a Void platform with workload identity turned on (void platform upgrade --workload-identity).';

function platformEnv(): Record<string, unknown> {
  try {
    return getRawRuntimeEnv();
  } catch {
    throw new Error(UNAVAILABLE);
  }
}

/**
 * Returns a new token for this project and `audience`. Each call mints a new token, because some
 * relying parties accept a token only once; cache what you exchange it for instead.
 */
export async function getWorkloadToken(options: WorkloadTokenOptions): Promise<WorkloadToken> {
  const binding = platformEnv().__VOID_IDENTITY as IdentityBinding | undefined;
  if (!binding || typeof binding.token !== 'function') {
    throw new Error(UNAVAILABLE);
  }
  return binding.token({
    audience: options.audience,
    ...(options.lifetimeSeconds === undefined ? {} : { lifetimeSeconds: options.lifetimeSeconds }),
  });
}

const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function keySet(issuer: string): ReturnType<typeof createRemoteJWKSet> {
  let keys = keySets.get(issuer);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`));
    keySets.set(issuer, keys);
  }
  return keys;
}

/** @internal Exposed for testing only. */
export function clearWorkloadIdentityKeySets(): void {
  keySets.clear();
}

/**
 * Verifies the request's bearer token as a workload identity token for this project, from any
 * project on the same platform. Returns the calling project, or `null` when the request has no
 * token or the token is not valid for this project, so callers fail closed.
 */
export async function verifyWorkloadToken(
  request: Pick<Request, 'headers'>,
): Promise<WorkloadIdentity | null> {
  const env = platformEnv();
  const issuer = env.__VOID_IDENTITY_ISSUER;
  const projectId = env.__PROJECT_ID;
  if (typeof issuer !== 'string' || !issuer || typeof projectId !== 'string' || !projectId) {
    throw new Error(UNAVAILABLE);
  }
  const authorization = request.headers.get('Authorization');
  if (!authorization?.startsWith('Bearer ')) {
    return null;
  }
  try {
    const { payload } = await jwtVerify(authorization.slice('Bearer '.length), keySet(issuer), {
      issuer,
      audience: `${SUBJECT_PREFIX}${projectId}`,
      algorithms: ['RS256'],
      requiredClaims: ['sub', 'exp', 'nbf'],
    });
    const subject = payload.sub ?? '';
    const caller = subject.startsWith(SUBJECT_PREFIX) ? subject.slice(SUBJECT_PREFIX.length) : '';
    return caller ? { projectId: caller } : null;
  } catch {
    return null;
  }
}
