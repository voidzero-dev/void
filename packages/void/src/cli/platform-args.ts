import {
  normalizeApplicationDomain,
  normalizePlatformDashboardUrl,
  parsePlatformOutboundDenyEntry,
  PLATFORM_LOGIN_KINDS,
} from '@void/platform';
import type { PlatformLoginKind, PlatformAppAccess } from '@void/platform';
import type { CliInput } from './cli-command.ts';
import { getErrorMessage } from './output.ts';
import { toPlatformConfigArgs } from './platform-config-args.ts';
import type { PlatformConfigArgs } from './platform-config-args.ts';
import { platformFeatureArgs } from './platform-features.ts';
import type { PlatformFeatureRequests } from './platform-features.ts';
import { toPlatformPlansArgs } from './platform-plans-args.ts';
import type { PlatformPlansArgs } from './platform-plans-args.ts';
import { parsePlatformStorageLocation } from './platform-storage.ts';
import type { PlatformStorageLocation } from './platform-storage.ts';

export type PlatformArgs =
  | PlatformConfigArgs
  | PlatformPlansArgs
  | { subcommand: 'list' }
  | { subcommand: 'use'; selector: string }
  | { subcommand: 'status'; selector: string; check: boolean; json: boolean }
  | { subcommand: 'discover'; account: string; selector: string }
  | {
      subcommand: 'domain';
      domain: string;
      selector: string;
      zone: string;
      dedicatedZone: boolean;
      plan: boolean;
      yes: boolean;
    }
  | (PlatformFeatureRequests & {
      subcommand: 'install';
      givenOptions: GivenOptions;
      authConfig?: string;
      loginMethods?: Array<PlatformLoginKind>;
      accessProtection?: boolean;
      appAccess?: PlatformAppAccess;
      hyperdrive?: string;
      noControlPlaneDomain?: true;
      dedicatedZoneSpecified?: true;
      account: string;
      applicationDomain: string;
      controlPlaneDomain: string;
      dashboardUrl?: string;
      dedicatedZone: boolean;
      displayName: string;
      name: string;
      plan: boolean;
      resume: boolean;
      runtime: string;
      yes: boolean;
      zone: string;
      workersDev?: boolean;
      /** Omitted keeps the recorded value; `full` clears it. */
      runtimeLogs?: PlatformRuntimeLogsChoice;
      storageLocation?: PlatformStorageLocation;
    })
  | (PlatformFeatureRequests & {
      subcommand: 'upgrade' | 'repair' | 'disable' | 'enable';
      givenOptions: GivenOptions;
      /** repair only: replaces the login settings while first administrator setup is pending. */
      authConfig?: string;
      controlPlaneDomain?: string;
      dashboardUrl?: string;
      /** upgrade only: omitted keeps the recorded value; `full` clears it. */
      runtimeLogs?: PlatformRuntimeLogsChoice;
      /** Upgrade only. Omit the file to retain the approved binding targets. */
      bindings?: string;
      /** upgrade only: omitted keeps the recorded outbound network policy. */
      outbound?: 'on' | 'off';
      /** upgrade only: replaces the operator's outbound deny list and turns the policy on. */
      outboundDeny?: ReadonlyArray<string>;
      storageLocation?: PlatformStorageLocation;
      selector: string;
      plan: boolean;
      runtime: string;
      yes: boolean;
    })
  | {
      subcommand: 'rollback';
      givenOptions: GivenOptions;
      selector: string;
      plan: boolean;
      runtime: string;
      fromRuntime: string;
      yes: boolean;
    }
  | {
      subcommand: 'uninstall';
      selector: string;
      plan: boolean;
      purgeData: boolean;
      /** Delete every resource the installation created; implies purgeData. */
      purgeResources: boolean;
      yes: boolean;
    };

/**
 * Every option as it was typed. Printed commands repeat these, so they can't leave one out. None
 * of them takes a secret: those come from environment variables and prompts.
 */
type GivenOptions = CliInput['values'];
type PlatformRuntimeLogsChoice = 'full' | 'minimal';
type InstalledLifecycleSubcommand = 'upgrade' | 'repair' | 'disable' | 'enable';

function parseOutboundDeny(value: string): ReadonlyArray<string> {
  try {
    return value
      .split(',')
      .flatMap((entry) => (entry.trim() ? [parsePlatformOutboundDenyEntry(entry)] : []));
  } catch (error) {
    throw new Error(`platform: ${getErrorMessage(error)}`, { cause: error });
  }
}

/** The parsed `void platform` command a runner receives. Operator groups have their own. */
export function toPlatformArgs(input: CliInput): PlatformArgs {
  const string = (name: string) => input.values[name] as string | undefined;
  const flag = (name: string) => input.values[name] === true;
  const selector = (input.args.id as string | undefined) ?? '';
  const subcommand = input.path[1];
  switch (subcommand) {
    case 'config':
      return input.path[2] === 'plans' ? toPlatformPlansArgs(input) : toPlatformConfigArgs(input);
    case 'list':
      return { subcommand };
    case 'use':
      return { subcommand, selector };
    case 'status':
      if (flag('check') && flag('json')) {
        throw new Error('platform: Use either --check or --json.');
      }
      return { subcommand, selector, check: flag('check'), json: flag('json') };
    case 'discover':
      return {
        subcommand,
        account: string('account') ?? '',
        selector: string('installation') ?? '',
      };
    case 'domain': {
      if (flag('plan') && flag('yes')) {
        throw new Error('platform: Use either --plan or --yes.');
      }
      return {
        subcommand,
        domain: (input.args.domain as string | undefined) ?? '',
        selector: string('installation') ?? '',
        zone: string('zone') ?? '',
        dedicatedZone: flag('dedicated-zone'),
        plan: flag('plan'),
        yes: flag('yes'),
      };
    }
    case 'install':
      return toPlatformInstallArgs(input);
    case 'rollback': {
      const runtime = string('runtime');
      if (!runtime) {
        throw new Error('platform: rollback requires --runtime <earlier-runtime-directory>.');
      }
      return {
        subcommand,
        givenOptions: input.values,
        selector,
        plan: flag('plan'),
        runtime,
        fromRuntime: string('from-runtime') ?? '',
        yes: flag('yes'),
      };
    }
    case 'uninstall':
      // --keep-zone is deprecated and accepted without effect: uninstall always keeps zones.
      return {
        subcommand,
        selector,
        plan: flag('plan'),
        purgeData: flag('purge-data') || flag('purge-resources'),
        purgeResources: flag('purge-resources'),
        yes: flag('yes'),
      };
    case 'upgrade':
    case 'repair':
    case 'disable':
    case 'enable':
      return toInstalledLifecycleArgs(subcommand, input);
    default:
      // Operator groups reach their own converter from the table, never this one.
      throw new Error(`platform: Unknown command '${input.path.join(' ')}'.`);
  }
}

/** upgrade, repair, disable, enable: each command's table entry admits only its own options. */
function toInstalledLifecycleArgs(
  subcommand: InstalledLifecycleSubcommand,
  input: CliInput,
): PlatformArgs {
  const string = (name: string) => input.values[name] as string | undefined;
  const flag = (name: string) => input.values[name] === true;
  const selector = (input.args.id as string | undefined) ?? '';
  const bindings = string('bindings');
  const outbound = string('outbound') as 'on' | 'off' | undefined;
  const outboundDenyInput = string('outbound-deny');
  // An empty list clears the operator's entries; the platform's own hostnames stay denied.
  const outboundDeny =
    outboundDenyInput === undefined ? undefined : parseOutboundDeny(outboundDenyInput);
  if (outbound === 'off' && outboundDeny !== undefined) {
    throw new Error('platform: --outbound-deny cannot be combined with --outbound off.');
  }
  const authConfig = string('auth-config');
  const controlPlaneDomain = string('control-plane-domain');
  const dashboardUrl = string('dashboard-url');
  const runtimeLogs = string('runtime-logs') as PlatformRuntimeLogsChoice | undefined;
  const storageLocation = string('storage-location');
  return {
    subcommand,
    givenOptions: input.values,
    selector,
    plan: flag('plan'),
    runtime: string('runtime') ?? '',
    yes: flag('yes'),
    ...(authConfig !== undefined ? { authConfig } : {}),
    ...(controlPlaneDomain !== undefined
      ? { controlPlaneDomain: normalizeApplicationDomain(controlPlaneDomain) }
      : {}),
    ...(dashboardUrl !== undefined
      ? { dashboardUrl: normalizePlatformDashboardUrl(dashboardUrl) }
      : {}),
    ...platformFeatureArgs(input),
    ...(runtimeLogs !== undefined ? { runtimeLogs } : {}),
    ...(bindings !== undefined ? { bindings } : {}),
    ...(outbound !== undefined ? { outbound } : {}),
    ...(outboundDeny !== undefined ? { outboundDeny } : {}),
    ...(storageLocation !== undefined
      ? { storageLocation: parsePlatformStorageLocation(storageLocation) }
      : {}),
  };
}

function toPlatformInstallArgs(input: CliInput): Extract<PlatformArgs, { subcommand: 'install' }> {
  const string = (name: string) => input.values[name] as string | undefined;
  const flag = (name: string) => input.values[name] === true;
  const workersDev = flag('workers-dev');
  const dedicatedZone = flag('dedicated-zone');
  const noDedicatedZone = flag('no-dedicated-zone');
  const noControlPlaneDomain = flag('no-control-plane-domain');
  const customDomains = flag('custom-domains');
  if (flag('access-protection') && flag('no-access-protection')) {
    throw new Error('platform: Choose either --access-protection or --no-access-protection.');
  }
  const accessProtection = flag('access-protection')
    ? true
    : flag('no-access-protection')
      ? false
      : undefined;
  if (noControlPlaneDomain && string('control-plane-domain') !== undefined) {
    throw new Error('platform: Choose either --control-plane-domain or --no-control-plane-domain.');
  }
  if (noDedicatedZone && dedicatedZone) {
    throw new Error('platform: Choose either --dedicated-zone or --no-dedicated-zone.');
  }
  const authConfig = string('auth-config');
  if (
    authConfig !== undefined &&
    (string('login-methods') !== undefined || accessProtection !== undefined)
  ) {
    throw new Error(
      'platform: --auth-config cannot be combined with login or Access protection options.',
    );
  }
  const appAccess = string('app-access') as PlatformAppAccess | undefined;
  const runtimeLogs = string('runtime-logs') as PlatformRuntimeLogsChoice | undefined;
  const storageLocationInput = string('storage-location');
  const storageLocation =
    storageLocationInput === undefined
      ? undefined
      : parsePlatformStorageLocation(storageLocationInput);
  const hyperdrive = string('hyperdrive');
  const dashboardUrl = string('dashboard-url');
  const loginMethods = string('login-methods')?.split(',');
  if (
    loginMethods &&
    loginMethods.some((method) => !PLATFORM_LOGIN_KINDS.includes(method as PlatformLoginKind))
  ) {
    throw new Error(
      'platform: --login-methods accepts github, google, oidc, and cloudflare-access.',
    );
  }
  if (
    workersDev &&
    (string('application-domain') !== undefined || string('zone') !== undefined || dedicatedZone)
  ) {
    throw new Error(
      'platform: --workers-dev cannot be combined with a domain, zone, or --dedicated-zone.',
    );
  }
  if (customDomains && (workersDev || noDedicatedZone)) {
    throw new Error(
      'platform: --custom-domains needs a dedicated application zone; it cannot be combined with --workers-dev or --no-dedicated-zone.',
    );
  }
  return {
    subcommand: 'install',
    givenOptions: input.values,
    ...(noControlPlaneDomain ? { noControlPlaneDomain: true as const } : {}),
    ...(noDedicatedZone ? { dedicatedZoneSpecified: true as const } : {}),
    ...platformFeatureArgs(input),
    ...(hyperdrive !== undefined ? { hyperdrive } : {}),
    ...(loginMethods
      ? { loginMethods: [...new Set(loginMethods)] as Array<PlatformLoginKind> }
      : {}),
    ...(accessProtection !== undefined ? { accessProtection } : {}),
    ...(appAccess !== undefined ? { appAccess } : {}),
    ...(workersDev ? { workersDev: true } : {}),
    ...(runtimeLogs !== undefined ? { runtimeLogs } : {}),
    ...(storageLocation !== undefined ? { storageLocation } : {}),
    ...(authConfig !== undefined ? { authConfig } : {}),
    account: string('account') ?? '',
    applicationDomain: string('application-domain') ?? '',
    controlPlaneDomain: string('control-plane-domain') ?? '',
    ...(dashboardUrl !== undefined
      ? { dashboardUrl: normalizePlatformDashboardUrl(dashboardUrl) }
      : {}),
    dedicatedZone,
    displayName: string('display-name') ?? '',
    name: string('name') ?? '',
    plan: flag('plan'),
    resume: flag('resume'),
    runtime: string('runtime') ?? '',
    yes: flag('yes'),
    zone: string('zone') ?? '',
  };
}
