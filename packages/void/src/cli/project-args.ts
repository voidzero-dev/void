import { isVisitRangeId } from '@void/edge/visit-analytics';
import type { VisitRangeId } from '@void/edge/visit-analytics';
import type { AnalyticsBreakdownColumn, VisitTraffic } from './analytics-api-types.ts';
import { parseSecurityArgs } from './project-security-args.ts';
import type { ProjectSecurityArgs } from './project-security-args.ts';
import type { SubcommandDef } from './subcommand-prompt.ts';

const LOG_LEVELS = new Set(['error', 'warn', 'info', 'log', 'debug', 'all']);
// A status class (`5xx`), an exact code in the 100-599 HTTP range (`500`), or
// `all`. Exact codes are range-bounded so a typo like `600` errors instead of
// silently returning an empty result.
const STATUS_FILTER = /^([1-5]xx|[1-5]\d{2}|all)$/;
const TEAM_ROLES = new Set(['reader', 'collaborator', 'admin']);

type TeamRole = 'reader' | 'collaborator' | 'admin';

/** Makes a project token a secrets token instead of a deploy token. */
export type ProjectTokenScope = 'secrets';

export const projectSubcommands: Array<SubcommandDef> = [
  { name: 'status', arg: '[name]', description: 'Show deployments (omit name for linked project)' },
  { name: 'link', arg: '[name]', description: 'Link directory to a project' },
  { name: 'list', description: 'List your projects' },
  {
    name: 'token',
    arg: '<create|list|renew|revoke>',
    description: 'Manage project-scoped CI credentials',
  },
  {
    name: 'team',
    hint: 'list | invite | invitations | role | remove | revoke | leave | pending | accept | decline',
    description: 'Manage project members and invitations',
  },
  {
    name: 'zero-trust',
    hint: 'status | protect | public | bypass | reconcile',
    description: 'Inspect or override Cloudflare Zero Trust protection',
  },
  {
    name: 'security',
    hint: 'status | list | show | comment | resolve | reopen | scans | model | budget | open',
    description: 'Review security audit findings and settings',
  },
  { name: 'logs', description: 'Show runtime logs from the deployed project' },
  {
    name: 'analytics',
    hint: 'on | off',
    description: 'Show page views, top pages, referrers, and AI & bot traffic',
  },
  {
    name: 'requests',
    description: 'Show recent requests (status, timing, path, user agent)',
  },
  {
    name: 'rollback',
    arg: '[deployId]',
    description: 'Roll back to a previous deployment',
    flags: [
      {
        name: '--platform',
        arg: 'cloudflare',
        description: 'Roll back after a one-off deploy with --platform cloudflare',
      },
    ],
  },
  {
    name: 'preview',
    hint: 'delete <name>',
    description: 'Delete a Cloudflare Preview made by deploy --preview',
  },
  { name: 'cancel', arg: '[deployId]', description: 'Cancel an active deployment' },
  {
    name: 'delete',
    arg: '[name]',
    description: 'Delete a project (omit name to delete linked project)',
  },
  { name: 'purge-cache', description: 'Purge all cached pages (Void platform)' },
];

export type ProjectZeroTrustArgs = {
  subcommand: 'zero-trust';
  projectSlug: string;
  json: boolean;
} & (
  | { action: '' | 'status' | 'protect' | 'public' | 'reconcile' }
  | { action: 'bypass'; reason: string; yes: boolean }
);

const ZERO_TRUST_ACTIONS = new Set(['status', 'protect', 'public', 'bypass', 'reconcile']);
const BYPASS_REASON_MAX_CHARS = 4000;

function parseZeroTrustArgs(rest: Array<string>): ProjectZeroTrustArgs {
  const [action = '', ...args] = rest;
  if (action && !ZERO_TRUST_ACTIONS.has(action)) {
    throw new Error(
      'project: Usage: void project zero-trust <status|protect|public|bypass|reconcile> [--project <slug>] [--json].',
    );
  }
  let projectSlug = '';
  let reason: string | undefined;
  const flags = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if ((arg === '--reason' || arg === '--yes') && action !== 'bypass') {
      throw new Error(`project: ${arg} is not used with zero-trust ${action || '<command>'}.`);
    }
    if (arg === '--project') {
      const value = args[++index];
      if (!value || value.startsWith('-')) {
        throw new Error('project: --project requires a value.');
      }
      if (projectSlug) {
        throw new Error("project: Duplicate flag '--project'.");
      }
      projectSlug = value;
    } else if (arg === '--reason') {
      if (reason !== undefined) {
        throw new Error("project: Duplicate flag '--reason'.");
      }
      // A reason is free text and may start with a dash.
      reason = args[++index];
      if (reason === undefined) {
        throw new Error('project: --reason requires a value.');
      }
    } else if (arg === '--json' || arg === '--yes') {
      if (flags.has(arg)) {
        throw new Error(`project: Duplicate flag '${arg}'.`);
      }
      flags.add(arg);
    } else {
      throw new Error(`project: Unexpected argument '${arg}'.`);
    }
  }
  const json = flags.has('--json');
  if (action === 'bypass') {
    const text = reason?.trim() ?? '';
    if (text === '') {
      throw new Error(
        'project: A reason is required. Say why, for example: --reason "Launch today; scanner is down. Will re-check."',
      );
    }
    if (Array.from(text).length > BYPASS_REASON_MAX_CHARS) {
      throw new Error(`project: A reason can be at most ${BYPASS_REASON_MAX_CHARS} characters.`);
    }
    return {
      subcommand: 'zero-trust',
      projectSlug,
      json,
      action,
      reason: text,
      yes: flags.has('--yes'),
    };
  }
  return {
    subcommand: 'zero-trust',
    projectSlug,
    json,
    action: action as '' | 'status' | 'protect' | 'public' | 'reconcile',
  };
}

export type ProjectAnalyticsArgs =
  | {
      subcommand: 'analytics';
      action: 'show';
      projectSlug: string;
      range: VisitRangeId;
      host: string;
      path: string;
      traffic: VisitTraffic;
      /** Group views on these columns; empty for the usual report. */
      by: Array<AnalyticsBreakdownColumn>;
      /** Rows of the `--by` table. */
      limit: number;
      json: boolean;
    }
  | { subcommand: 'analytics'; action: 'on' | 'off'; projectSlug: string; json: boolean };

const ANALYTICS_USAGE =
  'project: Usage: void project analytics [on|off] [--range 24h|7d|30d|90d] [--host <host>] [--path <path>] [--traffic human|bots|all] [--by path|ua|path,ua] [--limit <n>] [--project <slug>] [--json].';
const ANALYTICS_VALUE_FLAGS = new Set([
  '--range',
  '--host',
  '--path',
  '--traffic',
  '--by',
  '--limit',
  '--project',
]);
const ANALYTICS_READ_FLAGS = new Set([
  '--range',
  '--host',
  '--path',
  '--traffic',
  '--by',
  '--limit',
]);
const BREAKDOWN_DEFAULT_LIMIT = 100;
const BREAKDOWN_MAX_LIMIT = 1000;
const REQUESTS_DEFAULT_LIMIT = 200;
const REQUESTS_MAX_LIMIT = 500;

/** `--by path`, `ua` or both, in any order, as API columns with the path first. */
function parseBreakdownBy(value: string): Array<AnalyticsBreakdownColumn> {
  const tokens = value.split(',');
  const path = tokens.includes('path');
  const ua = tokens.includes('ua');
  if (
    tokens.length > 2 ||
    tokens.some((token) => token !== 'path' && token !== 'ua') ||
    tokens.length !== Number(path) + Number(ua)
  ) {
    throw new Error(`project: Invalid --by '${value}'. Use path, ua, or path,ua.`);
  }
  const by: Array<AnalyticsBreakdownColumn> = [];
  if (path) {
    by.push('path');
  }
  if (ua) {
    by.push('userAgent');
  }
  return by;
}

/** A whole number from 1 to `max`, written in digits only. */
function parseLimit(value: string, max: number): number {
  let digits = value !== '' && value.length <= String(max).length;
  for (const char of value) {
    if (char < '0' || char > '9') {
      digits = false;
    }
  }
  const limit = Number(value);
  if (!digits || limit < 1 || limit > max) {
    throw new Error(`project: Invalid --limit '${value}'. Use a whole number from 1 to ${max}.`);
  }
  return limit;
}

function isVisitTraffic(value: string): value is VisitTraffic {
  return value === 'human' || value === 'bots' || value === 'all';
}

function parseAnalyticsArgs(rest: Array<string>): ProjectAnalyticsArgs {
  let action: 'show' | 'on' | 'off' = 'show';
  const values = new Map<string, string>();
  let json = false;
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (ANALYTICS_VALUE_FLAGS.has(arg)) {
      const value = rest[++index];
      // A path filter starts with "/", so only a missing value or another flag is refused.
      if (value === undefined || value === '' || value.startsWith('-')) {
        throw new Error(`project: ${arg} requires a value.`);
      }
      if (values.has(arg)) {
        throw new Error(`project: Duplicate flag '${arg}'.`);
      }
      values.set(arg, value);
    } else if (arg === '--json') {
      if (json) {
        throw new Error("project: Duplicate flag '--json'.");
      }
      json = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`project: Unknown flag '${arg}'.`);
    } else if ((arg === 'on' || arg === 'off') && action === 'show') {
      action = arg;
    } else {
      throw new Error(ANALYTICS_USAGE);
    }
  }
  const projectSlug = values.get('--project') ?? '';
  if (action !== 'show') {
    for (const flag of values.keys()) {
      if (ANALYTICS_READ_FLAGS.has(flag)) {
        throw new Error(`project: ${flag} is not used with analytics ${action}.`);
      }
    }
    return { subcommand: 'analytics', action, projectSlug, json };
  }
  const range = values.get('--range') ?? '7d';
  if (!isVisitRangeId(range)) {
    throw new Error(`project: Invalid --range '${range}'. Use one of 24h|7d|30d|90d.`);
  }
  const traffic = values.get('--traffic') ?? 'human';
  if (!isVisitTraffic(traffic)) {
    throw new Error(`project: Invalid --traffic '${traffic}'. Use one of human|bots|all.`);
  }
  const path = values.get('--path') ?? '';
  if (path && !path.startsWith('/')) {
    throw new Error(`project: Invalid --path '${path}'. A path starts with "/".`);
  }
  const byValue = values.get('--by');
  const limitValue = values.get('--limit');
  if (limitValue !== undefined && byValue === undefined) {
    throw new Error('project: --limit is used only with --by.');
  }
  return {
    subcommand: 'analytics',
    action,
    projectSlug,
    range,
    host: values.get('--host') ?? '',
    path,
    traffic,
    by: byValue === undefined ? [] : parseBreakdownBy(byValue),
    limit:
      limitValue === undefined
        ? BREAKDOWN_DEFAULT_LIMIT
        : parseLimit(limitValue, BREAKDOWN_MAX_LIMIT),
    json,
  };
}

export type ProjectArgs =
  | { subcommand: 'status'; name: string }
  | { subcommand: 'link'; name: string }
  | { subcommand: 'list' }
  | ProjectZeroTrustArgs
  | ProjectSecurityArgs
  | ProjectAnalyticsArgs
  | { subcommand: 'team'; action: '' }
  | {
      subcommand: 'team';
      action: 'list' | 'invitations' | 'leave';
      projectSlug: string;
    }
  | {
      subcommand: 'team';
      action: 'invite';
      email: string;
      role: TeamRole;
      projectSlug: string;
    }
  | {
      subcommand: 'team';
      action: 'role';
      userId: string;
      role: TeamRole;
      projectSlug: string;
    }
  | {
      subcommand: 'team';
      action: 'remove';
      userId: string;
      projectSlug: string;
    }
  | {
      subcommand: 'team';
      action: 'revoke';
      invitationId: string;
      projectSlug: string;
    }
  | {
      subcommand: 'team';
      action: 'pending';
    }
  | {
      subcommand: 'team';
      action: 'accept' | 'decline';
      invitationId: string;
    }
  | {
      subcommand: 'token';
      action: 'create' | 'list' | 'renew' | 'revoke';
      credentialId: string;
      projectSlug: string;
      name: string;
      expiresInDays?: number;
      /** From `--allow` (create only). Empty for a deploy token. */
      scopes: ReadonlyArray<ProjectTokenScope>;
      json: boolean;
    }
  | {
      subcommand: 'logs';
      filter: string;
      range: string;
      deployment: string;
      level: string;
    }
  | { subcommand: 'requests'; status: string; range: string; limit: number; json: boolean }
  | { subcommand: 'rollback'; deployId: string; platform?: 'cloudflare' }
  | { subcommand: 'preview'; action: '' }
  | { subcommand: 'preview'; action: 'delete'; name: string; platform?: 'cloudflare' }
  | { subcommand: 'cancel'; deployId: string }
  | { subcommand: 'delete'; name: string; force: boolean }
  | { subcommand: 'purge-cache'; projectSlug: string };

export function parseProjectArgs(args: Array<string>): ProjectArgs {
  const [subcommand, ...rest] = args;

  if (subcommand === 'status' || subcommand === 'link') {
    return { subcommand, name: parseOptionalPositional(rest) };
  }

  if (subcommand === 'list') {
    if (rest.length > 0) {
      throw new Error(`project: Unexpected argument '${rest[0]}'.`);
    }
    return { subcommand };
  }

  if (subcommand === 'token') {
    const action = rest.shift();
    if (!action || !['create', 'list', 'renew', 'revoke'].includes(action)) {
      throw new Error('project: Usage: void project token <create|list|renew|revoke>.');
    }
    let credentialId = '';
    let projectSlug = '';
    let name = '';
    let expiresInDays: number | undefined;
    const scopes: Array<ProjectTokenScope> = [];
    let json = false;
    for (let index = 0; index < rest.length; index++) {
      const value = rest[index];
      if (value === '--project' && rest[index + 1]) {
        projectSlug = rest[++index];
      } else if (value === '--name' && rest[index + 1]) {
        name = rest[++index];
      } else if (value === '--expires-in' && rest[index + 1]) {
        const parsed = Number(rest[++index]);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 90) {
          throw new Error('project: --expires-in must be an integer from 1 to 90 days.');
        }
        expiresInDays = parsed;
      } else if (value === '--allow' && rest[index + 1]) {
        const scope = rest[++index];
        if (scope !== 'secrets') {
          throw new Error(`project: --allow accepts only 'secrets', not '${scope}'.`);
        }
        if (!scopes.includes(scope)) {
          scopes.push(scope);
        }
      } else if (value === '--json') {
        json = true;
      } else if (value.startsWith('-')) {
        throw new Error(`project: Unknown flag '${value}'.`);
      } else if ((action === 'renew' || action === 'revoke') && !credentialId) {
        credentialId = value;
      } else {
        throw new Error(`project: Unexpected argument '${value}'.`);
      }
    }
    if ((action === 'renew' || action === 'revoke') && !credentialId) {
      throw new Error(`project: ${action} requires a credential ID.`);
    }
    if (action !== 'create' && name) {
      throw new Error('project: --name is only valid with token create.');
    }
    if (action !== 'create' && scopes.length > 0) {
      throw new Error(
        "project: --allow is only valid with token create. Renewal keeps the token's access.",
      );
    }
    if (action !== 'create' && action !== 'renew' && expiresInDays !== undefined) {
      throw new Error('project: --expires-in is only valid with token create or token renew.');
    }
    return {
      subcommand,
      action: action as 'create' | 'list' | 'renew' | 'revoke',
      credentialId,
      projectSlug,
      name,
      expiresInDays,
      scopes,
      json,
    };
  }

  if (subcommand === 'team') {
    return parseTeamArgs(rest);
  }

  if (subcommand === 'zero-trust') {
    return parseZeroTrustArgs(rest);
  }

  if (subcommand === 'security') {
    return parseSecurityArgs(rest);
  }

  if (subcommand === 'logs') {
    let filter = '';
    let range = '1h';
    let deployment = '';
    let level = '';
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--filter' && rest[i + 1]) {
        filter = rest[++i];
      } else if (rest[i] === '--range' && rest[i + 1]) {
        range = rest[++i];
      } else if (rest[i] === '--deployment' && rest[i + 1]) {
        deployment = rest[++i];
      } else if (rest[i] === '--level' && rest[i + 1]) {
        const value = rest[++i];
        if (!LOG_LEVELS.has(value)) {
          throw new Error(
            `project: Invalid --level '${value}'. Use one of error|warn|info|log|debug|all.`,
          );
        }
        level = value;
      } else {
        throw new Error(`project: Unexpected argument '${rest[i]}'.`);
      }
    }
    return { subcommand, filter, range, deployment, level };
  }

  if (subcommand === 'analytics') {
    return parseAnalyticsArgs(rest);
  }

  if (subcommand === 'requests') {
    let status = '';
    let range = '1h';
    let limit = REQUESTS_DEFAULT_LIMIT;
    let json = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--status' && rest[i + 1]) {
        const value = rest[++i];
        if (!STATUS_FILTER.test(value)) {
          throw new Error(
            `project: Invalid --status '${value}'. Use a class like 5xx or an exact code like 500.`,
          );
        }
        status = value;
      } else if (rest[i] === '--range' && rest[i + 1]) {
        range = rest[++i];
      } else if (rest[i] === '--limit' && rest[i + 1]) {
        limit = parseLimit(rest[++i], REQUESTS_MAX_LIMIT);
      } else if (rest[i] === '--json') {
        json = true;
      } else {
        throw new Error(`project: Unexpected argument '${rest[i]}'.`);
      }
    }
    return { subcommand, status, range, limit, json };
  }

  if (subcommand === 'rollback') {
    let platform: 'cloudflare' | undefined;
    const positional: Array<string> = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--platform' || arg.startsWith('--platform=')) {
        const value = arg === '--platform' ? rest[++i] : arg.slice('--platform='.length);
        if (value !== 'cloudflare') {
          throw new Error(
            `project: \`rollback --platform\` accepts only 'cloudflare', got '${value ?? ''}'.`,
          );
        }
        platform = 'cloudflare';
      } else {
        positional.push(arg);
      }
    }
    return {
      subcommand,
      deployId: parseOptionalPositional(positional),
      ...(platform ? { platform } : {}),
    };
  }

  if (subcommand === 'preview') {
    // Picked from the interactive menu, or typed alone: show its help page, as for team.
    if (rest.length === 0) {
      return { subcommand, action: '' };
    }
    const usage = 'project: Usage: void project preview delete <name> [--platform cloudflare].';
    let platform: 'cloudflare' | undefined;
    const positional: Array<string> = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--platform' || arg.startsWith('--platform=')) {
        const value = arg === '--platform' ? rest[++i] : arg.slice('--platform='.length);
        if (value !== 'cloudflare') {
          throw new Error(
            `project: \`preview --platform\` accepts only 'cloudflare', got '${value ?? ''}'.`,
          );
        }
        platform = 'cloudflare';
      } else {
        positional.push(arg);
      }
    }
    const [action, name] = positional;
    if (positional.length !== 2 || action !== 'delete' || !name || name.startsWith('-')) {
      throw new Error(usage);
    }
    return { subcommand, action, name, ...(platform ? { platform } : {}) };
  }

  if (subcommand === 'cancel') {
    return { subcommand, deployId: parseOptionalPositional(rest) };
  }

  if (subcommand === 'delete') {
    let name = '';
    let force = false;
    for (const arg of rest) {
      if (arg === '--force' || arg === '-f') {
        force = true;
      } else if (arg.startsWith('-')) {
        throw new Error(`project: Unknown flag '${arg}'.`);
      } else if (name) {
        throw new Error(`project: Unexpected argument '${arg}'.`);
      } else {
        name = arg;
      }
    }
    return { subcommand, name, force };
  }

  if (subcommand === 'purge-cache') {
    let projectSlug = '';
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--project' && rest[i + 1]) {
        projectSlug = rest[++i];
      } else {
        throw new Error(`project: Unexpected argument '${rest[i]}'.`);
      }
    }
    return { subcommand, projectSlug };
  }

  throw new Error(
    'project: Usage: void project <status|link|list|team|token|zero-trust|security|logs|analytics|requests|rollback|preview|cancel|delete|purge-cache>.',
  );
}

function parseOptionalPositional(rest: Array<string>): string {
  const [value, extra] = rest;
  if (value?.startsWith('-')) {
    throw new Error(`project: Unknown flag '${value}'.`);
  }
  if (extra) {
    throw new Error(`project: Unexpected argument '${extra}'.`);
  }
  return value ?? '';
}

function parseTeamArgs(rest: Array<string>): ProjectArgs {
  const [action, ...args] = rest;
  const usage =
    'project: Usage: void project team <list|invite|invitations|role|remove|revoke|leave|pending|accept|decline>.';
  if (!action) {
    return { subcommand: 'team', action: '' };
  }

  const positionals: Array<string> = [];
  let projectSlug = '';
  let role = '';
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--project' || arg === '--role') {
      const value = args[++index];
      if (!value || value.startsWith('-')) {
        throw new Error(`project: ${arg} requires a value.`);
      }
      if (arg === '--project') {
        if (projectSlug) {
          throw new Error("project: Duplicate flag '--project'.");
        }
        projectSlug = value;
      } else {
        if (role) {
          throw new Error("project: Duplicate flag '--role'.");
        }
        role = value;
      }
    } else if (arg.startsWith('-')) {
      throw new Error(`project: Unknown flag '${arg}'.`);
    } else {
      positionals.push(arg);
    }
  }

  if (role && !TEAM_ROLES.has(role)) {
    throw new Error(`project: Invalid role '${role}'. Use one of reader|collaborator|admin.`);
  }
  if (['pending', 'accept', 'decline'].includes(action) && projectSlug) {
    throw new Error(`project: --project is not used with team ${action}.`);
  }

  if (action === 'list' || action === 'invitations' || action === 'leave') {
    if (positionals.length || role) {
      throw new Error(`project: Usage: void project team ${action} [--project <slug>].`);
    }
    return { subcommand: 'team', action, projectSlug };
  }
  if (action === 'invite') {
    if (positionals.length !== 1 || !role) {
      throw new Error(
        'project: Usage: void project team invite <registered-email> --role <reader|collaborator|admin> [--project <slug>].',
      );
    }
    const email = positionals[0];
    if (email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(email)) {
      throw new Error('project: Invitee must be a registered email address.');
    }
    return { subcommand: 'team', action, email, role: role as TeamRole, projectSlug };
  }
  if (action === 'role') {
    if (positionals.length !== 2 || role) {
      throw new Error(
        'project: Usage: void project team role <user-id> <reader|collaborator|admin> [--project <slug>].',
      );
    }
    const nextRole = positionals[1];
    if (!TEAM_ROLES.has(nextRole)) {
      throw new Error(`project: Invalid role '${nextRole}'. Use one of reader|collaborator|admin.`);
    }
    return {
      subcommand: 'team',
      action,
      userId: positionals[0],
      role: nextRole as TeamRole,
      projectSlug,
    };
  }
  if (action === 'remove') {
    if (positionals.length !== 1 || role) {
      throw new Error('project: Usage: void project team remove <user-id> [--project <slug>].');
    }
    return { subcommand: 'team', action, userId: positionals[0], projectSlug };
  }
  if (action === 'revoke') {
    if (positionals.length !== 1 || role) {
      throw new Error(
        'project: Usage: void project team revoke <invitation-id> [--project <slug>].',
      );
    }
    return { subcommand: 'team', action, invitationId: positionals[0], projectSlug };
  }
  if (action === 'pending') {
    if (positionals.length || role) {
      throw new Error('project: Usage: void project team pending.');
    }
    return { subcommand: 'team', action };
  }
  if (action === 'accept' || action === 'decline') {
    if (positionals.length !== 1 || role) {
      throw new Error(`project: Usage: void project team ${action} <invitation-id>.`);
    }
    return { subcommand: 'team', action, invitationId: positionals[0] };
  }
  throw new Error(usage);
}
