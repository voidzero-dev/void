import type { CliInput } from './cli-command.ts';
import { parseCliArgs } from './cli-run.ts';
import { voidCommand } from './commands.ts';

export type ConnectArgs = {
  url: string;
  platform: 'cloudflare' | 'void' | null;
  noLogin: boolean;
};

export function toConnectArgs(input: CliInput): ConnectArgs {
  const url = (input.args.url as string | undefined) ?? '';
  const platform = (input.values.platform as ConnectArgs['platform'] | undefined) ?? null;
  const noLogin = input.values['no-login'] === true;
  if (platform === 'cloudflare' && (url || noLogin)) {
    throw new Error('connect: A URL and --no-login are only supported for Void platforms.');
  }
  return { url, platform, noLogin };
}

export function parseConnectArgs(args: Array<string>): ConnectArgs {
  return toConnectArgs(parseCliArgs(voidCommand, ['connect', ...args]));
}
