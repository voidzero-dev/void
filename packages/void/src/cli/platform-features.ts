import {
  isPlatformLoginCapability,
  PLATFORM_CAPABILITY_NAMES,
  PLATFORM_FEATURES,
  PLATFORM_FLAG_FEATURES,
  unsupportedPlatformRuntimeRequirement,
} from '@void/platform';
import type {
  PlatformCapabilities,
  PlatformCapabilityName,
  PlatformDeploymentManifest,
  PlatformDiscoveryDocument,
  PlatformFeatureCommand,
} from '@void/platform';
import type { PlatformRuntimeProtocol } from '@void/platform/installer';
import type { CliInput } from './cli-command.ts';

/** Capabilities the operator asked to turn on with their CLI flags. Omitted keeps the saved value. */
export type PlatformFeatureRequests = Readonly<Partial<Record<PlatformCapabilityName, true>>>;

/** The features whose flags are set on a `void platform` command. */
export function platformFeatureArgs({ values }: Pick<CliInput, 'values'>): PlatformFeatureRequests {
  return Object.fromEntries(
    PLATFORM_FLAG_FEATURES.filter(({ flag }) => values[flag.name.slice(2)] === true).map(
      ({ capability }) => [capability, true],
    ),
  );
}

/** The feature flags set on parsed arguments, read through `PLATFORM_FEATURES`. */
export function requestedPlatformFeatures(
  args: Readonly<Partial<Record<PlatformCapabilityName, unknown>>>,
): PlatformFeatureRequests {
  const requests: Partial<Record<PlatformCapabilityName, true>> = {};
  for (const { capability } of PLATFORM_FLAG_FEATURES) {
    if (args[capability]) {
      requests[capability] = true;
    }
  }
  return requests;
}

/** The flags that repeat `requests` for `command`, in table order, for a printed resume command. */
export function platformFeatureFlagArguments(
  requests: PlatformFeatureRequests | undefined,
  command: PlatformFeatureCommand,
): Array<string> {
  const flags: Array<string> = [];
  for (const { capability, flag } of PLATFORM_FLAG_FEATURES) {
    if (requests?.[capability] && flag.commands.includes(command)) {
      flags.push(flag.name);
    }
  }
  return flags;
}

/** Capabilities `next` turns on that `previous` had off, in table order. */
export function enabledPlatformCapabilities(
  previous: PlatformCapabilities,
  next: PlatformCapabilities,
): Array<PlatformCapabilityName> {
  return PLATFORM_CAPABILITY_NAMES.filter((name) => next[name] === true && previous[name] !== true);
}

/** An optional feature of a platform; `enabled` is `null` when the platform is older than it. */
export type PlatformFeatureState = Readonly<{
  name: PlatformCapabilityName;
  title: string;
  enabled: boolean | null;
}>;

/** Every optional feature, in table order. Sign-in methods are left out: discovery names those. */
export function platformFeatureStates(
  discovery: PlatformDiscoveryDocument,
): Array<PlatformFeatureState> {
  return PLATFORM_CAPABILITY_NAMES.filter((name) => !isPlatformLoginCapability(name)).map(
    (name) => ({
      name,
      title: PLATFORM_FEATURES[name].title,
      enabled: discovery.unreportedCapabilities?.includes(name)
        ? null
        : discovery.capabilities[name] === true,
    }),
  );
}

/** Refuses a runtime that lacks a protocol an enabled feature or setting of `deployment` needs. */
export function assertPlatformRuntimeSupportsDeployment(
  deployment: PlatformDeploymentManifest,
  runtime: Readonly<Partial<Record<PlatformRuntimeProtocol, 1>>>,
): void {
  const unsupported = unsupportedPlatformRuntimeRequirement(deployment, runtime);
  if (unsupported) {
    throw new Error(`platform: ${unsupported.unsupported}`);
  }
}

/** Refuses a rollback target that lacks a protocol the installed `deployment` needs there. */
export function assertRollbackTargetSupportsDeployment(
  deployment: PlatformDeploymentManifest,
  target: Readonly<Partial<Record<PlatformRuntimeProtocol, 1>>>,
): void {
  const unsupported = unsupportedPlatformRuntimeRequirement(deployment, target, true);
  if (unsupported) {
    throw new Error(`platform: ${unsupported.rollback ?? unsupported.unsupported}`);
  }
}
