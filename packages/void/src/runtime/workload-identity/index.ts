/**
 * The `void/workload-identity` entry (platform design record 0107). A project on a Void platform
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
  /** The issuer the platform signs with now. Absent from platforms built before it. */
  issuer?(): Promise<string>;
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

// How long an isolate reuses the platform's issuer. An issuer change reaches every project within this time.
const ISSUER_TTL_MS = 60_000;
let currentIssuer: { value: string; until: number } | undefined;

/**
 * The issuer to verify against. The platform's current issuer wins over the one recorded at
 * deploy, so a new API hostname needs no redeploy of receiving projects.
 */
async function verificationIssuer(env: Record<string, unknown>, recorded: string): Promise<string> {
  if (currentIssuer && currentIssuer.until > Date.now()) {
    return currentIssuer.value;
  }
  const binding = env.__VOID_IDENTITY as IdentityBinding | undefined;
  try {
    const value = await binding?.issuer?.();
    if (typeof value === 'string' && value) {
      currentIssuer = { value, until: Date.now() + ISSUER_TTL_MS };
      return value;
    }
  } catch {
    // A platform without the method; the recorded issuer is still the platform's own.
  }
  return recorded;
}

/** @internal Exposed for testing only. */
export function clearWorkloadIdentityKeySets(): void {
  keySets.clear();
  currentIssuer = undefined;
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
  const recorded = env.__VOID_IDENTITY_ISSUER;
  const projectId = env.__PROJECT_ID;
  if (typeof recorded !== 'string' || !recorded || typeof projectId !== 'string' || !projectId) {
    throw new Error(UNAVAILABLE);
  }
  const authorization = request.headers.get('Authorization');
  if (!authorization?.startsWith('Bearer ')) {
    return null;
  }
  const issuer = await verificationIssuer(env, recorded);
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
