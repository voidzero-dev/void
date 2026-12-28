import type { PlatformInstallationManifest, PlatformProtocolLevels } from '@void/platform';
import type { PlatformRuntimeManifest } from '@void/platform/installer';

export function platformProtocolLevels(runtime: PlatformRuntimeManifest): PlatformProtocolLevels {
  return {
    authentication: runtime.authenticationProtocolVersion ?? 0,
    usage: runtime.usageProtocolVersion,
    sandboxDrain: runtime.safetyProtocols.sandboxDrain,
    headerStrip: runtime.safetyProtocols.headerStrip,
  };
}

/**
 * The protocols that stop one runtime from replacing another: the installation already relies on
 * a level that the replacement does not have. The installation relies on the higher of its
 * checkpoint and its runtime. An admin CLI from before a protocol field drops the field when it
 * rewrites the checkpoint, so the checkpoint alone can understate the level.
 */
export function unsupportedPlatformProtocols(
  installation: PlatformInstallationManifest,
  installed: PlatformProtocolLevels,
  replacement: PlatformProtocolLevels,
): ReadonlySet<keyof PlatformProtocolLevels> {
  const required: PlatformProtocolLevels = {
    authentication: Math.max(
      installed.authentication,
      installation.deployment.authentication.configurable ? 1 : 0,
    ),
    usage: Math.max(installed.usage, installation.usageProtocolVersion),
    sandboxDrain: Math.max(installed.sandboxDrain, installation.safetyProtocols.sandboxDrain),
    headerStrip: Math.max(installed.headerStrip, installation.safetyProtocols.headerStrip),
  };
  const unsupported = new Set<keyof PlatformProtocolLevels>();
  if (replacement.authentication < required.authentication) {
    unsupported.add('authentication');
  }
  // Transferred projects need level 2. Levels 0 and 1 can replace each other.
  if (required.usage >= 2 && replacement.usage < 2) {
    unsupported.add('usage');
  }
  if (replacement.sandboxDrain < required.sandboxDrain) {
    unsupported.add('sandboxDrain');
  }
  if (replacement.headerStrip < required.headerStrip) {
    unsupported.add('headerStrip');
  }
  return unsupported;
}
