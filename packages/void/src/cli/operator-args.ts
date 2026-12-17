import { parsePlatformLoginId } from '@void/platform';
import { commandUsage, defineCommand } from './cli-command.ts';
import type { CliCommand, CliInput } from './cli-command.ts';
import { parseCliArgs } from './cli-run.ts';
import { platformOperatorCommands } from './commands/platform-operator.ts';
import { OPERATOR_MAX_TIMEOUT_MS } from './operator-client.ts';
import { applySecurityArgs } from './operator-security-args.ts';

/**
 * Each operator command's request, keyed by `<group> <command>`: the method and API path.
 * A `:name` segment takes the argument of that name; other arguments go in the body.
 */
const OPERATOR_ROUTES = {
  'auth login': 'GET /session',
  'auth logout': 'GET /session/logout',
  'auth status': 'GET /session',
  'auth token': 'GET /session',
  'user list': 'GET /users',
  'user show': 'GET /users/:id',
  'user role': 'POST /users/:id/role',
  'user plan': 'POST /users/:id/plan',
  'user suspend': 'POST /users/:id/suspend',
  'user sign-out': 'POST /users/:id/sign-out',
  'user restore': 'POST /users/:id/restore',
  'user delete': 'POST /users/:id/delete',
  'project list': 'GET /projects',
  'project show': 'GET /projects/:id',
  'project audit-log': 'GET /projects/:id/audit-log',
  'project delete': 'POST /projects/:id/delete',
  'project normalize': 'POST /projects/:id/normalize',
  'project ai-logging': 'POST /projects/:id/ai-logging',
  'project browser-rate': 'POST /projects/:id/browser-rate',
  'project owner': 'POST /projects/:id/owner',
  'zero-trust status': 'GET /zero-trust',
  'zero-trust requests': 'GET /zero-trust/public-requests',
  'zero-trust configure': 'POST /zero-trust/configure',
  'zero-trust reconcile': 'POST /zero-trust/reconcile',
  'zero-trust disable': 'POST /zero-trust/disable',
  'zero-trust project-status': 'GET /zero-trust/projects/:id',
  'zero-trust project-protect': 'POST /zero-trust/projects/:id',
  'zero-trust project-public': 'POST /zero-trust/projects/:id',
  'zero-trust project-reconcile': 'POST /zero-trust/projects/:id/reconcile',
  'security status': 'GET /security/status',
  'security probe': 'POST /security/probe',
  'security policy': 'POST /security/policy',
  'security models': 'POST /security/policy',
  'security limits': 'POST /security/policy',
  'security budget': 'POST /security/budget',
  'security findings': 'GET /security/findings',
  'security show': 'GET /projects/:id/security/findings/:fid',
  'security resolve': 'POST /projects/:id/security/findings/:fid/resolve',
  'security reopen': 'POST /projects/:id/security/findings/:fid/reopen',
  'security comment': 'POST /projects/:id/security/findings/:fid/comments',
  'security model': 'POST /projects/:id/security/model',
  'security scans': 'GET /security/scans',
  'security rescan': 'POST /projects/:id/security/scans',
  'security backfill': 'POST /security/backfill',
  'security sweeps': 'POST /security/policy',
  'security fallback': 'POST /security/policy',
  'security digest': 'POST /security/policy',
  'security webhook': 'POST /security/webhook',
  'security cancel': 'POST /security/scans/:sid/cancel',
  'security public-gate': 'POST /security/policy',
  'security public-requests': 'GET /security/public-requests',
  'security bypass': 'POST /projects/:id/security/public-request/bypass',
  'security bypasses': 'GET /security/bypasses',
  'deployment list': 'GET /deployments',
  'deployment show': 'GET /deployments/:id',
  'deployment cancel': 'POST /deployments/:id/cancel',
  'deployment migrate-assets': 'POST /deployments/:id/migrate-assets',
  'deployment logs': 'GET /deployments/:id/logs',
  'build show': 'GET /builds/:id',
  'build logs': 'GET /builds/:id/logs',
  'signup show': 'GET /signup',
  'signup restrict': 'POST /signup/restrict',
  'signup open': 'POST /signup/open',
  'signup allow': 'POST /signup/allow',
  'signup disallow': 'POST /signup/disallow',
  'signup remove': 'POST /signup/remove',
  'invitation list': 'GET /invitations',
  'invitation send': 'POST /invitations/send',
  'invitation revoke': 'POST /invitations/:id/revoke',
  'system overview': 'GET /system/overview',
  'system health': 'GET /system/health',
  'system cli-versions': 'GET /system/cli-versions',
  'system asset-migrations': 'GET /system/asset-migrations',
  'system events': 'GET /system/events',
  'system backfill-queue-tokens': 'POST /system/backfill-queue-tokens',
  'system materialize-durable-snapshots': 'POST /system/materialize-durable-snapshots',
  'system sandbox-drain': 'POST /system/sandbox-drain',
  'system rotate-proxy-tokens': 'POST /system/rotate-proxy-tokens',
  'custom-domains verified-zones': 'GET /custom-domains/verified-zones',
  'custom-domains verified-zones-set': 'POST /custom-domains/verified-zones',
  'custom-domains approve': 'POST /projects/:id/custom-domains/approve',
  'email policy': 'GET /email/policy',
  'email policy-set': 'POST /email/policy',
  'email settings': 'GET /email/settings',
  'email settings-set': 'POST /email/settings',
  'email limit': 'POST /email/projects/:project/limit',
  'email logs': 'GET /email/projects/:project/logs',
  'email attempts': 'GET /email/attempts',
  'email attempt-resolve': 'POST /email/attempts/:id/resolve',
  'email operation-resolve': 'POST /email/operations/:id/resolve',
  'email shared-recipients': 'GET /email/shared-recipients',
  'email shared-recipient-resolve': 'POST /email/shared-recipients/:id/resolve',
  'email domains': 'GET /email/domains',
  'email domain-add': 'POST /email/domains',
  'email domain-status': 'GET /email/domains/:domain',
  'email domain-sync': 'POST /email/domains/:domain/sync',
  'email domain-rotate-secret': 'POST /email/domains/:domain/rotate-secret',
  'email domain-remove': 'POST /email/domains/:domain/remove',
  'worker list': 'GET /workers',
  'worker show': 'GET /workers/:id',
  'worker rollback': 'POST /workers/:id/rollback',
  'worker rollback-all': 'POST /workers/rollback-all',
  'worker events': 'GET /workers/events',
} satisfies Record<string, string>;

/** Read by `platform-args.ts` and `help.ts` until `void platform` itself moves to the table. */
export const operatorGroups: Array<string> = Object.keys(platformOperatorCommands);

/** An operator command as the legacy help pages in `help.ts` read it, until they are deleted. */
type LegacyOperatorHelpEntry = {
  group: string;
  action: string;
  description: string;
  usage?: Array<string>;
  positional?: Array<string>;
  optionalPositional?: boolean;
  values?: Record<string, string>;
  booleans?: Record<string, string>;
  method?: 'POST';
  paged?: boolean;
  noConfirm?: boolean;
};

export const operatorCommands: Array<LegacyOperatorHelpEntry> = Object.entries(
  platformOperatorCommands,
).flatMap(([group, groupCommand]) =>
  Object.entries(groupCommand.subcommands ?? {}).map(([action, command]) => ({
    group,
    action,
    description: command.description,
    usage: commandUsage(['platform', group, action], command),
  })),
);

export type OperatorArgs = {
  subcommand: 'operator';
  group: string;
  action: string;
  connection: string;
  json: boolean;
  plan: boolean;
  yes: boolean;
  follow: boolean;
  tokenStdin: boolean;
  provider?: string;
  timeoutMs?: number;
  method: 'GET' | 'POST';
  path: string;
  query: Record<string, string>;
  body: Record<string, unknown>;
};

/** Options about the session and its output; every other option is a field of the request. */
const SESSION_OPTIONS = new Set([
  'connection',
  'json',
  'plan',
  'yes',
  'timeout',
  'token-stdin',
  'provider',
]);

/** Maps a parsed `void platform <group> <command>` to its operator API request. */
export function toOperatorArgs(input: CliInput): OperatorArgs {
  const [, group, action] = input.path;
  const route = `${group} ${action}` as keyof typeof OPERATOR_ROUTES;
  const [method, path] = OPERATOR_ROUTES[route].split(' ');
  const args = input.args as Readonly<Record<string, string | undefined>>;
  // String options hold strings and switches hold `true`; switches are read with `flag`.
  const values = input.values as Readonly<Record<string, string | undefined>>;
  const flag = (name: string) => input.values[name] === true;
  const parsed: OperatorArgs = {
    subcommand: 'operator',
    group,
    action,
    connection: values.connection ?? '',
    json: flag('json'),
    plan: flag('plan'),
    yes: flag('yes'),
    follow: flag('follow'),
    tokenStdin: flag('token-stdin'),
    provider: values.provider,
    method: method as OperatorArgs['method'],
    path,
    query: {},
    body: {},
  };
  if (parsed.plan && parsed.yes) {
    throw new Error('platform: --plan and --yes cannot be combined.');
  }
  if (group === 'signup' && action === 'remove' && args.type === 'identity') {
    throw new Error(
      'platform: Use `void platform signup disallow identity <connection-id> <subject>`.',
    );
  }
  const identitySignupEntry =
    group === 'signup' && (action === 'allow' || action === 'disallow') && args.type === 'identity';
  if (group === 'signup' && (action === 'allow' || action === 'disallow')) {
    if (identitySignupEntry && args.subject === undefined) {
      throw new Error(
        `platform: Usage: void platform signup ${action} identity <connection-id> <subject>.`,
      );
    }
    if (!identitySignupEntry && args.subject !== undefined) {
      throw new Error(`platform: Usage: void platform signup ${action} <github|email> <pattern>.`);
    }
  }
  if (identitySignupEntry) {
    const connectionId = args.pattern as string;
    const subject = args.subject as string;
    try {
      parsePlatformLoginId(connectionId);
    } catch {
      throw new Error('platform: Invalid login connection ID.');
    }
    if (!subject || subject.length > 255) {
      throw new Error('platform: Identity subject must be 1–255 characters.');
    }
    parsed.body = { type: 'identity', connectionId, subject };
  } else {
    for (const [name, value] of Object.entries(args)) {
      if (value === undefined) {
        continue;
      }
      if (value === '.' || value === '..') {
        throw new Error('platform: An object ID cannot be a dot path segment.');
      }
      if (parsed.path.includes(`:${name}`)) {
        parsed.path = parsed.path.replace(`:${name}`, encodeURIComponent(value));
      } else if (group === 'worker' && action === 'events') {
        parsed.path += `/${encodeURIComponent(value)}`;
      } else {
        parsed.body[name] =
          name === 'emails' ? value.split(',').map((email) => email.trim()) : value;
      }
    }
  }
  for (const [name, value] of Object.entries(input.values)) {
    if (name === 'timeout') {
      const maximum = OPERATOR_MAX_TIMEOUT_MS / 1000;
      if (!/^[1-9]\d*$/.test(value as string) || Number(value) > maximum) {
        throw new Error(`platform: --timeout must be an integer from 1 to ${maximum} seconds.`);
      }
      parsed.timeoutMs = Number(value) * 1000;
    }
    if (SESSION_OPTIONS.has(name)) {
      continue;
    }
    // Switches ride the body, where the server reads them as JSON booleans.
    if (value === true) {
      parsed.body[name] = true;
      continue;
    }
    const text = value as string;
    if (name === 'page' || name === 'limit') {
      const maximum =
        name === 'limit' ? (action === 'logs' && group !== 'email' ? 500 : 100) : 1_000_000;
      if (!/^[1-9]\d*$/.test(text) || Number(text) > maximum) {
        throw new Error(`platform: --${name} must be an integer from 1 to ${maximum}.`);
      }
    }
    if (
      name === 'since' &&
      group === 'build' &&
      (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)))
    ) {
      throw new Error('platform: --since must be a nonnegative safe integer for build logs.');
    }
    if (parsed.method === 'POST') {
      parsed.body[name] = text;
    } else {
      parsed.query[name] = text;
    }
  }
  if (parsed.body.type && !['github', 'email', 'identity'].includes(String(parsed.body.type))) {
    throw new Error('platform: Signup grant type must be github, email, or identity.');
  }
  if (group === 'security') {
    applySecurityArgs(action, path, input, parsed);
  } else if (group === 'zero-trust' && action === 'configure') {
    if (!parsed.tokenStdin) {
      throw new Error('platform: zero-trust configure requires --token-stdin.');
    }
    const identityProviderIds = values['identity-providers']
      ?.split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    const policyIds = values.policies
      ?.split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    const existingProjects = values['existing-projects'];
    const publicAccess = flag('public-apps');
    if (
      publicAccess &&
      (identityProviderIds?.length ||
        policyIds?.length ||
        flag('protect-new-projects') ||
        existingProjects === 'protected')
    ) {
      throw new Error(
        'platform: --public-apps cannot include identity policies or protected project choices.',
      );
    }
    if (!publicAccess && (!identityProviderIds?.length || !policyIds?.length)) {
      throw new Error(
        'platform: zero-trust configure requires --identity-providers and --policies.',
      );
    }
    if (flag('protect-new-projects') && flag('public-new-projects')) {
      throw new Error(
        'platform: choose --protect-new-projects or --public-new-projects, not both.',
      );
    }
    // Public app access makes every project public, so new ones too. Otherwise an omitted
    // choice keeps the saved one.
    const protectNewProjects = flag('protect-new-projects')
      ? true
      : publicAccess || flag('public-new-projects')
        ? false
        : undefined;
    const publicApproval = values['public-approval'];
    if (publicAccess && publicApproval === 'admin') {
      throw new Error('platform: --public-apps cannot require approval to go public.');
    }
    parsed.body = {
      identityProviderIds: identityProviderIds ?? [],
      policyIds: policyIds ?? [],
      ...(publicAccess ? { publicAccess: true } : {}),
      // Required only when enabling; the platform rejects it once enabled.
      ...(existingProjects ? { existingProjects } : {}),
      ...(publicApproval ? { publicApproval } : {}),
      ...(protectNewProjects === undefined ? {} : { protectNewProjects }),
    };
  } else if (group === 'zero-trust' && action === 'status') {
    // A GET carries its options in the query string.
    delete parsed.body.check;
    if (flag('check')) {
      parsed.query.check = 'true';
    }
  } else if (group === 'zero-trust' && action === 'project-protect') {
    parsed.body.protected = true;
  } else if (group === 'zero-trust' && action === 'project-public') {
    parsed.body.protected = false;
  } else if (group === 'email' && action === 'domain-add' && flag('outbound-only')) {
    delete parsed.body['outbound-only'];
    parsed.body.outboundOnly = true;
  }
  return parsed;
}

/** `void platform` with only its operator groups, until `void platform` moves to the table. */
const operatorRootCommand: CliCommand = defineCommand({
  description: 'Void',
  subcommands: {
    platform: defineCommand({
      description: 'Administer Void platforms',
      subcommands: platformOperatorCommands,
    }),
  },
});

/** Parses `void platform <group> <command> ...` from the arguments after `platform`. */
export function parseOperatorArgs(args: Array<string>): OperatorArgs {
  return toOperatorArgs(parseCliArgs(operatorRootCommand, ['platform', ...args]));
}
