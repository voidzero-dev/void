import { isFlagKey, isFlagValue } from '@void/deploy-core';
import type { FlagValue } from '@void/deploy-core';
import type { CliInput } from './cli-command.ts';
import { parseCliArgs } from './cli-run.ts';
import { voidCommand } from './commands.ts';

export type FlagArgs = { key: string; value: FlagValue; replaceDefinition?: boolean };

export function toFlagArgs(input: CliInput): FlagArgs {
  const key = input.args.key as string;
  const text = input.args.value as string;
  if (!isFlagKey(key)) {
    throw new Error('flags: A flag key is 1–64 letters, digits, underscores or hyphens.');
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    if (/^[{"[]/.test(text.trimStart())) {
      throw new Error('flags: Expected a valid JSON flag value.');
    }
    value = text;
  }
  if (!isFlagValue(value)) {
    throw new Error('flags: Expected a boolean, string, finite number, JSON object, or array.');
  }
  return {
    key,
    value,
    ...(input.values['replace-definition'] === true && { replaceDefinition: true }),
  };
}

export function parseFlagArgs(args: Array<string>): FlagArgs {
  return toFlagArgs(parseCliArgs(voidCommand, ['flags', ...args]));
}
