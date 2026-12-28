import { isD1Bookmark, parseRestoreTime } from '@void/deploy-cloudflare/api';
import type { CliInput } from './cli-command.ts';
import { parseCliArgs } from './cli-run.ts';
import { voidCommand } from './commands.ts';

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
      /** The slug of a project on a Void platform. */
      project?: string;
      yes?: boolean;
    }
  | { action: 'rename-migrations' };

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
  project?: string;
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
      const { platform, yes } = values;
      const project = values.project?.trim();
      if (project && platform) {
        throw new Error(
          'db: --project names a project on a Void platform, so it does not work with --platform cloudflare.',
        );
      }
      const bookmark = values.bookmark?.trim();
      const timestamp = values.timestamp?.trim();
      if (bookmark && !timestamp) {
        if (!isD1Bookmark(bookmark)) {
          throw new Error(
            'db: --bookmark must be a D1 restore point printed by `void deploy` or `void db migrate --remote`, for example 00000085-0000024c-00004ef2.',
          );
        }
        return { action, target: { bookmark }, platform, project, yes };
      }
      if (timestamp && !bookmark) {
        const time = parseRestoreTime(timestamp);
        if (!time) {
          throw new Error(
            'db: --timestamp must be a valid ISO 8601 time with Z or an offset and at most millisecond precision, for example 2026-10-16T09:30:00Z.',
          );
        }
        return { action, target: { timestamp: time }, platform, project, yes };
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
