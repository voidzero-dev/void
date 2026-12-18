// Parse a command's arguments as `void` would and convert them the way its `run` does, so a
// test reads the result a runner receives. Production code reaches the converters through the
// command table instead.

import { toAccountArgs } from '../../src/cli/account-args.ts';
import type { AccountArgs } from '../../src/cli/account-args.ts';
import { toAuthArgs } from '../../src/cli/auth-args.ts';
import type { AuthArgs } from '../../src/cli/auth-args.ts';
import { toBuildArgs } from '../../src/cli/build-args.ts';
import type { BuildArgs } from '../../src/cli/build-args.ts';
import { parseCliArgs } from '../../src/cli/cli-run.ts';
import { voidCommand } from '../../src/cli/commands.ts';
import { toConnectArgs } from '../../src/cli/connect-args.ts';
import type { ConnectArgs } from '../../src/cli/connect-args.ts';
import { toDomainArgs } from '../../src/cli/domain-args.ts';
import type { DomainArgs } from '../../src/cli/domain-args.ts';
import { toEmailArgs } from '../../src/cli/email-args.ts';
import type { EmailArgs } from '../../src/cli/email-args.ts';
import { toFlagArgs } from '../../src/cli/flags-args.ts';
import type { FlagArgs } from '../../src/cli/flags-args.ts';
import { toGenArgs } from '../../src/cli/gen-args.ts';
import type { GenArgs } from '../../src/cli/gen-args.ts';
import { toGithubArgs } from '../../src/cli/github-args.ts';
import type { GithubArgs } from '../../src/cli/github-args.ts';
import { toInitArgs } from '../../src/cli/init.ts';
import type { InitArgs } from '../../src/cli/init.ts';
import { toOperatorArgs } from '../../src/cli/operator-args.ts';
import type { OperatorArgs } from '../../src/cli/operator-args.ts';
import { toPlatformConfigArgs } from '../../src/cli/platform-config-args.ts';
import type { PlatformConfigArgs } from '../../src/cli/platform-config-args.ts';
import { toPlatformPlansArgs } from '../../src/cli/platform-plans-args.ts';
import type { PlatformPlansArgs } from '../../src/cli/platform-plans-args.ts';
import { toProjectArgs } from '../../src/cli/project-args.ts';
import type { ProjectArgs } from '../../src/cli/project-args.ts';
import { toSecretArgs } from '../../src/cli/secret-args.ts';
import type { SecretArgs } from '../../src/cli/secret-args.ts';

export function parseAccountArgs(args: ReadonlyArray<string>): AccountArgs {
  return toAccountArgs(parseCliArgs(voidCommand, ['account', ...args]));
}

export function parseAuthArgs(args: ReadonlyArray<string>): AuthArgs {
  return toAuthArgs(parseCliArgs(voidCommand, ['auth', ...args]));
}

export function parseBuildArgs(args: ReadonlyArray<string>): BuildArgs {
  return toBuildArgs(parseCliArgs(voidCommand, ['build', ...args]));
}

export function parseConnectArgs(args: ReadonlyArray<string>): ConnectArgs {
  return toConnectArgs(parseCliArgs(voidCommand, ['connect', ...args]));
}

export function parseDomainArgs(args: ReadonlyArray<string>): DomainArgs {
  return toDomainArgs(parseCliArgs(voidCommand, ['domain', ...args]));
}

export function parseEmailArgs(args: ReadonlyArray<string>): EmailArgs {
  return toEmailArgs(parseCliArgs(voidCommand, ['email', ...args]));
}

export function parseFlagArgs(args: ReadonlyArray<string>): FlagArgs {
  return toFlagArgs(parseCliArgs(voidCommand, ['flags', ...args]));
}

export function parseGenArgs(args: ReadonlyArray<string>): GenArgs {
  return toGenArgs(parseCliArgs(voidCommand, ['gen', ...args]));
}

export function parseGithubArgs(args: ReadonlyArray<string>): GithubArgs {
  return toGithubArgs(parseCliArgs(voidCommand, ['github', ...args]));
}

export function parseInitArgs(args: ReadonlyArray<string>): InitArgs {
  return toInitArgs(parseCliArgs(voidCommand, ['init', ...args]));
}

export function parseProjectArgs(args: ReadonlyArray<string>): ProjectArgs {
  return toProjectArgs(parseCliArgs(voidCommand, ['project', ...args]));
}

export function parseSecretArgs(args: ReadonlyArray<string>): SecretArgs {
  return toSecretArgs(parseCliArgs(voidCommand, ['secret', ...args]));
}

/** The arguments after `void platform config`, starting with `auth`. */
export function parsePlatformConfigArgs(args: ReadonlyArray<string>): PlatformConfigArgs {
  return toPlatformConfigArgs(parseCliArgs(voidCommand, ['platform', 'config', ...args]));
}

/** The arguments after `void platform config`, starting with `plans`. */
export function parsePlatformPlansArgs(args: ReadonlyArray<string>): PlatformPlansArgs {
  return toPlatformPlansArgs(parseCliArgs(voidCommand, ['platform', 'config', ...args]));
}

/** `void platform <group> <command> ...`, from the arguments after `platform`. */
export function parseOperatorArgs(args: ReadonlyArray<string>): OperatorArgs {
  return toOperatorArgs(parseCliArgs(voidCommand, ['platform', ...args]));
}
