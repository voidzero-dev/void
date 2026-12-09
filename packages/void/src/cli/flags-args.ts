import { isFlagshipFlagKey, isFlagshipValue } from '@void/deploy-core';
import type { FlagshipValue } from '@void/deploy-core';
import type { SubcommandDef } from './subcommand-prompt.ts';

export const flagSubcommands: Array<SubcommandDef> = [
  {
    name: 'set',
    arg: '<key> <value>',
    description: 'Set a feature flag default',
    flags: [
      {
        name: '--replace-definition',
        description:
          'Allow adding a variation by replacing the full flag, including its targeting rules',
      },
    ],
  },
];

export type FlagArgs = { key: string; value: FlagshipValue; replaceDefinition?: boolean };

export function splitFlagPromptArgs(input: string): Array<string> {
  const match = /^(\S+)\s+(\S.*)$/s.exec(input.trimStart());
  return match ? [match[1], match[2]] : [input.trim()];
}

export function parseFlagArgs(args: Array<string>): FlagArgs {
  const [action, key, input] = args;
  const replaceDefinition = args.length === 4 && args[3] === '--replace-definition';
  if (action !== 'set' || (args.length !== 3 && !replaceDefinition) || !isFlagshipFlagKey(key)) {
    throw new Error(
      'flags: Use `void flags set <key> <value> [--replace-definition]` with a flag key of 1–64 letters, digits, underscores or hyphens.',
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    if (/^[{"[]/.test(input.trimStart())) {
      throw new Error('flags: Expected a valid JSON flag value.');
    }
    value = input;
  }
  if (!isFlagshipValue(value)) {
    throw new Error('flags: Expected a boolean, string, finite number, JSON object, or array.');
  }
  return { key, value, ...(replaceDefinition && { replaceDefinition }) };
}
