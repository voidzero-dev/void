import type { PlatformInstallationManifest } from '@void/platform';
import { isOlderPlatformVersion } from './client.ts';
import { isPlatformInstallInProgress } from './platform-setup-draft.ts';

export class PlatformNewerThanCliError extends Error {}

/**
 * Fails when the runtime that ships with this CLI is older than the installed one, because the
 * command would downgrade the platform. `command` is the `void platform` command to run again.
 * Preview builds (`0.0.0-…`) say nothing about their age and pass.
 */
export function assertCliNotOlderThanPlatform(
  installed: PlatformInstallationManifest,
  cliVersion: string,
  command: string,
): void {
  const { platformVersion, runtime } = installed;
  if (
    cliVersion.startsWith('0.0.0-') ||
    isOlderPlatformVersion(cliVersion, platformVersion) !== true
  ) {
    return;
  }
  // npm may not have a version that was installed with --runtime, or a prerelease.
  const onNpm = runtime?.source !== 'custom' && !platformVersion.includes('-');
  const platform = isPlatformInstallInProgress(installed)
    ? 'This install was started with'
    : 'This platform runs';
  throw new PlatformNewerThanCliError(
    `platform: ${platform} Void ${platformVersion}, but this CLI is ${cliVersion}. ${
      onNpm
        ? `Run \`${command.replace(/^void/, `npx void@${platformVersion}`)}\`.`
        : "Run the command again with `--runtime` and the path to that version's runtime, or with a newer CLI."
    }`,
  );
}
