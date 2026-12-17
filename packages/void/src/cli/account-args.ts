import type { CliInput } from './cli-command.ts';
import { parseCliArgs } from './cli-run.ts';
import { voidCommand } from './commands.ts';

export type AccountArgs =
  | { subcommand: 'login' | 'logout' | 'whoami' | 'token'; everywhere?: boolean }
  | { subcommand: 'link'; connectionId?: string };

export function toAccountArgs(input: CliInput): AccountArgs {
  const subcommand = input.path[1] as AccountArgs['subcommand'];
  if (subcommand === 'link') {
    const connectionId = input.args['connection-id'] as string | undefined;
    if (connectionId !== undefined && !/^[a-z][a-z0-9_-]{0,63}$/.test(connectionId)) {
      throw new Error('account: Usage: void account link [connection-id].');
    }
    return { subcommand, ...(connectionId ? { connectionId } : {}) };
  }
  if (subcommand === 'logout') {
    return { subcommand, everywhere: input.values.everywhere === true };
  }
  return { subcommand };
}

export function parseAccountArgs(args: Array<string>): AccountArgs {
  return toAccountArgs(parseCliArgs(voidCommand, ['account', ...args]));
}
