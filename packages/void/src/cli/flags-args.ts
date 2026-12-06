import { isFlagshipFlagKey } from '@void/deploy-core';
import type { SubcommandDef } from './subcommand-prompt.ts';

export const flagSubcommands: Array<SubcommandDef> = [
  { name: 'set', arg: '<key> <true|false>', description: 'Set a Boolean flag default' },
];

export type FlagArgs = { key: string; value: boolean };

export function parseFlagArgs(args: Array<string>): FlagArgs {
  const [action, key, value] = args;
  if (
    action !== 'set' ||
    args.length !== 3 ||
    !isFlagshipFlagKey(key) ||
    (value !== 'true' && value !== 'false')
  ) {
    throw new Error(
      'flags: Use `void flags set <key> <true|false>` with a Flagship key of 1–64 letters, digits, underscores or hyphens.',
    );
  }
  return { key, value: value === 'true' };
}
