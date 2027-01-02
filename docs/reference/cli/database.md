---
description: 'Generate migrations, apply them, and update the local database from your Drizzle schema.'
outline: deep
---

# Database {#database}

## `void db push` {#void-db-push}

Apply your Drizzle schema directly to the development database without creating migration files. D1 updates the local database; PostgreSQL and MySQL use `DATABASE_URL` from `.env`.

On D1, push preserves migration history, including a custom Wrangler journal set with `migrations_table`. Tables you declare in your Drizzle schema remain managed by that schema. Push also creates the [triggers](../../guide/database.md#triggers) your schema declares and keeps triggers you created yourself.

Use this for quick schema iteration while prototyping. Before deploying, generate and review migration files with `void db generate`.

## `void db generate` {#void-db-generate}

Generate SQL migration files from schema changes.

Compares your schema with the last Drizzle snapshot and writes migrations under `db/migrations/`. It includes Void-managed auth tables and configured auth plugins, even without an application schema. Review and commit the generated files before deploying.

The command fails and writes nothing if two snapshots follow the same migration. That happens after [merging two branches that both added a migration](../../guide/database.md#merged-migrations).

For SQLite, Void checks that the migration history applies to a fresh database. If generation fails this check, the previous SQL, snapshots, and journal are restored. If an existing migration fails, repair that unapplied migration first: rerunning generation compares snapshots and does not repair existing SQL. Review the migration before you apply it: the check doesn't cover SQL you add or change yourself.

### Table rebuilds on D1 {#void-db-generate-rebuilds}

SQLite can't change a column's type, default, or `NOT NULL` in place. drizzle-kit copies the table, drops it, and renames the copy. D1 always enforces foreign keys, so the drop would delete the rows of tables that reference it with `onDelete: 'cascade'`, and clear references with `'set null'`.

`void db generate` keeps those rows. The migration copies every table below the rebuilt one aside, including tables that reference those, and puts the rows back after the rebuild. It lists them:

```
Tables (drizzle-kit)
  ~ users     rebuilt: name NOT NULL DEFAULT 'anon'
  ↻ comments  rows set aside while users is rebuilt
  ↻ posts     rows set aside while users is rebuilt
```

- The migration runs as one transaction. If any step fails, nothing changes.
- It writes every row of the tables it sets aside twice, and needs room for the copies. On a large database, check the [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) first.
- If the rows can't be kept, generation stops, names the tables, and restores your files. This happens when the change removes the primary key or unique column that other tables reference.
- If you remove a table that a table outside your schema still references, generation stops and names that table. Remove the reference first.

Files from earlier Void versions, and rebuilds you write yourself, don't set rows aside. Void [refuses to apply them](#void-db-migrate-related-rows) when rows could be lost.

On D1, generation also keeps [triggers](../../guide/database.md#triggers) in step with your schema:

- A new or changed trigger is written into the migration, after the table SQL. A changed trigger is dropped and recreated under the same name.
- When a table change rebuilds a table, which drops its triggers, Void drops them first and recreates them after the table SQL. Triggers you didn't declare are recreated from their original SQL.
- A trigger that earlier migrations already create with the same definition is adopted with one replace, not created twice.
- If only triggers changed, Void writes a `<timestamp>_triggers.sql` migration.
- Removing a trigger writes a `DROP TRIGGER` and prints a warning, since `void db migrate` treats it as destructive.

## `void db status` {#void-db-status}

Show applied and pending migrations locally and on the saved deployment target, then check your migration files the way `void deploy` does.

The command exits with status 1 and says what to do when:

- the SQL files in `db/migrations/` don't match the list in `meta/_journal.json`
- your schema, including Void-managed auth tables, has a change without a migration. Auth that only [`.dev.ts` routes](../structure.md) use doesn't count, because they aren't deployed.
- [two merged branches both added a migration](../../guide/database.md#merged-migrations)
- a migration is destructive and doesn't have `-- void:allow-destructive` on its own line
- a D1 migration can't be built, because it has statement breakpoints but no SQL statements, or controls the transaction itself, for example with `BEGIN` or `COMMIT`
- a migration pending on the deployed D1 database [would delete related rows](#void-db-migrate-related-rows)

If an older CLI generated tables for development-only auth, run `void db generate` to remove them. If those were your only tables and you have no schema file, first create `db/schema.ts` containing `export {};`. This tells Drizzle the deployed schema is empty. Review every `DROP TABLE`. Only if you intend to delete those tables and their data, add `-- void:allow-destructive` on its own line in the generated SQL file. Run `void db status` again.

Pending migrations alone exit with status 0. The checks work for D1, PostgreSQL, and MySQL. They need no login and no database, so you can [run them in CI](../../guide/database.md#migrations-in-ci). They don't change your migrations. If your app has an `auth.ts`, the command runs it, so set the variables that file reads.

The checks run for every app with a schema in `db/`. A direct Cloudflare deploy skips them for an app that doesn't use a database, so if you keep `db/schema.ts` for another tool, `void db status` can fail although that deploy works.

Whether a migration would delete related rows depends on what the deployed database has applied. To read that, Void needs a login and a linked project. Without them, it prints a warning and exits with status 0.

Direct Cloudflare PostgreSQL and MySQL projects use `DATABASE_URL` from the current shell for remote status. If the local or deployed database can't be read, or the system keychain is locked, Void warns and shows the rest.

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

Apply pending migrations to the local database. To allow a destructive migration, add `-- void:allow-destructive` on its own line in the SQL file. On D1, dropping and recreating a trigger with the same name in one migration is a replace, not a destructive change. Removing a trigger is destructive. Statements inside a trigger's body run later, not during the migration, so they don't count.

Pass `--remote` to apply pending migrations to the saved target. Hosted projects require a Void login and link. Direct Cloudflare D1 projects use the binding's configured migration directory, table, and pattern. The D1 binding must set `migrations_dir`. Direct PostgreSQL and MySQL projects use the shell `DATABASE_URL`.

On D1, `--remote` saves a restore point before it applies anything and prints the [`void db restore`](#void-db-restore) command for it. If it can't save one, it applies nothing. If a Void platform doesn't answer, the migrations may have been applied. The command then prints a `void db restore --timestamp` command, which can also discard writes from the second before the migrations. Run `void db status` before you run the migration again.

### Migrations that would delete related rows {#void-db-migrate-related-rows}

On D1, dropping a table deletes the rows that reference it with `onDelete: 'cascade'`, and clears references with `'set null'` or `'set default'`. A migration can't turn this off: D1 ignores `PRAGMA foreign_keys=OFF`. Void refuses a pending migration that would change other tables this way, and says what would happen to each:

```
These pending migrations would change rows in other tables:
  - 20260410161500_add_default.sql drops users: deletes rows in comments, posts; clears user_id in notes
```

`void db migrate`, `void db migrate --remote`, the dev server, and `void deploy` all check this before they apply anything, and [`void db status`](#void-db-status) reports it. How to continue depends on the migration:

- **Void generated it, and no database has applied it.** First copy any SQL you wrote yourself out of this migration and every later one, because generating again doesn't bring it back. Then delete the SQL file, its snapshot in `meta/`, its entry in `meta/_journal.json`, and the same for every later migration. Run `void db generate` again, which writes [a migration that keeps the rows](#void-db-generate-rebuilds), and add your own SQL back.
- **A teammate or another environment has applied it.** Don't delete or rename it, or that database will no longer match your files. Check out the commit that added the migration in a separate copy of the project, delete its files there, and run `void db generate`. Then replace the SQL in your original file with the new SQL. Databases that already applied the file don't run it again.
- **You only need it locally.** If you can lose your local data, `void db reset` applies every migration to a new database.
- **You want the change.** Make it yourself before the `DROP TABLE`, and only for the rows that reference the ones being removed. A post without a user isn't affected by the drop, so keep it. When the whole `users` table goes, that is:

  ```sql
  DELETE FROM posts WHERE user_id IS NOT NULL;
  UPDATE notes SET user_id = NULL WHERE user_id IS NOT NULL;
  ```

  Deleting the posts also deletes their comments. The error lists the tables that lose rows, and the columns that are cleared.

Applied migrations are not checked, and neither is a database that has no migrations yet. A `DELETE` that cascades is not refused. Locally, the migration runs if the related tables are empty, or if none of their rows hold a reference. Void can't see how many rows a remote database has, or what they hold, so there it refuses either way. Tables that the same run creates start empty and don't count.

The check runs your migration history in a temporary SQLite database. It fills each table with a made-up row, so a migration that only works on your real values, such as one that maps known names to numbers, can fail there. Void then applies it without this check.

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
void db restore --bookmark <bookmark> [options]
void db restore --timestamp <iso-time> [options]
```

Restore the deployed D1 database using [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/), on your own Cloudflare account or in a Void platform project. Use the bookmark printed before `void deploy` or `void db migrate --remote` applied migrations, or an ISO 8601 timestamp with a timezone, such as `2026-10-16T09:30:00Z`.

Time Travel keeps 7 days of history on Workers Free and 30 days on Workers Paid. On a Void platform, the plan of the platform's Cloudflare account counts. Reverse older migrations with a new migration.

Restoring discards every write made after the selected point. Void asks for confirmation and prints a command to undo the restore afterward. Pass `--yes` for scripts and CI. Cloudflare allows 10 restores of a database in 10 minutes.

To recover from a bad migration:

1. Roll back the code with [`void project rollback`](./project.md#void-project-rollback-deployid) if the live version needs the newer schema.
2. Restore the database using the printed bookmark.
3. Fix or remove the failed migration before deploying again. The restore also rewinds migration history, so the next deploy reapplies pending files.

For a one-off Cloudflare deployment, add `--platform cloudflare` to restore, rollback, and deploy commands.

On a Void platform, `--project <slug>` selects the project. Without it, the command uses `VOID_PROJECT`, then the linked project. The commands that `void deploy` and `void db migrate --remote` print always include it, so they restore the project whose bookmark they name.

PostgreSQL and MySQL have no restore point. Use your database provider's backups.

On a Void platform:

- You need permission to change the project's configuration: the collaborator, admin, or owner role. The platform's [audit log](../../guide/platform/administration/projects.md#project-audit-log) records who restored the database and the bookmark that undoes it. Only platform administrators can read it.
- While a deploy or rollback runs, the command stops without restoring. Run it again when that completes. If a deploy stopped halfway, the platform ends it, usually within 90 minutes.
- If Cloudflare or the platform doesn't confirm the restore, it may have finished. Check the data. To undo it, run the first command that Void prints. If that command has a `--timestamp`, it can also discard writes from the second before the restore. If you run the restore again, the undo command it prints only goes back to the restored data. Deploys, rollbacks, and migrations fail after an unconfirmed restore, usually for up to 10 minutes, also if you run it again and Cloudflare refuses.
- After a restore, `void project rollback` compares the database with the migration files of the deployment you roll back to. If the database doesn't list one of them, the command names it and asks you to confirm. If its tables are missing, requests that use them fail after the rollback. If Void can't read the database within 5 seconds, it compares with the list of migrations that it saved last, and says so.
- An older CLI doesn't send the names of the migration files. For its deployments, the command compares the migrations that were applied while the deployment was live.
- The command restores the database that the live deployment uses. The confirmation and the final message name its binding, also when the platform can't read that database. If the platform doesn't answer, the command restores nothing. Run it again. If you renamed the D1 binding, the project still has the earlier database too. When no live deployment says which one to use, the command fails before it changes anything. Deploy the app, then try again.
- The platform remembers which database a bookmark belongs to for 30 days. If you pass a bookmark of a database that the live deployment doesn't use, the command names both bindings and restores nothing. A `--timestamp` always restores the database of the live deployment, and so does a bookmark that the platform didn't save, such as one from Wrangler.
- If an older CLI [renamed migrations](#numbered-migrations) and you restore to a point before that, Void renames the migration records again. It can't do that for a rename that an older platform made, if the project has more than one D1 database, the migration was renamed more than once, or a second D1 binding was deployed right after the platform was upgraded. The old names then come back, and the next deploy would apply the renamed files again. Undo that restore with the command it printed, and restore to a point after the rename.
- If a restore finishes or another D1 database goes live after `void db migrate --remote` read which migrations are applied, that command applies nothing and fails. Run it again.
- An older CLI doesn't tell the platform which D1 database it read. If the project has more than one, for example because you renamed the binding, `void db migrate --remote` then applies nothing and fails. Update the CLI.
- An older platform can't restore a database. The command says so before it changes anything. Ask the platform's administrator to run `void platform upgrade`.

## Migrations with a number in their name {#numbered-migrations}

Older versions of Void named migrations `0001_name.sql`. These names keep working. New migrations have a timestamp and run after them, in a new database and in one that already has the older ones.

If you ran `void db rename-migrations` and it failed or was stopped, read [what to do](#unfinished-rename) first.

Don't rename a migration that was already applied. Void compares file names with the names that a database has recorded, so it would run the migration again.

Void compares file names as text, not as numbers. Names that start with `0` or `1` run before a timestamp. A name that starts with another digit can run after it: a new database runs `20261229000000_insert.sql` before `3_add.sql`. If your project has such names, run `void db status` each time you add a migration. It lists the migrations in the order they run. If the new one isn't last:

- **You wrote it yourself, and `meta/_journal.json` doesn't list it:** rename it before any database applies it, for example to `4_insert.sql`. After `9_name.sql`, continue with `9a_name.sql`, because `10_name.sql` would run first.
- **`meta/_journal.json` lists it:** keep its name. Drizzle can't continue from a renamed migration. A database that already has `3_add.sql` isn't affected. A new database runs the new migration first, which fails if it needs a table from `3_add.sql`.

### If `void db rename-migrations` failed or was stopped {#unfinished-rename}

Older versions of Void could change `0001_name.sql` to a timestamp with `void db rename-migrations`. That command was removed.

If it failed or was stopped, your files, your local database and the deployed database can have different names for the same migration. Applied migrations can then run again, or new databases can run them in another order. This can also be the case if you ran the command again and it finished.

- Don't deploy, start the dev server, or run any `void db` command except `void db status`.
- Don't run `void db rename-migrations` again with any version, even if its error says so.
- Keep every file in `db/migrations/`, with the name it has now.

Run `void db status`. It changes no files and no database. If it prints an error, don't follow the steps in it. They are for other problems, and some of them delete migrations. Then [open an issue](https://github.com/voidzero-dev/void/issues/new) with the output.

You can continue without an issue only if all of these are true, because then no database has the new names:

- Every file in `db/migrations/` still has its old name.
- `void db status` prints no error or warning.
- It shows every migration that ran before as `applied` under `local`, and also under `remote` if you deploy to a Void platform.

### If another checkout has the renamed files {#renamed-migrations}

If `void db rename-migrations` finished the first time you ran it, keep the new names and commit them. The database of another checkout can still have the old names, and would run the migrations again. Stop the dev server there before you pull the new files. Then, before you start it again or run `void db migrate`:

- **Local D1:** run `void db reset`. It deletes the data in your local database. If you need that data, [open an issue](https://github.com/voidzero-dev/void/issues/new) instead.
- **PostgreSQL or MySQL:** don't reset or migrate the database, because the `DATABASE_URL` in `.env` can be your deployed database. Run `void db status`. If it shows a migration as `pending` that already ran, [open an issue](https://github.com/voidzero-dev/void/issues/new).

## `void db connect` {#void-db-connect}

Connect an existing PostgreSQL/MySQL database or provision one through an adapter:

```sh
void db connect 'postgresql://user:password@host/database'
NEON_API_KEY=... void db connect --provider neon --name my-app
void db connect --provider @acme/void-db-provider --region region-id
```

The command saves `DATABASE_URL` in `.env`. When authenticated with a linked Void project, it also updates the encrypted deployment URL; pass `--local-only` to skip that sync. For a linked project, the saved login is checked before anything is provisioned, and the URL is saved in `.env` before the platform is updated. If that update fails, run `void db set-url` and paste the URL from `.env` instead of provisioning another database. `neon` is built in. Other adapters are project dependencies or local modules exporting a `DatabaseProviderAdapter` from `void/database-provider`.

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
