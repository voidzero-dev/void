import { PLATFORM_LOGIN_KINDS, parsePlatformLoginId } from '@void/platform';

const PLATFORM_AUTH_ACTIONS = [
  'list',
  'show',
  'initialize',
  'add',
  'configure',
  'test',
  'enable',
  'disable',
  'link',
  'admission',
  'session',
  'protection',
  'recover',
] as const;
type PlatformAuthAction = (typeof PLATFORM_AUTH_ACTIONS)[number];
export type PlatformConfigArgs = Readonly<{
  subcommand: 'config';
  action: PlatformAuthAction | '';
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

export function parsePlatformConfigArgs(args: ReadonlyArray<string>): PlatformConfigArgs {
  if (args.length && args[0] !== 'auth') {
    throw new Error('platform: Usage: void platform config auth [command] [options].');
  }
  const { positional, flags, values } = parseConfigFlags(args, 'auth', [
    'connection',
    'installation',
    'id',
    'file',
    'client-secret-env',
    'test-id',
    'lifetime',
  ]);
  const [action = '', target = '', ...extra] = positional;
  if (extra.length || (action && !PLATFORM_AUTH_ACTIONS.includes(action as PlatformAuthAction))) {
    throw new Error(
      `platform: Usage: void platform config auth <${PLATFORM_AUTH_ACTIONS.join('|')}>.`,
    );
  }
  const needsTarget =
    action &&
    action !== 'list' &&
    action !== 'initialize' &&
    action !== 'admission' &&
    action !== 'session';
  if ((needsTarget && !target) || (!needsTarget && target)) {
    throw new Error(
      `platform: ${action || 'config auth'} ${needsTarget ? 'requires a method' : 'does not accept a method'}.`,
    );
  }
  if (action === 'add') {
    if (!PLATFORM_LOGIN_KINDS.includes(target as (typeof PLATFORM_LOGIN_KINDS)[number])) {
      throw new Error(`platform: Login kind must be ${PLATFORM_LOGIN_KINDS.join(', ')}.`);
    }
  } else if (action === 'protection') {
    if (!['enable', 'disable', 'show'].includes(target)) {
      throw new Error(
        'platform: Usage: void platform config auth protection <enable|disable|show>.',
      );
    }
  } else if (target) {
    parsePlatformLoginId(target);
  }
  if (flags.has('plan') && flags.has('yes')) {
    throw new Error('platform: --plan and --yes cannot be combined.');
  }
  if (
    (!action || action === 'list' || action === 'show') &&
    (flags.has('plan') || flags.has('yes'))
  ) {
    throw new Error('platform: Select a configuration change before using --plan or --yes.');
  }
  if (values.has('id') && action !== 'add') {
    throw new Error('platform: --id is only valid when adding a login method.');
  }
  if (values.has('installation') && action !== 'recover' && action !== 'protection') {
    throw new Error('platform: --installation is only valid for recovery or platform protection.');
  }
  if (
    (values.has('file') &&
      !['add', 'configure', 'admission', 'recover', 'protection'].includes(action)) ||
    (values.has('client-secret-env') && !['add', 'configure', 'recover'].includes(action))
  ) {
    throw new Error(
      'platform: --file is valid for add, configure, admission, recover, or protection; --client-secret-env is valid for add, configure, or recover.',
    );
  }
  if (values.has('lifetime') !== (action === 'session')) {
    throw new Error('platform: Usage: void platform config auth session --lifetime <duration>.');
  }
  if (values.has('test-id') && action !== 'enable' && action !== 'link') {
    throw new Error('platform: --test-id is only valid for enable or link.');
  }
  const secretEnv = values.get('client-secret-env') ?? '';
  if (secretEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(secretEnv)) {
    throw new Error('platform: --client-secret-env requires an environment-variable name.');
  }
  if (values.has('id')) {
    parsePlatformLoginId(values.get('id'));
  }
  return {
    subcommand: 'config',
    action: action as PlatformAuthAction | '',
    target,
    connection: values.get('connection') ?? '',
    installation: values.get('installation') ?? '',
    id: values.get('id') ?? '',
    file: values.get('file') ?? '',
    clientSecretEnv: secretEnv,
    testId: values.get('test-id') ?? '',
    lifetime: values.has('lifetime') ? parseSessionLifetime(values.get('lifetime') ?? '') : 0,
    json: flags.has('json'),
    plan: flags.has('plan'),
    yes: flags.has('yes'),
  };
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

type ConfigFlags = {
  positional: Array<string>;
  flags: Set<string>;
  values: Map<string, string>;
};

/** Parses `config <group>` flags: --json, --plan, --yes, and the given value flags. */
export function parseConfigFlags(
  args: ReadonlyArray<string>,
  group: 'auth' | 'plans',
  valueFlags: ReadonlyArray<string>,
): ConfigFlags {
  const positional: Array<string> = [];
  const flags = new Set<string>();
  const values = new Map<string, string>();
  for (let index = 1; index < args.length; index++) {
    const arg = args[index];
    if (!arg.startsWith('-')) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (
      !arg.startsWith('--') ||
      (!['json', 'plan', 'yes'].includes(name) && !valueFlags.includes(name))
    ) {
      throw new Error(`platform: Unknown config ${group} flag ${arg}.`);
    }
    if (flags.has(name) || values.has(name)) {
      throw new Error(`platform: Duplicate flag ${arg}.`);
    }
    if (!valueFlags.includes(name)) {
      flags.add(name);
      continue;
    }
    const value = args[++index];
    if (!value || value.startsWith('-')) {
      throw new Error(`platform: ${arg} requires a value.`);
    }
    values.set(name, value);
  }
  return { positional, flags, values };
}
