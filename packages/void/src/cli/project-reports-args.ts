/** Arguments of `void project reports …` (custom Tier 2 reports on a Void platform). */
import { parseSecurityDigits } from '@void/platform/security-policy';
import type { InsightTier } from './analytics-api-types.ts';
import type { CliInput } from './cli-command.ts';

export type ProjectReportsArgs = {
  subcommand: 'reports';
  projectSlug: string;
  json: boolean;
} & (
  | { action: '' | 'list' }
  | { action: 'show' | 'submit' | 'pause' | 'resume'; name: string }
  | { action: 'delete'; name: string; yes: boolean }
  | {
      action: 'create';
      name: string;
      file: string;
      tier: InsightTier | null;
      window: string | null;
    }
  | {
      action: 'edit';
      name: string;
      file: string | null;
      tier: InsightTier | null;
      window: string | null;
      rename: string | null;
    }
  | { action: 'check'; file: string; window: string | null }
  | { action: 'preview'; name: string; window: string | null }
  | {
      action: 'export';
      name: string;
      format: 'csv' | 'json';
      out: string | null;
      run: string | null;
    }
);

/** A window like `30m`, `24h` or `7d`: up to 5 digits without a leading zero, then m, h or d. */
function isReportWindow(value: string): boolean {
  const unit = value.at(-1);
  const digits = value.slice(0, -1);
  return (
    (unit === 'm' || unit === 'h' || unit === 'd') &&
    !digits.startsWith('0') &&
    parseSecurityDigits(digits, 5) !== null
  );
}

/** Report names as the platform accepts them: 1-64 of letters, digits, `-`, `_`, `.`. */
function isReportName(value: string): boolean {
  if (value.length < 1 || value.length > 64) {
    return false;
  }
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    const alnum =
      (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || (char >= '0' && char <= '9');
    if (!alnum && (index === 0 || (char !== '-' && char !== '_' && char !== '.'))) {
      return false;
    }
  }
  return true;
}

/** The runner's arguments for a parsed `void project reports …` command line. */
export function toReportsArgs(input: CliInput): ProjectReportsArgs {
  const action = (input.path[2] ?? '') as ProjectReportsArgs['action'];
  const values = input.values as { readonly [name: string]: string | boolean | undefined };
  const string = (name: string) => values[name] as string | undefined;
  const base = {
    subcommand: 'reports' as const,
    projectSlug: string('project') ?? '',
    json: values.json === true,
  };
  if (action === '' || action === 'list') {
    return { ...base, action };
  }
  // Every action but `check` names a report.
  const name = (input.args.name as string | undefined) ?? '';
  if (action !== 'check' && !isReportName(name)) {
    throw new Error(
      `project: '${name}' is not a report name. Use 1-64 letters, digits, "-", "_" or ".", starting with a letter or digit.`,
    );
  }
  const window = string('window') ?? null;
  if (window !== null && !isReportWindow(window)) {
    throw new Error('project: --window must look like 1h, 24h, 7d or 90d.');
  }
  const tier = (string('tier') ?? null) as InsightTier | null;
  const file = string('file') ?? '';
  if ((action === 'create' || action === 'check') && file === '') {
    throw new Error(`project: reports ${action} needs --file <query.sql>.`);
  }

  switch (action) {
    case 'check':
      return { ...base, action, file, window };
    case 'show':
    case 'submit':
    case 'pause':
    case 'resume':
      return { ...base, action, name };
    case 'delete':
      return { ...base, action, name, yes: values.yes === true };
    case 'create':
      return { ...base, action, name, file, tier, window };
    case 'edit': {
      const rename = string('rename') ?? null;
      if (rename !== null && !isReportName(rename)) {
        throw new Error(`project: '${rename}' is not a report name.`);
      }
      const editFile = string('file') ?? null;
      if (editFile === null && tier === null && window === null && rename === null) {
        throw new Error('project: reports edit needs --file, --tier, --window or --rename.');
      }
      return { ...base, action, name, file: editFile, tier, window, rename };
    }
    case 'preview':
      return { ...base, action, name, window };
    default:
      return {
        ...base,
        action: 'export',
        name,
        format: (string('format') ?? 'csv') as 'csv' | 'json',
        out: string('out') ?? null,
        run: string('run') ?? null,
      };
  }
}
