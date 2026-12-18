import { isolateCache } from '@void/deploy-core/async';
import { PLATFORM_DISABLED_KEY, PLATFORM_DISABLED_VALUE } from '@void/platform';

/**
 * How long an isolate trusts its last read of the disabled flag. KV itself
 * serves a changed key from each location's cache for up to 60 s, so an
 * operator's disable already takes that long to reach every request; reading
 * once per 10 s per isolate adds little to that and takes the read off every
 * request.
 */
export const PLATFORM_GATE_TTL_MS = 10_000;

const disabledFlags = isolateCache<Pick<KVNamespace, 'get'>, boolean>({
  max: 8,
  ttlMs: PLATFORM_GATE_TTL_MS,
});

/**
 * Whether the operator disabled this installation (`void platform disable`).
 * Only an installed platform has the flag. Keyed by the ROUTING binding, so
 * each environment reads its own.
 */
export function platformDisabled(env: {
  ROUTING: Pick<KVNamespace, 'get'>;
  PLATFORM_INSTALLATION_ID?: string | undefined;
}): Promise<boolean> {
  if (!env.PLATFORM_INSTALLATION_ID) {
    return Promise.resolve(false);
  }
  return disabledFlags.get(
    env.ROUTING,
    async () => (await env.ROUTING.get(PLATFORM_DISABLED_KEY)) === PLATFORM_DISABLED_VALUE,
  );
}
