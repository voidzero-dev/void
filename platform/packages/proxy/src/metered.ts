import { usageLimitResponse } from '@void/edge';
import { readUsageSigningKey, signUsageEvent } from '@voidcloud/api/usage-auth';
import type { Env } from './types.ts';

type UsageResource = 'ai' | 'browser' | 'images';
type Fields = Readonly<Record<string, unknown>>;

export function usageBlockKey(resource: UsageResource, projectId: string): string {
  return `${resource}-block:${projectId}`;
}

/** The API sets the block key while the project's owner is over the monthly limit. */
export async function isUsageBlocked(
  env: Pick<Env, 'ROUTING'>,
  resource: UsageResource,
  projectId: string,
): Promise<boolean> {
  return !!(await env.ROUTING.get(usageBlockKey(resource, projectId), { cacheTtl: 60 }));
}

export async function checkUsageBlock(
  env: Pick<Env, 'ROUTING'>,
  resource: 'ai' | 'browser',
  projectId: string,
  label: string,
): Promise<Response | null> {
  if (!(await isUsageBlocked(env, resource, projectId))) {
    return null;
  }
  return usageLimitResponse({
    code: 'usage_limit',
    resource,
    reason: 'monthly_quota',
    message: `${label} usage limit exceeded`,
  });
}

export type MeteredCapability = Readonly<{
  resource: 'browser' | 'images';
  source: 'proxy-browser' | 'proxy-images';
  label: string;
  limitedEvent: string;
  /** `binding` picks the limiter for the rate the API published to `key`. */
  rate?: Readonly<{
    key(projectId: string): string;
    binding(env: Env, published: string | null): RateLimit | undefined;
    periodSeconds: number;
  }>;
}>;

/**
 * Admit one billed call: the monthly block, the rate, and the signing key. Without
 * the key (`metering_unavailable`) the call could not be billed, so it must not run.
 */
export async function admitMetered(
  env: Env,
  capability: MeteredCapability,
  projectId: string,
  log: Fields,
): Promise<
  | {
      ok: true;
      bill(
        waitUntil: (p: Promise<unknown>) => void,
        usage: (callId: string) => Fields,
        log: Fields,
      ): void;
    }
  | { ok: false; reason: 'monthly_quota' | 'rate_limit'; message: string; retryAt?: string }
  | { ok: false; reason: 'metering_unavailable' }
> {
  const { resource, rate } = capability;
  const limited = (reason: string) =>
    console.log(JSON.stringify({ event: capability.limitedEvent, projectId, ...log, reason }));
  if (await isUsageBlocked(env, resource, projectId)) {
    limited('monthly_quota');
    return {
      ok: false,
      reason: 'monthly_quota',
      message: `${capability.label} usage limit exceeded`,
    };
  }
  const limiter = rate?.binding(env, await env.ROUTING.get(rate.key(projectId), { cacheTtl: 60 }));
  if (rate && limiter && !(await limiter.limit({ key: projectId })).success) {
    limited('rate_limit');
    return {
      ok: false,
      reason: 'rate_limit',
      message: `${capability.label} rate limit exceeded`,
      retryAt: new Date(Date.now() + rate.periodSeconds * 1000).toISOString(),
    };
  }
  const signingKey = await readUsageSigningKey(env.ROUTING);
  if (!signingKey) {
    return { ok: false, reason: 'metering_unavailable' };
  }
  const enqueue = async (usage: (callId: string) => Fields, billLog: Fields) => {
    const callId = crypto.randomUUID();
    try {
      if (!env.USAGE_QUEUE) {
        throw new Error('usage queue binding is unavailable');
      }
      // The consumer resolves the owner and slug from PostgreSQL; these are hints.
      const event = {
        projectId,
        userId: '',
        slug: '',
        requests: 0,
        responseBytes: 0,
        ...usage(callId),
      };
      await env.USAGE_QUEUE.send(
        await signUsageEvent(signingKey, capability.source, `${resource}:${callId}`, event),
      );
    } catch (error) {
      console.error(
        JSON.stringify({ event: `${resource}_usage_unrecorded`, projectId, ...billLog }),
        error,
      );
    }
  };
  return { ok: true, bill: (waitUntil, usage, billLog) => waitUntil(enqueue(usage, billLog)) };
}
