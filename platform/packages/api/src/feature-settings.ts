import { isRecord } from '@void/deploy-core';
import { isolateCache } from '@void/deploy-core/async';
import {
  PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY,
  PLATFORM_SWITCH_FEATURES,
  readPlatformCapabilities,
  serializePlatformCapabilities,
} from '@void/platform';
import type { PlatformCapabilities } from '@void/platform';
import { PLATFORM_GATE_TTL_MS } from './platform-gate.ts';

type FeatureSettingsEnv = {
  ROUTING: Pick<KVNamespace, 'get'>;
  PLATFORM_CAPABILITIES?: string | undefined;
  PLATFORM_INSTALLATION_ID?: string | undefined;
};

/** Keyed by the ROUTING binding, like the disabled flag, because each environment has its own. */
const featureSettings = isolateCache<FeatureSettingsEnv['ROUTING'], string>({
  max: 8,
  ttlMs: PLATFORM_GATE_TTL_MS,
});

/**
 * `env` with the platform's current feature settings in `PLATFORM_CAPABILITIES`, for each request,
 * cron run, Queue batch and entrypoint call to read once.
 *
 * The installation record holds the settings. PostgreSQL has the authoritative record, and every
 * CLI and `changePlatformFeature` publish a copy to routing KV. The Worker's own variable is from
 * its last deploy, so it only decides the features that need a deploy, and all of them until a
 * record is published. A change reaches every location in about a minute: KV caches a read for up
 * to 60 seconds, and an isolate for 10.
 *
 * Throws when KV can't be read. A feature that is on must not look off, because an app would then
 * get an answer that says so.
 */
export async function withFeatureSettings<T extends FeatureSettingsEnv>(env: T): Promise<T> {
  const { PLATFORM_CAPABILITIES: deployed, PLATFORM_INSTALLATION_ID: installationId } = env;
  if (!installationId || !deployed) {
    return env;
  }
  const current = await featureSettings.get(env.ROUTING, async () => {
    const published = await env.ROUTING.get(PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY);
    return published === null ? deployed : applyFeatureSettings(deployed, published);
  });
  return current === deployed ? env : { ...env, PLATFORM_CAPABILITIES: current };
}

function applyFeatureSettings(deployed: string, published: string): string {
  const record: unknown = JSON.parse(published);
  const deployment = isRecord(record) ? record.deployment : undefined;
  const saved = isRecord(deployment) ? deployment.capabilities : undefined;
  const variable: unknown = JSON.parse(deployed);
  if (!isRecord(saved) || !isRecord(variable)) {
    throw new Error('The published installation record has no feature settings.');
  }
  return serializePlatformCapabilities(
    capabilitiesWithSettings(
      readPlatformCapabilities(variable, 'PLATFORM_CAPABILITIES'),
      readPlatformCapabilities(saved, 'capabilities'),
    ),
  );
}

/** The capabilities a Worker was deployed with, and the saved setting of each feature that has one. */
export function capabilitiesWithSettings(
  deployed: PlatformCapabilities,
  saved: Partial<PlatformCapabilities>,
): PlatformCapabilities {
  const capabilities = { ...deployed };
  for (const name of PLATFORM_SWITCH_FEATURES) {
    capabilities[name] = saved[name] === true;
  }
  return capabilities;
}
