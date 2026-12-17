import { isD1Bookmark } from './cf-command-values.ts';
import type { CliInput } from './cli-command.ts';
import { parseCliArgs } from './cli-run.ts';
import { voidCommand } from './commands.ts';
import type { SubcommandDef } from './subcommand-prompt.ts';

/** Only for cli-legacy.ts, which no longer routes `db`. Deleted with it. */
export const dbSubcommands: Array<SubcommandDef> = [];

export type DbArgs =
  | { action: 'push' }
  | { action: 'generate' }
  | { action: 'status' }
  | { action: 'reset'; yes?: boolean }
  | { action: 'seed'; file?: string; yes?: boolean }
  | {
      action: 'execute';
      command?: string;
      file?: string;
      remote?: boolean;
      yes?: boolean;
      json?: boolean;
    }
  | { action: 'migrate'; remote?: boolean }
  | { action: 'studio'; remote?: boolean }
  | {
      action: 'export';
      output?: string;
      noData?: boolean;
      noSchema?: boolean;
      table?: string;
    }
  | { action: 'set-url' }
  | {
      action: 'connect';
      url?: string;
      provider?: string;
      name?: string;
      region?: string;
      localOnly?: boolean;
    }
  | {
      action: 'restore';
      target: { bookmark: string } | { timestamp: string };
      platform?: 'cloudflare';
      yes?: boolean;
    }
  | { action: 'rename-migrations' };

/**
 * Read a restore time as a UTC ISO string. A time without a zone would depend on where the
 * command runs, `new Date` rolls impossible dates over (Feb 30 becomes Mar 2), and it keeps only
 * milliseconds, so all three are rejected instead of restoring to a moment the user did not write.
 */
function parseRestoreTime(value: string): string | undefined {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|([+-])(\d{2}):(\d{2}))$/i.exec(
      value,
    );
  const time = new Date(value);
  if (!match || Number.isNaN(time.getTime())) {
    return undefined;
  }
  const offsetMinutes = match[7]
    ? (match[7] === '-' ? -1 : 1) * (Number(match[8]) * 60 + Number(match[9]))
    : 0;
  const written = new Date(time.getTime() + offsetMinutes * 60_000);
  const fields = [
    written.getUTCFullYear(),
    written.getUTCMonth() + 1,
    written.getUTCDate(),
    written.getUTCHours(),
    written.getUTCMinutes(),
    written.getUTCSeconds(),
  ];
  return fields.every((field, index) => field === Number(match[index + 1] ?? 0))
    ? time.toISOString()
    : undefined;
}

/** The options `void db` commands read; each command accepts only its own. */
type DbValues = {
  file?: string;
  output?: string;
  'no-data'?: boolean;
  'no-schema'?: boolean;
  table?: string;
  remote?: boolean;
  provider?: string;
  name?: string;
  region?: string;
  'local-only'?: boolean;
  yes?: boolean;
  json?: boolean;
  bookmark?: string;
  timestamp?: string;
  platform?: 'cloudflare';
};

export function toDbArgs(input: CliInput): DbArgs {
  const action = input.path[1] as DbArgs['action'];
  const values = input.values as DbValues;
  switch (action) {
    case 'reset':
      return { action, yes: values.yes };
    case 'seed':
      return { action, file: values.file, yes: values.yes };
    case 'execute': {
      const command = input.args.sql as string | undefined;
      if (!command && !values.file) {
        throw new Error('db: Usage: void db execute <sql> or void db execute --file <path>.');
      }
      if (command && values.file) {
        throw new Error('db: Provide either SQL inline or --file, not both.');
      }
      return {
        action,
        command,
        file: values.file,
        remote: values.remote,
        yes: values.yes,
        json: values.json,
      };
    }
    case 'migrate':
    case 'studio':
      return { action, remote: values.remote };
    case 'connect': {
      const url = input.args['connection-string'] as string | undefined;
      if (url && values.provider) {
        throw new Error('db: Provide either a connection string or --provider, not both.');
      }
      return {
        action,
        url,
        provider: values.provider,
        name: values.name,
        region: values.region,
        localOnly: values['local-only'],
      };
    }
    case 'restore': {
      const platform = values.platform;
      const bookmark = values.bookmark?.trim();
      const timestamp = values.timestamp?.trim();
      if (bookmark && !timestamp) {
        if (!isD1Bookmark(bookmark)) {
          throw new Error(
            'db: --bookmark must be a D1 restore point printed by `void deploy`, for example 00000085-0000024c-00004ef2.',
          );
        }
        return { action, target: { bookmark }, platform, yes: values.yes };
      }
      if (timestamp && !bookmark) {
        const time = parseRestoreTime(timestamp);
        if (!time) {
          throw new Error(
            'db: --timestamp must be a valid ISO 8601 time with Z or an offset and at most millisecond precision, for example 2026-10-16T09:30:00Z.',
          );
        }
        return { action, target: { timestamp: time }, platform, yes: values.yes };
      }
      throw new Error(
        'db: Usage: void db restore --bookmark <bookmark> or void db restore --timestamp <iso-time>.',
      );
    }
    case 'export':
      if (values.remote) {
        throw new Error(
          'db: `void db export` reads only the local database; --remote is not supported.',
        );
      }
      return {
        action,
        output: values.output,
        noData: values['no-data'],
        noSchema: values['no-schema'],
        table: values.table,
      };
    default:
      return { action };
  }
}

/** Parses the arguments after `void db`, as the JSON child process and tests do. */
export function parseDbArgs(args: ReadonlyArray<string>): DbArgs {
  return toDbArgs(parseCliArgs(voidCommand, ['db', ...args]));
}
