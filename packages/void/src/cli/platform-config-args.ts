import { PLATFORM_LOGIN_KINDS, parsePlatformLoginId } from '@void/platform';
import type { CliInput } from './cli-command.ts';
import { parseCliArgs } from './cli-run.ts';
import { voidCommand } from './commands.ts';

type PlatformAuthAction =
  | 'list'
  | 'show'
  | 'initialize'
  | 'add'
  | 'configure'
  | 'test'
  | 'enable'
  | 'disable'
  | 'link'
  | 'admission'
  | 'session'
  | 'protection'
  | 'recover';
export type PlatformConfigArgs = Readonly<{
  subcommand: 'config';
  action: PlatformAuthAction | '';
  /** The login method, the kind to add, or the protection action. */
  target: string;
  connection: string;
  installation: string;
  id: string;
  file: string;
  clientSecretEnv: string;
  testId: string;
  /** Session lifetime in seconds, from `--lifetime`. */
  lifetime: number;
  json: boolean;
  plan: boolean;
  yes: boolean;
}>;

/** `void platform config auth [action]`. Without an action, opens interactive configuration. */
export function toPlatformConfigArgs(input: CliInput): PlatformConfigArgs {
  const string = (name: string) => input.values[name] as string | undefined;
  const flag = (name: string) => input.values[name] === true;
  const action = (input.path[3] ?? '') as PlatformAuthAction | '';
  // `protection enable|disable|show` names its action as a command.
  const target =
    action === 'protection' ? input.path[4] : ((input.args.id ?? input.args.kind ?? '') as string);
  if (action === 'add') {
    if (!PLATFORM_LOGIN_KINDS.includes(target as (typeof PLATFORM_LOGIN_KINDS)[number])) {
      throw new Error(`platform: Login kind must be ${PLATFORM_LOGIN_KINDS.join(', ')}.`);
    }
  } else if (target && action !== 'protection') {
    parsePlatformLoginId(target);
  }
  if (flag('plan') && flag('yes')) {
    throw new Error('platform: --plan and --yes cannot be combined.');
  }
  const lifetime = string('lifetime');
  if (action === 'session' && lifetime === undefined) {
    throw new Error('platform: Usage: void platform config auth session --lifetime <duration>.');
  }
  const secretEnv = string('client-secret-env') ?? '';
  if (secretEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(secretEnv)) {
    throw new Error('platform: --client-secret-env requires an environment-variable name.');
  }
  const id = string('id');
  if (id !== undefined) {
    parsePlatformLoginId(id);
  }
  return {
    subcommand: 'config',
    action,
    target,
    connection: string('connection') ?? '',
    installation: string('installation') ?? '',
    id: id ?? '',
    file: string('file') ?? '',
    clientSecretEnv: secretEnv,
    testId: string('test-id') ?? '',
    lifetime: lifetime === undefined ? 0 : parseSessionLifetime(lifetime),
    json: flag('json'),
    plan: flag('plan'),
    yes: flag('yes'),
  };
}

/** Parses the arguments after `void platform config`, starting with `auth`, as `void` would. */
export function parsePlatformConfigArgs(args: ReadonlyArray<string>): PlatformConfigArgs {
  return toPlatformConfigArgs(parseCliArgs(voidCommand, ['platform', 'config', ...args]));
}

const LIFETIME_UNITS = { m: 60, h: 60 * 60, d: 24 * 60 * 60 } as const;

/** `30m`, `12h` or `7d` in seconds; the platform checks the 5 minute to 30 day range. */
export function parseSessionLifetime(value: string): number {
  const match = /^([1-9][0-9]{0,6})([mhd])$/.exec(value);
  if (!match) {
    throw new Error('platform: --lifetime takes minutes, hours or days, such as 30m, 12h or 7d.');
  }
  return Number(match[1]) * LIFETIME_UNITS[match[2] as keyof typeof LIFETIME_UNITS];
}
