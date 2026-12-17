import type { CliInput } from './cli-command.ts';
import { parseCliArgs } from './cli-run.ts';
import { voidCommand } from './commands.ts';

export type SecretArgs =
  | { action: 'list'; projectName?: string }
  | { action: 'put'; name: string; value?: string; projectName?: string }
  | { action: 'delete'; name: string; projectName?: string }
  | { action: 'sync'; file: string; projectName?: string; yes?: boolean };

export function toSecretArgs(input: CliInput): SecretArgs {
  const action = input.path[1] as SecretArgs['action'];
  const projectName = input.values.project as string | undefined;
  if (action === 'put') {
    const name = input.args.name as string;
    const eqIndex = name.indexOf('=');
    if (eqIndex === -1) {
      return { action, name, projectName };
    }
    // `void secret put NAME=value`
    const key = name.slice(0, eqIndex);
    const value = name.slice(eqIndex + 1);
    if (!key || !value) {
      throw new Error('secret: Usage: void secret put <name> [--project <name>].');
    }
    return { action, name: key, value, projectName };
  }
  if (action === 'delete') {
    return { action, name: input.args.name as string, projectName };
  }
  if (action === 'sync') {
    return {
      action,
      file: input.args.file as string,
      projectName,
      ...(input.values.yes === true ? { yes: true } : {}),
    };
  }
  return { action, projectName };
}

export function parseSecretArgs(args: Array<string>): SecretArgs {
  return toSecretArgs(parseCliArgs(voidCommand, ['secret', ...args]));
}
