import type { CliInput } from './cli-command.ts';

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
