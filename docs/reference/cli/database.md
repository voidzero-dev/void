---
description: 'Generate migrations, apply them, and update the local database from your Drizzle schema.'
outline: deep
---

# Database {#database}

## `void db push` {#void-db-push}

Apply your Drizzle schema directly to the development database without creating migration files. D1 updates the local database; PostgreSQL and MySQL use `DATABASE_URL` from `.env`.

Use this for quick schema iteration while prototyping. Before deploying, generate and review migration files with `void db generate`.

## `void db generate` {#void-db-generate}

Generate SQL migration files from schema changes.

Compares your schema with the last Drizzle snapshot and writes migrations under `db/migrations/`. It includes Void-managed auth tables and configured auth plugins, even without an application schema. Review and commit the generated files before deploying.

For SQLite, Void checks that the migration history applies to a fresh database. If generation fails this check, the previous migration folders are restored. If an existing migration fails, repair that unapplied migration first: rerunning generation compares snapshots and does not repair existing SQL. This check does not verify that a migration preserves existing data; review table rebuilds and foreign-key actions carefully.

## `void db status` {#void-db-status}

Show applied and pending migrations locally and on the saved deployment target. Direct Cloudflare PostgreSQL and MySQL projects use `DATABASE_URL` from the current shell for remote status.

## `void db reset` {#void-db-reset}

```
void db reset [--yes]
```

Reset the development database and re-apply all migrations. D1 resets local data. PostgreSQL clears tables, views, sequences, and custom types from the `public` schema while preserving extensions; dependencies from other schemas must be resolved first. MySQL drops all tables and views. PostgreSQL and MySQL use `DATABASE_URL` from `.env`.

When that `DATABASE_URL` points to a host other than `localhost`, Void names the database and asks before dropping its tables. Pass `--yes` to skip the prompt in scripts and CI; without a terminal, the command stops unless `--yes` is set. If `.env` uses the same URL as your deployment (for example after `void db connect`), reset drops the deployed tables.

## `void db seed` {#void-db-seed}

```
void db seed [--file <path>] [--yes]
```

Reset the local database, re-apply all migrations, then execute a seed file. The reset works like `void db reset`, including the prompt and `--yes`.

If `--file` is omitted, Void looks for default seed files in this order: `db/seed.ts`, `db/seed.mts`, `db/seed.js`, `db/seed.mjs`, `db/seed.sql`.

If more than one default seed file exists, the CLI stops and asks you to pass `--file <path>`.

Programmatic seed modules must export either a default function or a named `seed` function.

## `void db execute` {#void-db-execute}

```
void db execute <sql> [--json]
void db execute --file <path> [--json]
void db execute --remote <sql> [--yes] [--json]
void db execute --remote --file <path> [--yes] [--json]
```

Run ad-hoc SQL against the database. Provide SQL inline or from a file. A statement that returns rows prints them as a formatted table, and statements that change data print nothing. SQL with several statements runs as a script without printed results. Pass `--json` to get every statement's rows.

By default, targets the local database. Pass `--remote` to run against the deployed database selected in `.void/project.json`:

- **Void platform D1 projects**: routes the query through the selected platform's registered proxy using your auth token.
- **Direct Cloudflare D1 projects**: invokes Cloudflare against the pinned D1 binding from `void.config.ts` or `void.lock.json`.
- **Hosted PostgreSQL and MySQL projects**: fetches the stored connection string from the platform and connects directly.
- **Direct Cloudflare PostgreSQL and MySQL projects**: uses `DATABASE_URL` from the current shell; Cloudflare cannot return the password from Hyperdrive.

On direct Cloudflare D1 deployments, a `--file` larger than 100 KB runs as a D1 import: Void waits for it to finish, the database cannot serve queries until then, and query rows are not printed. Smaller files print rows like inline SQL.

For destructive statements (`DELETE`, `UPDATE`, `DROP`, etc.) when running in a TTY, you will be prompted to confirm before the query is sent to the deployed database. A TTY also asks before a D1 import, whatever the file contains. Pass `--yes` to skip the prompt. Non-TTY environments (CI) never prompt, so `--yes` is optional there.

### JSON output {#void-db-execute-json}

Pass `--json` to write one JSON array to stdout, with an entry per SQL statement. Diagnostics go to stderr. On failure the command exits with a nonzero status and leaves stdout empty.

```sh
void db execute --json "select count(*) as total from users; select id from users limit 1"
```

```json
[
  {
    "results": [{ "total": 2 }],
    "success": true,
    "meta": { "changes": 0, "last_row_id": 0, "duration": 0.04 }
  },
  {
    "results": [{ "id": 1 }],
    "success": true,
    "meta": { "changes": 0, "last_row_id": 0, "duration": 0.02 }
  }
]
```

In the example above, the first entry contains the count and the second contains the selected ID. Each entry has the same fields as a D1 result or `wrangler d1 execute --json`:

- `results` contains the rows, or an empty array if the statement returned none.
- `success` is `true` for a statement that ran.
- `meta` contains the database’s statement metadata. Local D1 reports `changes`, `last_row_id`, and `duration`. Remote D1 returns the D1 API’s values. PostgreSQL reports `command` and `rowCount`. MySQL reports `affectedRows` and `insertId` for writes.

When reading results from a script, use these representations:

| Database value                                      | JSON output                                         |
| --------------------------------------------------- | --------------------------------------------------- |
| SQL `NULL`, text, ordinary numbers                  | `null`, strings, and numbers                        |
| Binary data                                         | An array of bytes                                   |
| Integers outside the safe range (±9007199254740991) | A string containing the digits                      |
| Non-finite numbers                                  | `"Infinity"`, `"-Infinity"`, or `"NaN"`             |
| PostgreSQL `bigint` and `numeric`                   | Strings, including inside arrays                    |
| Numbers inside PostgreSQL `json` or `jsonb`         | JSON numbers with the digits returned by PostgreSQL |
| MySQL dates and times                               | Strings such as `"2024-01-02 03:04:05.123456"`      |

A MySQL `CALL` can return several result sets. Their rows appear together in one entry. This also applies to a prepared `CALL` and to MariaDB compound statements such as `BEGIN NOT ATOMIC … END` or `IF … END IF` run outside a stored program.

`--json` is not available for a direct Cloudflare D1 import of a file larger than 100 KB, which returns no rows. On a Void platform D1 database, `--remote --json` runs one statement per command; a `CREATE TRIGGER` counts as one statement. On MySQL, `--json` stops without running anything when it cannot tell which results belong to which statement:

- Prepare statements from quoted SQL before executing them. After a `CALL`, prepare the statement again. Omit `--json` when preparing from a variable such as `@sql`.
- Set `sql_mode` to a quoted list such as `'ANSI_QUOTES'` or change it in a separate command if ambiguous backslash escaping prevents JSON output.

## `void db migrate` {#void-db-migrate}

```
void db migrate [--remote]
```

Apply pending migrations to the local database. To allow a destructive migration, add `-- void:allow-destructive` on its own line in the SQL file.

Pass `--remote` to apply pending migrations to the saved target. Hosted projects require a Void login and link. Direct Cloudflare D1 projects use the binding's configured migration directory, table, and pattern. The D1 binding must set `migrations_dir`. Direct PostgreSQL and MySQL projects use the shell `DATABASE_URL`.

## `void db studio` {#void-db-studio}

```
void db studio [--remote]
```

Browse and edit your data in [Drizzle Studio](https://orm.drizzle.team/docs/drizzle-kit-studio).

By default, targets the local database. Pass `--remote` to open Studio against the deployed database:

- **Hosted PostgreSQL and MySQL projects**: fetch the stored connection string from the platform and open Studio against it. If the URL isn't stored yet, run `void db set-url` first.
- **Direct Cloudflare PostgreSQL and MySQL projects**: use `DATABASE_URL` from the current shell.
- **D1 projects**: use `void db execute --remote` to query the deployed database.

## `void db restore` {#void-db-restore}

```
void db restore --bookmark <bookmark> [--platform cloudflare] [--yes]
void db restore --timestamp <iso-time> [--platform cloudflare] [--yes]
```

Restore a directly deployed Cloudflare D1 database using [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/). Use the bookmark printed before deployment migrations, or an ISO 8601 timestamp with a timezone, such as `2026-10-16T09:30:00Z`.

Time Travel keeps 7 days of history on Workers Free and 30 days on Workers Paid. Reverse older migrations with a new migration.

Restoring discards every write made after the selected point. Void asks for confirmation and prints a command to undo the restore afterward. Pass `--yes` for scripts and CI.

To recover from a bad migration:

1. Roll back the code with [`void project rollback`](./project.md#void-project-rollback-deployid) if the live version needs the newer schema.
2. Restore the database using the printed bookmark.
3. Fix or remove the failed migration before deploying again. The restore also rewinds migration history, so the next deploy reapplies pending files.

For a one-off Cloudflare deployment, add `--platform cloudflare` to restore, rollback, and deploy commands.

## `void db upgrade` {#void-db-upgrade}

Move migrations written by drizzle-kit 0.x (flat `.sql` files and `meta/_journal.json`) to one folder per migration. A migration listed in `meta/_journal.json` moves to `<timestamp>_<name>/migration.sql`, with the time of its journal entry. A flat file without a journal keeps its name: `0001_create_notes.sql` moves to `0001_create_notes/migration.sql`. Other `void db` commands, `void gen migration` and `void deploy` stop with a hint until you run it once.

The command also renames the applied-migration records of the local database and the deployed database, so nothing runs twice:

- Linked Void platform projects: sign in first.
- Direct Cloudflare deploys on D1: uses your Cloudflare login.
- Direct Cloudflare deploys on PostgreSQL or MySQL: set `DATABASE_URL` in the shell to the production database.

If the command stops, for example because a database cannot be reached or `drizzle-kit up` fails, fix the problem and run it again. It continues from where it stopped and only renames the records that still use old names. Commit `db/migrations/`, including `void-upgrade.json`. Teammates then run `void db upgrade` to rename the records of their own local database. Until then, `void db status` shows those migrations as applied under their 0.x name.

On SQLite and D1, the command also lists the `.unique()` and `unique().on()` calls that drizzle-kit 0.x created as unique indexes, with the replacement for each. Replace each one with a `uniqueIndex` of the same name in the table's index callback, such as `(table) => [uniqueIndex('users_email_unique').on(table.email)]`, before the next `void db generate`. Otherwise drizzle-kit 1.0 rebuilds the table. PostgreSQL and MySQL keep their unique constraints, so keep `.unique()` there.

The drizzle-orm 0.x `relations()` helper is gone in drizzle-orm 1.0, and the command warns when the schema still imports it from `drizzle-orm`. Replace all `relations(table, ...)` exports with one `relations` export built by `defineRelations` from `void/db`. Each table becomes a key, `many(posts)` becomes `r.many.posts()`, and `one(users, { fields: [posts.userId], references: [users.id] })` becomes `r.one.users({ from: r.posts.userId, to: r.users.id })`. See [Relational queries](../../guide/database.md#relational-queries) for a full example.

## `void db connect` {#void-db-connect}

Connect an existing PostgreSQL/MySQL database or provision one through an adapter:

```sh
void db connect 'postgresql://user:password@host/database'
NEON_API_KEY=... void db connect --provider neon --name my-app
void db connect --provider @acme/void-db-provider --region region-id
```

The command saves `DATABASE_URL` in `.env`. When authenticated with a linked Void project, it also updates the encrypted deployment URL; pass `--local-only` to skip that sync. `neon` is built in. Other adapters are project dependencies or local modules exporting a `DatabaseProviderAdapter` from `void/database-provider`.

Provider-created credentials are never printed. For direct Cloudflare deploys, configure the same URL as a protected `DATABASE_URL` in the shell or CI environment that runs deploy.

For an existing PostgreSQL database migrated by Drizzle, [adopt its applied migration history](../../guide/database.md#adopt-existing-drizzle) before the first Void deployment.

## `void db set-url` {#void-db-set-url}

Update the PostgreSQL or MySQL connection string for deployment. Available for projects with `"database": "pg"` or `"database": "mysql"`.

Prompts for a connection string and sends it to the platform API to create or update the Hyperdrive configuration.

## `void db export` {#void-db-export}

```
void db export [--output <path>] [--no-data] [--no-schema] [--table <name>]
```

Dump the local database as SQL. Outputs to stdout by default (pipeable), or to a file with `--output`.

Data exports preserve SQLite AUTOINCREMENT and PostgreSQL SERIAL and identity counters, including IDs consumed by deleted rows. SQLite schema exports include indexes, views, and triggers. PostgreSQL schema exports preserve column types, generated columns, identity definitions, serial sequences, constraints, and indexes. `--no-schema` restores counter values into an existing schema; `--no-data` starts counters at their schema-defined starting values.

For PostgreSQL schemas with views, triggers, custom types, functions, or standalone sequences, use `pg_dump` for a complete backup. `void db export` reports these objects before writing a schema dump.

| Flag              | Purpose                            |
| ----------------- | ---------------------------------- |
| `--output <path>` | Write to a file instead of stdout  |
| `--no-data`       | Schema only (no INSERT statements) |
| `--no-schema`     | Data only (no CREATE TABLE)        |
| `--table <name>`  | Export a single table              |
