/** Arguments of `void project security …` (spec §13.3). */
import { parseSecurityDigits } from '@void/platform/security-policy';
import type { CliInput } from './cli-command.ts';

const SECURITY_COMMENT_MAX_CHARS = 4000;
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'informational'];
const REASONS = {
  fixed: 'fixed',
  'false-positive': 'false_positive',
  'accepted-risk': 'accepted_risk',
} satisfies Record<string, SecurityResolutionReason>;
// The platform takes up to $1,000,000 a month (`MAX_CAP_CENTS`); "any amount" when no ceiling applies.
const MAX_BUDGET_USD = 1_000_000;

type SecurityResolutionReason = 'fixed' | 'false_positive' | 'accepted_risk';

export type ProjectSecurityArgs = {
  subcommand: 'security';
  projectSlug: string;
  json: boolean;
} & (
  | { action: 'status' | 'open' }
  | {
      action: 'list';
      urgent: boolean;
      state: 'open' | 'resolved' | 'all';
      severity: string | null;
      leads: boolean;
      /** M31: `sarif` prints a SARIF 2.1.0 log instead of the table. */
      format: 'text' | 'sarif';
    }
  | { action: 'show'; id: string }
  | { action: 'comment'; id: string; text: string }
  | { action: 'resolve'; ids: Array<string>; reason: SecurityResolutionReason; comment: string }
  | { action: 'reopen'; id: string; comment: string }
  /** M35: `severity` is `null` for `scan` (use the scan value again). */
  | { action: 'severity'; id: string; severity: string | null; comment: string }
  | { action: 'scans'; limit: number }
  | { action: 'scan'; yes: boolean; clientAssets: boolean }
  /** M32: scan the local tree (`checkId` empty), or show / wait for an earlier check. */
  | { action: 'check'; checkId: string; yes: boolean; wait: boolean }
  | {
      action: 'model';
      change: 'show' | 'set' | 'default';
      model: string;
      acceptNotice: boolean;
    }
  | { action: 'budget'; change: 'show' | 'set' | 'off'; usd: number }
);

/** `F-12`, `f-12` or `12` → `F-12`; anything else is `null`. */
function normalizeFindingId(value: string): string | null {
  const text = value.trim();
  let digits = text;
  if (text[0] === 'F' || text[0] === 'f') {
    digits = text.slice(1);
    if (digits[0] === '-') {
      digits = digits.slice(1);
    }
  }
  return parseSecurityDigits(digits, 9) === null || digits.startsWith('0') ? null : `F-${digits}`;
}

function parseFindingIds(values: Array<string>): Array<string> {
  const ids: Array<string> = [];
  for (const value of values) {
    for (const part of value.split(',')) {
      if (part.trim() === '') {
        continue;
      }
      const id = normalizeFindingId(part);
      if (!id) {
        throw new Error(`project: '${part.trim()}' is not a finding id. Use a form like F-12.`);
      }
      if (!ids.includes(id)) {
        ids.push(id);
      }
    }
  }
  return ids;
}

/** The first finding id in one positional. */
function firstFindingId(value: string): string {
  const id = parseFindingIds([value])[0];
  if (!id) {
    throw new Error(`project: '${value}' is not a finding id. Use a form like F-12.`);
  }
  return id;
}

/** `40` or `12.50`: digits, then at most two decimals. */
export function isDollarAmount(value: string): boolean {
  const [whole = '', cents, ...extra] = value.split('.');
  return (
    extra.length === 0 &&
    parseSecurityDigits(whole, value.length) !== null &&
    (cents === undefined || parseSecurityDigits(cents, 2) !== null)
  );
}

function parseUsd(value: string): number {
  if (!isDollarAmount(value)) {
    throw new Error('project: --usd must be a dollar amount such as 40 or 12.50.');
  }
  const usd = Number(value);
  if (!Number.isFinite(usd) || usd > MAX_BUDGET_USD) {
    throw new Error(`project: --usd must be at most ${MAX_BUDGET_USD}.`);
  }
  return usd;
}

/** `example` is how the command takes its text: `comment` reads it as an argument. */
function requireComment(
  value: string | undefined,
  example = '--comment "Added requireAdmin() in a1b2c3"',
): string {
  const text = value?.trim() ?? '';
  if (text === '') {
    throw new Error(`project: A comment is required. Say why, for example: ${example}`);
  }
  if (Array.from(text).length > SECURITY_COMMENT_MAX_CHARS) {
    throw new Error(`project: A comment can be at most ${SECURITY_COMMENT_MAX_CHARS} characters.`);
  }
  return text;
}

/** The runner's arguments for a parsed `void project security …` command line. */
export function toSecurityArgs(input: CliInput): ProjectSecurityArgs {
  const action = input.path[2] as ProjectSecurityArgs['action'];
  const values = input.values as { readonly [name: string]: string | boolean | undefined };
  const string = (name: string) => values[name] as string | undefined;
  const flag = (name: string) => values[name] === true;
  const args = input.args as { readonly [name: string]: string | undefined };
  const base = {
    subcommand: 'security' as const,
    projectSlug: string('project') ?? '',
    json: flag('json'),
  };

  if (action === 'status' || action === 'open') {
    return { ...base, action };
  }
  if (action === 'list') {
    const format = (string('format') ?? 'text') as 'text' | 'sarif';
    if (format === 'sarif' && base.json) {
      throw new Error('project: Use --format sarif or --json, not both.');
    }
    return {
      ...base,
      action,
      format,
      urgent: flag('urgent'),
      state: (string('state') ?? 'open') as 'open' | 'resolved' | 'all',
      severity: string('severity') ?? null,
      leads: flag('leads'),
    };
  }
  if (action === 'show') {
    return { ...base, action, id: firstFindingId(args['F-id'] as string) };
  }
  if (action === 'reopen') {
    const id = firstFindingId(args['F-id'] as string);
    return { ...base, action, id, comment: requireComment(string('comment')) };
  }
  if (action === 'comment') {
    const id = firstFindingId(args['F-id'] as string);
    return {
      ...base,
      action,
      id,
      text: requireComment(
        args.text,
        `void project security comment ${id} "Checked with the team"`,
      ),
    };
  }
  if (action === 'resolve') {
    const ids = parseFindingIds(input.args['F-id'] as Array<string>);
    if (ids.length === 0) {
      throw new Error(
        'project: Usage: void project security resolve <F-id>… --reason fixed|false-positive|accepted-risk --comment "<text>".',
      );
    }
    const reason = string('reason') as keyof typeof REASONS | undefined;
    if (reason === undefined) {
      throw new Error('project: --reason is required: fixed, false-positive or accepted-risk.');
    }
    return {
      ...base,
      action,
      ids,
      reason: REASONS[reason],
      comment: requireComment(string('comment')),
    };
  }
  if (action === 'severity') {
    const id = firstFindingId(args['F-id'] as string);
    const level = args.level as string;
    if (level !== 'scan' && !SEVERITIES.includes(level)) {
      throw new Error(
        `project: Invalid severity '${level}'. Use one of ${SEVERITIES.join('|')}, or scan to use the scan severity again.`,
      );
    }
    return {
      ...base,
      action,
      id,
      severity: level === 'scan' ? null : level,
      comment: requireComment(string('comment')),
    };
  }
  if (action === 'scans') {
    const text = string('limit');
    const limit = text === undefined ? 10 : Number(text);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('project: --limit must be a whole number from 1 to 100.');
    }
    return { ...base, action, limit };
  }
  if (action === 'scan') {
    return { ...base, action, yes: flag('yes'), clientAssets: flag('client-assets') };
  }
  if (action === 'check') {
    const checkId = args['check-id'] ?? '';
    if (checkId.length > 64) {
      throw new Error(`project: '${checkId.slice(0, 64)}…' is not a check id.`);
    }
    if (checkId !== '' && flag('yes')) {
      throw new Error('project: --yes is used only when a new check starts.');
    }
    return { ...base, action, checkId, yes: flag('yes'), wait: !flag('no-wait') };
  }
  if (action === 'model') {
    const model = args.id ?? '';
    const useDefault = flag('default');
    if (useDefault && model) {
      throw new Error('project: Pass a model id or --default, not both.');
    }
    const acceptNotice = flag('accept-provider-notice');
    if (acceptNotice && !useDefault && !model) {
      throw new Error('project: --accept-provider-notice needs a model id or --default.');
    }
    return {
      ...base,
      action,
      change: useDefault ? 'default' : model ? 'set' : 'show',
      model,
      acceptNotice,
    };
  }
  // budget
  const usdText = string('usd');
  if (usdText !== undefined && flag('off')) {
    throw new Error('project: Pass --usd <amount> or --off, not both.');
  }
  return {
    ...base,
    action: 'budget',
    change: flag('off') ? 'off' : usdText === undefined ? 'show' : 'set',
    usd: usdText === undefined ? 0 : parseUsd(usdText),
  };
}
