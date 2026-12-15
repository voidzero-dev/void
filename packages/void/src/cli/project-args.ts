import type { VisitRangeId } from '@void/edge/visit-analytics';
import type {
  AnalyticsBreakdownColumn,
  InsightReportName,
  VisitTraffic,
} from './analytics-api-types.ts';
import type { CliInput } from './cli-command.ts';
import { toReportsArgs } from './project-reports-args.ts';
import type { ProjectReportsArgs } from './project-reports-args.ts';
import { toSecurityArgs } from './project-security-args.ts';
import type { ProjectSecurityArgs } from './project-security-args.ts';

// A status class (`5xx`), an exact code in the 100-599 HTTP range (`500`), or
// `all`. Exact codes are range-bounded so a typo like `600` errors instead of
// silently returning an empty result.
const STATUS_FILTER = /^([1-5]xx|[1-5]\d{2}|all)$/;
const TEAM_ROLES = new Set(['reader', 'collaborator', 'admin']);
const BYPASS_REASON_MAX_CHARS = 4000;
const BREAKDOWN_DEFAULT_LIMIT = 100;
const BREAKDOWN_MAX_LIMIT = 1000;
const REQUESTS_DEFAULT_LIMIT = 200;
const REQUESTS_MAX_LIMIT = 500;

type TeamRole = 'reader' | 'collaborator' | 'admin';

export type ProjectZeroTrustArgs = {
  subcommand: 'zero-trust';
  projectSlug: string;
  json: boolean;
} & (
  | { action: 'status' | 'protect' | 'public' | 'reconcile' }
  | { action: 'bypass'; reason: string; yes: boolean }
);

export type ProjectAnalyticsArgs =
  | {
      subcommand: 'analytics';
      action: 'show';
      projectSlug: string;
      range: VisitRangeId;
      host: string;
      path: string;
      /** `null` without `--traffic`: the platform default (`human`, or the report's own). */
      traffic: VisitTraffic | null;
      /** Group views on these columns; empty for the usual report. */
      by: Array<AnalyticsBreakdownColumn>;
      /** Rows of the `--by` table. */
      limit: number;
      /** One Insights report instead of the overview; `null` for the overview. */
      report: InsightReportName | null;
      json: boolean;
    }
  | {
      subcommand: 'analytics';
      /** `on` and `off` switch page views; `people-*` is `analytics people on|off`. */
      action: AnalyticsSwitch;
      projectSlug: string;
      json: boolean;
    };

type AnalyticsSwitch = 'on' | 'off' | 'people-on' | 'people-off';

export type ProjectArgs =
  | { subcommand: 'status'; name: string }
  | { subcommand: 'link'; name: string }
  | { subcommand: 'list' }
  | ProjectZeroTrustArgs
  | ProjectSecurityArgs
  | ProjectAnalyticsArgs
  | ProjectReportsArgs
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
  | { subcommand: 'preview'; action: 'delete'; name: string; platform?: 'cloudflare' }
  | { subcommand: 'cancel'; deployId: string }
  | { subcommand: 'delete'; name: string; force: boolean }
  | { subcommand: 'purge-cache'; projectSlug: string };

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
  let digits = value.length <= String(max).length;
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

function toZeroTrustArgs(
  action: ProjectZeroTrustArgs['action'],
  input: CliInput,
  base: { projectSlug: string; json: boolean },
): ProjectZeroTrustArgs {
  if (action !== 'bypass') {
    return { subcommand: 'zero-trust', ...base, action };
  }
  const text = (input.values.reason as string | undefined)?.trim() ?? '';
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
    ...base,
    action,
    reason: text,
    yes: input.values.yes === true,
  };
}

/** The switch an `analytics` command path names, if any: `analytics people on` is `people-on`. */
function analyticsSwitch(path: ReadonlyArray<string>): AnalyticsSwitch | undefined {
  const [, , action, word] = path;
  if (action === 'people') {
    return word === 'on' ? 'people-on' : 'people-off';
  }
  return action as 'on' | 'off' | undefined;
}

function toAnalyticsArgs(
  action: AnalyticsSwitch | undefined,
  input: CliInput,
  base: { projectSlug: string; json: boolean },
): ProjectAnalyticsArgs {
  if (action) {
    return { subcommand: 'analytics', action, ...base };
  }
  const values = input.values as { readonly [name: string]: string | undefined };
  const path = values.path ?? '';
  if (path && !path.startsWith('/')) {
    throw new Error(`project: Invalid --path '${path}'. A path starts with "/".`);
  }
  if (values.limit !== undefined && values.by === undefined) {
    throw new Error('project: --limit is used only with --by.');
  }
  if (values.report !== undefined) {
    if (values.by !== undefined) {
      throw new Error('project: --report and --by cannot be used together.');
    }
    if (path) {
      throw new Error(
        'project: --path is not used with --report. Leave out --report to see one page with --path.',
      );
    }
  }
  return {
    subcommand: 'analytics',
    action: 'show',
    projectSlug: base.projectSlug,
    range: (values.range ?? '7d') as VisitRangeId,
    host: values.host ?? '',
    path,
    traffic: (values.traffic ?? null) as VisitTraffic | null,
    by: values.by === undefined ? [] : parseBreakdownBy(values.by),
    limit:
      values.limit === undefined
        ? BREAKDOWN_DEFAULT_LIMIT
        : parseLimit(values.limit, BREAKDOWN_MAX_LIMIT),
    report: (values.report ?? null) as InsightReportName | null,
    json: base.json,
  };
}

function toTeamArgs(action: string, input: CliInput, projectSlug: string): ProjectArgs {
  const args = input.args as { readonly [name: string]: string };
  if (action === 'list' || action === 'invitations' || action === 'leave') {
    return { subcommand: 'team', action, projectSlug };
  }
  if (action === 'invite') {
    const role = input.values.role as TeamRole | undefined;
    if (!role) {
      throw new Error(
        'project: Usage: void project team invite <email> --role <role> [--project <name>].',
      );
    }
    const email = args.email;
    if (email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(email)) {
      throw new Error('project: Invitee must be a registered email address.');
    }
    return { subcommand: 'team', action, email, role, projectSlug };
  }
  if (action === 'role') {
    if (!TEAM_ROLES.has(args.role)) {
      throw new Error(
        `project: Invalid role '${args.role}'. Use one of reader|collaborator|admin.`,
      );
    }
    return {
      subcommand: 'team',
      action,
      userId: args['user-id'],
      role: args.role as TeamRole,
      projectSlug,
    };
  }
  if (action === 'remove') {
    return { subcommand: 'team', action, userId: args['user-id'], projectSlug };
  }
  if (action === 'revoke') {
    return { subcommand: 'team', action, invitationId: args['invitation-id'], projectSlug };
  }
  if (action === 'pending') {
    return { subcommand: 'team', action };
  }
  return {
    subcommand: 'team',
    action: action as 'accept' | 'decline',
    invitationId: args['invitation-id'],
  };
}

function toTokenArgs(
  action: 'create' | 'list' | 'renew' | 'revoke',
  input: CliInput,
  base: { projectSlug: string; json: boolean },
): ProjectArgs {
  const expiresIn = input.values['expires-in'] as string | undefined;
  let expiresInDays: number | undefined;
  if (expiresIn !== undefined) {
    expiresInDays = Number(expiresIn);
    if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 90) {
      throw new Error('project: --expires-in must be an integer from 1 to 90 days.');
    }
  }
  return {
    subcommand: 'token',
    action,
    credentialId: (input.args['credential-id'] as string | undefined) ?? '',
    projectSlug: base.projectSlug,
    name: (input.values.name as string | undefined) ?? '',
    expiresInDays,
    json: base.json,
  };
}

/** The runner's arguments for a parsed `void project …` command line. */
export function toProjectArgs(input: CliInput): ProjectArgs {
  const [, subcommand, action] = input.path;
  const values = input.values as { readonly [name: string]: string | boolean | undefined };
  const string = (name: string) => values[name] as string | undefined;
  const base = { projectSlug: string('project') ?? '', json: values.json === true };
  const name = (input.args.name as string | undefined) ?? '';
  const deployId = (input.args.deployId as string | undefined) ?? '';
  const platform = string('platform') as 'cloudflare' | undefined;

  switch (subcommand) {
    case 'status':
    case 'link':
      return { subcommand, name };
    case 'list':
      return { subcommand };
    case 'token':
      return toTokenArgs(action as 'create' | 'list' | 'renew' | 'revoke', input, base);
    case 'team':
      return toTeamArgs(action, input, base.projectSlug);
    case 'zero-trust':
      return toZeroTrustArgs(action as ProjectZeroTrustArgs['action'], input, base);
    case 'security':
      return toSecurityArgs(input);
    case 'logs':
      return {
        subcommand,
        filter: string('filter') ?? '',
        range: string('range') ?? '1h',
        deployment: string('deployment') ?? '',
        level: string('level') ?? '',
      };
    case 'analytics':
      return toAnalyticsArgs(analyticsSwitch(input.path), input, base);
    case 'reports':
      return toReportsArgs(input);
    case 'requests': {
      const status = string('status') ?? '';
      if (status && !STATUS_FILTER.test(status)) {
        throw new Error(
          `project: Invalid --status '${status}'. Use a class like 5xx or an exact code like 500.`,
        );
      }
      const limit = string('limit');
      return {
        subcommand,
        status,
        range: string('range') ?? '1h',
        limit: limit === undefined ? REQUESTS_DEFAULT_LIMIT : parseLimit(limit, REQUESTS_MAX_LIMIT),
        json: base.json,
      };
    }
    case 'rollback':
      return { subcommand, deployId, ...(platform ? { platform } : {}) };
    case 'preview':
      return { subcommand, action: 'delete', name, ...(platform ? { platform } : {}) };
    case 'cancel':
      return { subcommand, deployId };
    case 'delete':
      return { subcommand, name, force: values.force === true };
    default:
      return { subcommand: 'purge-cache', projectSlug: base.projectSlug };
  }
}
