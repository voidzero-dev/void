import type { CliInput } from './cli-command.ts';
import { parseCliArgs } from './cli-run.ts';
import { voidCommand } from './commands.ts';

export type AuthArgs = {
  subcommand: 'login' | 'logout' | 'status';
  platform?: 'cloudflare' | 'void';
};

export function toAuthArgs(input: CliInput): AuthArgs {
  const platform = input.values.platform as AuthArgs['platform'];
  return {
    subcommand: input.path[1] as AuthArgs['subcommand'],
    ...(platform ? { platform } : {}),
  };
}

export function parseAuthArgs(args: Array<string>): AuthArgs {
  return toAuthArgs(parseCliArgs(voidCommand, ['auth', ...args]));
}
