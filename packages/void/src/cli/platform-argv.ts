// Parses `void platform` argument lists for saved plans and tests. It reads only the platform
// commands: platform modules are type-checked by other packages, and the full table reaches
// every command's implementation through its lazy imports.

import { defineCommand } from './cli-command.ts';
import type { CliCommand } from './cli-command.ts';
import { parseCliArgs } from './cli-run.ts';
import { platformCommand } from './commands/platform.ts';
import { toOperatorArgs } from './operator-args.ts';
import type { OperatorArgs } from './operator-args.ts';
import { toPlatformArgs } from './platform-args.ts';
import type { PlatformArgs } from './platform-args.ts';
import { toPlatformConfigArgs } from './platform-config-args.ts';
import type { PlatformConfigArgs } from './platform-config-args.ts';
import { toPlatformPlansArgs } from './platform-plans-args.ts';
import type { PlatformPlansArgs } from './platform-plans-args.ts';

const platformRoot: CliCommand = defineCommand({
  description: 'Void',
  subcommands: { platform: platformCommand },
});

/** Parses the arguments after `void platform`, as `void` would. */
export function parsePlatformArgs(args: ReadonlyArray<string>): PlatformArgs {
  return toPlatformArgs(parseCliArgs(platformRoot, ['platform', ...args]));
}

/** Parses the arguments after `void platform config`, starting with `auth`, as `void` would. */
export function parsePlatformConfigArgs(args: ReadonlyArray<string>): PlatformConfigArgs {
  return toPlatformConfigArgs(parseCliArgs(platformRoot, ['platform', 'config', ...args]));
}

/** Parses the arguments after `void platform config`, starting with `plans`, as `void` would. */
export function parsePlatformPlansArgs(args: ReadonlyArray<string>): PlatformPlansArgs {
  return toPlatformPlansArgs(parseCliArgs(platformRoot, ['platform', 'config', ...args]));
}

/** Parses `void platform <group> <command> ...` from the arguments after `platform`. */
export function parseOperatorArgs(args: ReadonlyArray<string>): OperatorArgs {
  return toOperatorArgs(parseCliArgs(platformRoot, ['platform', ...args]));
}
