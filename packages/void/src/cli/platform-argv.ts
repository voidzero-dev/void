// Parses `void platform` argument lists for saved plans. It reads only the platform
// commands: platform modules are type-checked by other packages, and the full table reaches
// every command's implementation through its lazy imports.

import { defineCommand } from './cli-command.ts';
import type { CliCommand } from './cli-command.ts';
import { parseCliArgs } from './cli-run.ts';
import { platformCommand } from './commands/platform.ts';
import { toPlatformArgs } from './platform-args.ts';
import type { PlatformArgs } from './platform-args.ts';

const platformRoot: CliCommand = defineCommand({
  description: 'Void',
  subcommands: { platform: platformCommand },
});

/** Parses the arguments after `void platform`, as `void` would. */
export function parsePlatformArgs(args: ReadonlyArray<string>): PlatformArgs {
  return toPlatformArgs(parseCliArgs(platformRoot, ['platform', ...args]));
}
