import { isProjectId } from '@voidcloud/api/id';
import {
  isWorkloadIdentityAudience,
  parseWorkloadIdentityKeys,
  signWorkloadToken,
  workloadIdentityLifetime,
} from '@voidcloud/api/workload-identity';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { isPlatformDisabled } from './platform-lifecycle.ts';
import type { Env } from './types.ts';

export type WorkloadIdentityProps = Readonly<{ projectId: string }>;

export type WorkloadTokenOptions = Readonly<{ audience: string; lifetimeSeconds?: number }>;

/** Seconds in one window of the proxy's `WORKLOAD_IDENTITY_RATE_LIMIT` binding. */
export const WORKLOAD_IDENTITY_RATE_LIMIT_PERIOD_SECONDS = 60;

export const WORKLOAD_IDENTITY_UNAVAILABLE =
  'This Void platform does not enable workload identity.';

/**
 * Mint a token for the project named by the binding's props. The project ID
 * never comes from the caller, so a project can only mint its own identity.
 */
export async function mintWorkloadToken(
  env: Env,
  projectId: unknown,
  options: unknown,
  now: () => number = () => Math.floor(Date.now() / 1000),
): Promise<{ token: string; expiresAt: number }> {
  if (typeof projectId !== 'string' || !isProjectId(projectId)) {
    throw new Error('This workload identity binding has no valid project identity.');
  }
  const keys = parseWorkloadIdentityKeys(env);
  if (!keys || !env.WORKLOAD_IDENTITY_ISSUER) {
    throw new Error(WORKLOAD_IDENTITY_UNAVAILABLE);
  }
  if (await isPlatformDisabled(env)) {
    throw new Error('Platform disabled');
  }
  // Written by the API (suspension.ts projectSuspensionKey) while the owner is suspended.
  if ((await env.ROUTING.get(`project-suspended:${projectId}`, { cacheTtl: 60 })) !== null) {
    throw new Error('This project is suspended.');
  }
  const limit = await env.WORKLOAD_IDENTITY_RATE_LIMIT?.limit({ key: projectId });
  if (limit && !limit.success) {
    throw new Error(
      `Workload identity rate limit exceeded. Retry in ${WORKLOAD_IDENTITY_RATE_LIMIT_PERIOD_SECONDS} seconds, and cache what the token is exchanged for.`,
    );
  }
  const input = typeof options === 'object' && options !== null ? options : {};
  const audience = (input as { audience?: unknown }).audience;
  if (!isWorkloadIdentityAudience(audience)) {
    throw new Error('audience must be 1 to 256 printable ASCII characters.');
  }
  const lifetimeSeconds = workloadIdentityLifetime(
    (input as { lifetimeSeconds?: unknown }).lifetimeSeconds,
  );
  if (lifetimeSeconds === null) {
    throw new Error('lifetimeSeconds must be an integer from 60 to 900.');
  }
  return signWorkloadToken(keys, {
    issuer: env.WORKLOAD_IDENTITY_ISSUER,
    projectId,
    audience,
    lifetimeSeconds,
    now: now(),
    jti: crypto.randomUUID(),
  });
}

/**
 * The issuer the proxy signs with now. A project verifies against this rather
 * than the issuer recorded at its deploy, which is stale once the API hostname changes.
 */
export function workloadIdentityIssuer(env: Env): string {
  if (!env.WORKLOAD_IDENTITY_ISSUER) {
    throw new Error(WORKLOAD_IDENTITY_UNAVAILABLE);
  }
  return env.WORKLOAD_IDENTITY_ISSUER;
}

/** Tenant `__VOID_IDENTITY` binding. Deploy sets `props.projectId`. */
export class WorkloadIdentity extends WorkerEntrypoint<Env, WorkloadIdentityProps> {
  async token(options: WorkloadTokenOptions): Promise<{ token: string; expiresAt: number }> {
    return mintWorkloadToken(this.env, this.ctx.props?.projectId, options);
  }

  async issuer(): Promise<string> {
    return workloadIdentityIssuer(this.env);
  }
}
