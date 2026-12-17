import { parsePlatformPlanId } from '@void/platform/plans';
import { parsePlanSecurityCapInput } from '@void/platform/security-policy';
import type { CliInput } from './cli-command.ts';
import { parseCliArgs } from './cli-run.ts';
import { voidCommand } from './commands.ts';

type PlatformPlanAction =
  | 'show'
  | 'add'
  | 'set'
  | 'reset'
  | 'archive'
  | 'restore'
  | 'remove'
  | 'default'
  | 'sync';
export type PlatformPlansArgs = Readonly<{
  subcommand: 'config';
  configGroup: 'plans';
  action: PlatformPlanAction | '';
  target: string;
  connection: string;
  file: string;
  name: string;
  copy: string;
  replacement: string;
  /** `--security-cap`: a USD amount, `none` or `inherit`; `undefined` keeps the plan's cap. */
  securityCap: number | 'none' | 'inherit' | undefined;
  json: boolean;
  plan: boolean;
  yes: boolean;
}>;

/** `void platform config plans [action]`. Without an action, opens interactive configuration. */
export function toPlatformPlansArgs(input: CliInput): PlatformPlansArgs {
  const string = (name: string) => input.values[name] as string | undefined;
  const flag = (name: string) => input.values[name] === true;
  const target = (input.args.id as string | undefined) ?? '';
  for (const id of [target, string('copy'), string('replacement')]) {
    if (id) {
      parsePlatformPlanId(id);
    }
  }
  if (flag('plan') && flag('yes')) {
    throw new Error('platform: --plan and --yes cannot be combined.');
  }
  return {
    subcommand: 'config',
    configGroup: 'plans',
    action: (input.path[3] ?? '') as PlatformPlanAction | '',
    target,
    connection: string('connection') ?? '',
    file: string('file') ?? '',
    name: string('name') ?? '',
    copy: string('copy') ?? '',
    replacement: string('replacement') ?? '',
    securityCap: parseSecurityCapFlag(string('security-cap')),
    json: flag('json'),
    plan: flag('plan'),
    yes: flag('yes'),
  };
}

/** Parses the arguments after `void platform config`, starting with `plans`, as `void` would. */
export function parsePlatformPlansArgs(args: ReadonlyArray<string>): PlatformPlansArgs {
  return toPlatformPlansArgs(parseCliArgs(voidCommand, ['platform', 'config', ...args]));
}

/** `--security-cap 50`, `--security-cap 12.50`, `none` (no cap) or `inherit` (policy default). */
function parseSecurityCapFlag(value: string | undefined): number | 'none' | 'inherit' | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === 'none' || value === 'inherit') {
    return value;
  }
  const usd = value.trim() === '' ? Number.NaN : Number(value);
  try {
    parsePlanSecurityCapInput(usd);
  } catch {
    throw new Error(
      'platform: --security-cap must be a USD amount with at most two decimals (for example 50 or 12.50), none, or inherit.',
    );
  }
  return usd;
}
