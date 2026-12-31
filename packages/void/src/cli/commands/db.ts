import { defineCommand } from '../cli-command.ts';
import type { CliCommand, CliInput, CliOption } from '../cli-command.ts';

async function runDb(input: CliInput): Promise<void> {
  const { toDbArgs } = await import('../db-args.ts');
  const args = toDbArgs(input);
  if (args.action === 'execute' && args.json) {
    // The child keeps config and subprocess output off stdout, which holds the result.
    const { runJsonCommandProcess } = await import('../json-command-process.ts');
    await runJsonCommandProcess(input.root, input.argv);
    return;
  }
  const { runDbCommand } = await import('../db.ts');
  await runDbCommand(input.root, args);
}

/** `--yes` on the commands that reset a database. */
const resetConfirmation = {
  yes: {
    type: 'boolean',
    description: 'Skip the prompt for a non-local PostgreSQL/MySQL database',
  },
} satisfies Record<string, CliOption>;

export const dbCommand: CliCommand = defineCommand({
  description: 'Manage local and remote database state',
  removedSubcommands: {
    'rename-migrations':
      "`void db rename-migrations` was removed. Migrations with a number, such as 0001_create.sql, keep working, so you don't have to rename them. New migrations have a timestamp and run after names that start with 0 or 1.\n" +
      'If a name starts with another digit, such as 3_add.sql, read https://void.cloud/reference/cli/database#numbered-migrations before you add a migration.\n' +
      "If an earlier run of this command failed or was stopped, don't deploy, migrate or run it again with an older version. Read https://void.cloud/reference/cli/database#unfinished-rename first.",
  },
  subcommands: {
    push: defineCommand({
      description: 'Push schema to the development database without migration files',
      run: runDb,
    }),
    generate: defineCommand({
      description: 'Generate SQL migrations from schema changes',
      run: runDb,
    }),
    status: defineCommand({
      description: 'Check migrations as deploy does, and show which are applied',
      run: runDb,
    }),
    reset: defineCommand({
      description: 'Reset local DB and re-run migrations',
      options: resetConfirmation,
      run: runDb,
    }),
    seed: defineCommand({
      description: 'Reset local DB, run migrations, and seed',
      options: {
        file: {
          type: 'string',
          value: '<path>',
          prompt: true,
          description: 'Seed from a specific file',
        },
        ...resetConfirmation,
      },
      run: runDb,
    }),
    execute: defineCommand({
      description: 'Run SQL against the database (--remote for deployed)',
      summary:
        'Run SQL against the database (local by default; use --remote for the deployed database).',
      args: ['[sql]'],
      usage: ['void db execute <sql>', 'void db execute --file <path>'],
      options: {
        file: { type: 'string', value: '<path>', description: 'Run SQL from a file instead' },
        remote: {
          type: 'boolean',
          prompt: true,
          description:
            'Run against the deployed database (D1 via proxy; PostgreSQL via direct connection)',
        },
        yes: {
          type: 'boolean',
          prompt: true,
          description: 'Skip the confirmation prompt for --remote',
        },
        // Not offered in the menu: the menu draws on stdout, which --json keeps for its result.
        json: { type: 'boolean', description: "Write each statement's results to stdout as JSON" },
      },
      examples: [
        ['void db execute "select * from users"', 'Run inline SQL'],
        ['void db execute --file query.sql', 'Run SQL from a file'],
        ['void db execute --remote "select count(*) from users"', 'Query the deployed database'],
        [
          'void db execute --json "select count(*) as total from users"',
          'Print the results as JSON for a script',
        ],
      ],
      run: runDb,
    }),
    migrate: defineCommand({
      description: 'Apply pending migrations',
      options: {
        remote: { type: 'boolean', prompt: true, description: 'Apply to the remote database' },
      },
      run: runDb,
    }),
    studio: defineCommand({
      description: 'Open Drizzle Studio (--remote for deployed PostgreSQL/MySQL)',
      summary:
        'Open Drizzle Studio against the database (local by default; use --remote for the deployed PostgreSQL or MySQL database).',
      options: {
        remote: {
          type: 'boolean',
          prompt: true,
          description: 'Open Studio against the deployed PostgreSQL or MySQL database (not D1)',
        },
      },
      examples: [
        ['void db studio', 'Open Studio for the local database'],
        [
          'void db studio --remote',
          'Open Studio against the deployed PostgreSQL or MySQL database',
        ],
      ],
      run: runDb,
    }),
    export: defineCommand({
      description: 'Export local database as SQL',
      options: {
        output: {
          type: 'string',
          value: '<path>',
          prompt: true,
          description: 'Export to a specific file path',
        },
        'no-data': {
          type: 'boolean',
          prompt: true,
          description: 'Schema only (no INSERT statements)',
        },
        'no-schema': { type: 'boolean', prompt: true, description: 'Data only (no CREATE TABLE)' },
        table: {
          type: 'string',
          value: '<name>',
          prompt: true,
          description: 'Export a single table',
        },
        // Accepted only to explain that the export never reads the deployed database.
        remote: { type: 'boolean', hidden: true, description: 'Not supported' },
      },
      run: runDb,
    }),
    connect: defineCommand({
      description: 'Connect or provision an external database',
      summary: 'Connect or provision an external PostgreSQL/MySQL database.',
      args: ['[connection-string]'],
      usage: [
        'void db connect [connection-string]',
        'void db connect --provider <name-or-module> [options]',
      ],
      options: {
        provider: {
          type: 'string',
          value: '<name-or-module>',
          prompt: true,
          description: 'Provision with an adapter',
        },
        name: {
          type: 'string',
          value: '<name>',
          prompt: true,
          description: 'Provider project/database name',
        },
        region: {
          type: 'string',
          value: '<region>',
          prompt: true,
          description: 'Provider region identifier',
        },
        'local-only': {
          type: 'boolean',
          prompt: true,
          description: 'Do not sync a linked Void project',
        },
      },
      examples: [
        ['void db connect "postgresql://user:pass@host/db"', 'Connect an existing database'],
        [
          'void db connect --provider neon --name my-app',
          'Provision a Neon database using NEON_API_KEY',
        ],
      ],
      run: runDb,
    }),
    'set-url': defineCommand({
      description: 'Update the external database URL',
      summary: 'Update the external database connection string for deployment.',
      run: runDb,
    }),
    restore: defineCommand({
      description: 'Restore the deployed D1 database to an earlier point',
      summary: 'Restore the deployed D1 database to an earlier point. Discards every later write.',
      usage: [
        'void db restore --bookmark <bookmark> [options]',
        'void db restore --timestamp <iso-time> [options]',
      ],
      options: {
        bookmark: {
          type: 'string',
          value: '<bookmark>',
          prompt: true,
          description: 'Restore point printed by deploy or migrate --remote',
        },
        timestamp: {
          type: 'string',
          value: '<iso-time>',
          prompt: true,
          description: 'Time with Z or an offset (7 days back on Workers Free, 30 on Paid)',
        },
        project: {
          type: 'string',
          value: '<slug>',
          description: 'Project on a Void platform (else VOID_PROJECT, then the linked one)',
        },
        platform: {
          type: 'string',
          value: 'cloudflare',
          choices: ['cloudflare'],
          prompt: true,
          description: 'Restore after a one-off deploy with --platform cloudflare',
        },
        yes: {
          type: 'boolean',
          prompt: true,
          description: 'Skip the confirmation prompt (required without a TTY)',
        },
      },
      examples: [
        [
          'void db restore --bookmark 00000085-0000024c-00004ef2-0a83ea2f',
          'Undo the migrations of a deploy',
        ],
        ['void db restore --timestamp 2026-10-16T09:30:00Z', 'Restore the database to a time'],
      ],
      run: runDb,
    }),
  },
});
