import type { DeployManifest } from '@void/deploy-core';
import {
  mapPlatformCapabilities,
  PLATFORM_CAPABILITY_NAMES,
  PLATFORM_FEATURES,
  platformFeatureOffMessage,
  readPlatformCapabilities,
} from '@void/platform';
import type {
  PlatformCapabilities,
  PlatformCapabilityName,
  PlatformDeployCapability,
} from '@void/platform';
import type { Context, MiddlewareHandler } from 'hono';
import { apiError } from './api-error.ts';
import type { ApiEnv } from './env.ts';

const HOSTED_CAPABILITIES: PlatformCapabilities = mapPlatformCapabilities(
  (name) => PLATFORM_FEATURES[name].hosted,
);

export function getPlatformCapabilities(
  env: Pick<ApiEnv['Bindings'], 'PLATFORM_CAPABILITIES'>,
): PlatformCapabilities {
  if (!env.PLATFORM_CAPABILITIES) {
    return HOSTED_CAPABILITIES;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(env.PLATFORM_CAPABILITIES) as unknown;
  } catch {
    throw new Error('PLATFORM_CAPABILITIES must be valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('PLATFORM_CAPABILITIES must be an object.');
  }
  // Older installers leave optional capabilities out; missing means off.
  return readPlatformCapabilities(parsed as Record<string, unknown>, 'PLATFORM_CAPABILITIES');
}

/**
 * The capability fields of the deploy `/capabilities` response: each feature with a
 * `deployCapability` reports whether this installation enables it. `offMessages` has what
 * `void deploy` prints for an app that needs one that's off.
 */
export function deployCapabilities(
  env: Pick<
    ApiEnv['Bindings'],
    'PLATFORM_CAPABILITIES' | 'PLATFORM_DISPLAY_NAME' | 'PLATFORM_INSTALLATION_ID'
  >,
): Partial<Record<PlatformDeployCapability, boolean>> & {
  offMessages: Partial<Record<PlatformDeployCapability, string>>;
} {
  const capabilities = getPlatformCapabilities(env);
  const fields: Partial<Record<PlatformDeployCapability, boolean>> = {};
  const offMessages: Partial<Record<PlatformDeployCapability, string>> = {};
  for (const name of PLATFORM_CAPABILITY_NAMES) {
    const field = PLATFORM_FEATURES[name].deployCapability;
    if (field) {
      fields[field] = capabilities[name] === true;
      // On Void Cloud nobody can turn one on, so the CLI only suggests a direct deploy.
      if (!capabilities[name] && env.PLATFORM_INSTALLATION_ID) {
        offMessages[field] = platformFeatureOffMessage(name, env, { usedByApp: true });
      }
    }
  }
  return { ...fields, offMessages };
}

/** The `securityAudits` capability; unreadable capabilities count as off. */
export function securityAuditsEnabled(env: Pick<ApiEnv['Bindings'], 'PLATFORM_CAPABILITIES'>) {
  try {
    return getPlatformCapabilities(env).securityAudits;
  } catch {
    return false;
  }
}

/** The standard 501 answer of a route whose capability is off, with who can turn it on and how. */
export function capabilityUnavailable(
  context: Context<ApiEnv>,
  capability: keyof PlatformCapabilities,
  options?: { usedByApp?: boolean },
) {
  return apiError(
    context,
    501,
    'capability_unavailable',
    platformFeatureOffMessage(capability, context.env, options),
    { capability },
  );
}

/** The parts of a deployed version that say which features it uses. */
export type DeployedVersionFeatures = Pick<DeployManifest, 'sandbox'> & {
  /** A version that was deployed before bindings were recorded doesn't have them. */
  bindings?: DeployManifest['bindings'];
};

/**
 * Whether a version of an app uses a feature. Previews, deploys and rollbacks all ask this. The CLI
 * asks the same in SQL (`findStateOfFeaturesThatAreOff` in platform-installer-database.ts), so change
 * both.
 */
export function versionUsesFeature(
  name: PlatformCapabilityName,
  { bindings, sandbox }: DeployedVersionFeatures,
): boolean {
  const { deployBinding } = PLATFORM_FEATURES[name];
  if (deployBinding === 'sandbox') {
    return sandbox !== undefined;
  }
  // `void/ai` uses the platform's proxy, without a binding in the app's configuration.
  return (
    (deployBinding !== undefined && bindings?.[deployBinding] !== undefined) ||
    (name === 'ai' && bindings?.ai === true)
  );
}

/**
 * The feature that a version of an app needs and this platform has off, or null. Deploys and
 * rollbacks both ask, so a rollback can't bring a feature back.
 */
export function unavailableDeployFeature(
  env: Pick<ApiEnv['Bindings'], 'PLATFORM_CAPABILITIES'>,
  version: DeployedVersionFeatures,
): PlatformCapabilityName | null {
  const capabilities = getPlatformCapabilities(env);
  return (
    PLATFORM_CAPABILITY_NAMES.find(
      (name) => !capabilities[name] && versionUsesFeature(name, version),
    ) ?? null
  );
}

export function capabilityMiddleware(
  capability: keyof PlatformCapabilities,
): MiddlewareHandler<ApiEnv> {
  return async (context, next) => {
    if (!getPlatformCapabilities(context.env)[capability]) {
      return capabilityUnavailable(context, capability);
    }
    await next();
  };
}
