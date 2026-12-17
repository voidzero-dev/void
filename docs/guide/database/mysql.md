---
description: 'Connect MySQL through Cloudflare Hyperdrive, then query it with Drizzle. Void applies your migrations on deploy.'
outline: deep
---

# MySQL

Connect your MySQL database through [Cloudflare Hyperdrive](https://developers.cloudflare.com/hyperdrive/), then define tables and query them with Drizzle. Void configures the connection and applies your migrations when you deploy.

## Configure

Set the dialect in `void.config.ts`:

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  database: 'mysql',
});
```

Add a direct connection for local development:

```dotenv
DATABASE_URL=mysql://user:password@host:3306/app
```

Void reads `.env` for the dev server and `void db` commands. In production, the Worker connects through the inferred `HYPERDRIVE` binding.

## Define a schema

```ts
// db/schema.ts
import { int, mysqlTable, text, timestamp } from 'void/schema-mysql';

export const messages = mysqlTable('messages', {
  id: int('id').autoincrement().primaryKey(),
  text: text('text').notNull(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});
```

`void gen model` generates MySQL builders automatically when the project uses the MySQL dialect.

## Migrations

After changing `db/schema.ts`, generate the SQL, apply it locally, then deploy:

```sh
void db generate
void db migrate
void deploy
```

`void db generate` doesn't create triggers. Write them in a migration from [`void gen migration`](../../reference/cli/generate.md#void-gen-migration), with a `--> statement-breakpoint` line after each statement.

### Auth date columns

If an auth field stores a birthday, you may need to save dates before 1970. Set `database.authDateType` to `"datetime"` to generate `DATETIME(3)` columns. New MySQL starters already use this setting. If you omit it, Void generates `TIMESTAMP(3)`.

To switch an existing database, run `void db generate` and review the migration. Try it on a copy of the database in the same session time zone as your app. Check your stored dates, including session expirations, before committing the migration and applying it with `void db migrate`.

### Applying migrations on Cloudflare

For direct Cloudflare deploys, export the production `DATABASE_URL` in the shell running `void deploy --platform cloudflare`. Void uses it to provision Hyperdrive and apply pending checked-in migrations before uploading the Worker; it is not written to the Worker config.

If two commands try to migrate the same database, one waits for the other. This includes deploys from different projects, `void db migrate`, `void db reset`, the reset before `void db seed`, and Better Auth table changes.

A command using `DATABASE_URL` waits about 20 seconds. A deploy to a Void platform waits about two minutes. If the wait times out, let the first run finish and retry.

### Failed migrations {#failed-migrations}

If a migration fails, the error names the file. On a single shard, a data-only migration rolls back. MySQL commits schema changes such as `CREATE TABLE` and `ALTER TABLE` immediately, so earlier statements in a failed file can still be in effect.

On a sharded Vitess keyspace, including a sharded PlanetScale database, also check which shards committed. A failed commit on one shard does not undo successful commits on the others.

To recover, undo the applied statements, fix the file, then run `void db migrate` or `void deploy` again:

```sh
void db execute "DROP TABLE comments"
void db execute --remote "DROP TABLE comments" # deployed database
```

MySQL rejects `IF NOT EXISTS` on `ADD COLUMN` and `CREATE INDEX`, so undoing a statement is usually simpler than making it safe to rerun. Small migrations leave less to undo.

## Database commands

`void db push`, `generate`, `migrate`, `status`, `reset`, `seed`, `execute`, `studio`, `export`, `rename-migrations`, and `set-url` all understand MySQL. Local commands use `DATABASE_URL` from `.env`; `--remote` execution and Studio use the encrypted URL stored for a linked Void project.
