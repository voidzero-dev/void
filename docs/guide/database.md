---
description: 'Define tables in TypeScript and query them with Drizzle. Use the same schema with D1, PostgreSQL, or MySQL.'
outline: deep
---

<script setup>
const dbFileItems = [
  {
    name: "db/",
    children: [
      { name: "schema.ts", description: "Table definitions (source of truth)" },
      {
        name: "schema/",
        description: "Split schema files (optional)",
        children: [
          { name: "users.ts" },
          { name: "posts.ts" },
        ],
      },
      {
        name: "migrations/",
        description: "Generated SQL migration files",
        children: [
          { name: "20260410161500_create_users.sql" },
          { name: "20260410161501_add_posts.sql" },
        ],
      },
      { name: "seed.ts", description: "Programmatic seed script (optional)" },
      { name: "seed.sql", description: "Raw SQL seed file (optional alternative)" },
    ],
  },
]
</script>

# Database

Define your tables in TypeScript, then query them with `db` from `void/db`. Void includes [Drizzle ORM](https://orm.drizzle.team) and configures the connection, so you can use the same schema and query workflow with D1, PostgreSQL, or MySQL.

<FileTree :items="dbFileItems" default-expanded />

## Choosing a Dialect

Choose a database during `void init`, or set `database` in `void.config.ts`:

|            | [D1 (SQLite)](./database/d1) | [PostgreSQL](./database/postgresql) | [MySQL](./database/mysql) |
| ---------- | ---------------------------- | ----------------------------------- | ------------------------- |
| Config     | Default                      | `"database": "pg"`                  | `"database": "mysql"`     |
| Managed by | Void                         | Bring your own database             | Bring your own database   |
| Connection | Automatic D1 binding         | Hyperdrive                          | Hyperdrive                |

A Void platform keeps Hyperdrive query caching off for your database connection, so reads reflect completed writes. An existing connection is updated on the project's next deploy.

## Schema Definition

Define your tables in `db/schema.ts` using column helpers from `void/schema-d1`, `void/schema-pg`, or `void/schema-mysql`.

::: code-group

```ts [SQLite (D1)]
// db/schema.ts
import { sql } from 'void/db';
import { sqliteTable, text, integer } from 'void/schema-d1';

export const users = sqliteTable('users', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  role: text('role').notNull().default('user'),
  createdAt: text('created_at')
    .notNull()
    .default(sql`(datetime('now'))`),
});
```

```ts [PostgreSQL]
// db/schema.ts
import { pgTable, serial, text, timestamp } from 'void/schema-pg';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  role: text('role').notNull().default('user'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});
```

```ts [MySQL]
// db/schema.ts
import { int, mysqlTable, text, timestamp } from 'void/schema-mysql';

export const users = mysqlTable('users', {
  id: int('id').autoincrement().primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});
```

:::

The schema helpers are included in `void`. You can write tables yourself or generate a starting point with `void gen model`.

You can also split your schema across multiple files under `db/schema/` and re-export from a barrel file:

```ts
// db/schema/users.ts
export const users = ...;

// db/schema/posts.ts
export const posts = ...;

// db/schema.ts (barrel)
export * from "./schema/users";
export * from "./schema/posts";
```

### Column casing

By default, a column declared without a name, such as `createdAt: timestamp()`, uses its key as the column name. Set `database.casing` to `'snake_case'` to store these columns as `created_at` instead. It applies to `void/db` queries and to `void db` commands such as `generate`, `push`, and `seed`. Columns with an explicit name, such as `text('created_at')`, keep that name.

```ts
// void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  database: { dialect: 'pg', casing: 'snake_case' },
});
```

```ts
// db/schema.ts
import { pgTable, serial, text, timestamp } from 'void/schema-pg';

export const posts = pgTable('posts', {
  id: serial().primaryKey(),
  title: text().notNull(),
  createdAt: timestamp().notNull().defaultNow(), // created_at
});
```

Omit `dialect` for D1. If your database already has tables, run `void db generate` after you change `casing` and review the migration before you apply it.

### Triggers <Badge type="tip" text="D1" /> {#triggers}

Drizzle can't declare SQLite triggers, and drizzle-kit doesn't track them in migrations ([drizzle-team/drizzle-orm#843](https://github.com/drizzle-team/drizzle-orm/issues/843)). When drizzle-kit rebuilds a table, it also deletes that table's triggers without a warning ([drizzle-team/drizzle-orm#6693](https://github.com/drizzle-team/drizzle-orm/issues/6693)). `sqliteTrigger` is Void's own addition for this, and `void db generate` keeps your triggers through table rebuilds.

Declare SQLite triggers in your schema with `sqliteTrigger`. `void db generate` writes the `CREATE TRIGGER` statements into the same migration as your table changes, and updates them when you change the declaration.

```ts
// db/schema.ts
import { sql } from 'void/db';
import { integer, sqliteTable, sqliteTrigger, text } from 'void/schema-d1';

export const posts = sqliteTable('posts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
  updatedAt: text('updated_at'),
});

export const postsTouch = sqliteTrigger('posts_touch', {
  on: posts,
  timing: 'after',
  event: 'update',
  of: [posts.title],
  run: ({ NEW }) =>
    sql`UPDATE ${posts} SET ${posts.updatedAt} = datetime('now') WHERE ${posts.id} = ${NEW.id}`,
});
```

Export each trigger from your schema, as you do tables. `NEW` and `OLD` refer to the row being written, with your table's columns. An `'insert'` trigger gets `NEW`, a `'delete'` trigger gets `OLD`, and an `'update'` trigger gets both, matching the rows SQLite lets each trigger read. Run `void db generate`, then rename a post: its `updated_at` changes.

Columns render without their table name. In a correlated subquery, `${posts.authorId} = ${counts.authorId}` therefore names the inner table's column on both sides; write the outer side as `${NEW.authorId}`.

| Option   | Value                                                                                 |
| -------- | ------------------------------------------------------------------------------------- |
| `on`     | The table the trigger watches                                                         |
| `timing` | `'before'` or `'after'`                                                               |
| `event`  | `'insert'`, `'update'` or `'delete'`                                                  |
| `of`     | Optional. For `'update'`, only fire when these columns change                         |
| `when`   | Optional. A function of the rows that returns the `WHEN` condition                    |
| `run`    | A function of the rows that returns the statements, as one `sql` template or an array |

#### Triggers from a package

A package can return triggers for your tables. Export them from your schema:

```ts
// db/schema.ts
import { integer, sqliteTable, text } from 'void/schema-d1';
import { eventTriggers } from 'your-events-package';

export const posts = sqliteTable('posts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
});

export const [postInserted, postUpdated, postDeleted] = eventTriggers(posts, {
  topic: 'post',
  key: 'id',
});
```

The package builds them with `sqliteTrigger`, so `void db generate` treats them like triggers you write yourself.

When `event` is a variable instead of a literal, as in a loop over events, TypeScript can't tell which rows the callbacks get. Annotate them with `SQLiteTriggerRows`, and check which row is there:

```ts
// db/schema.ts
import { sql } from 'void/db';
import { integer, sqliteTable, sqliteTrigger, text } from 'void/schema-d1';
import type { SQLiteTriggerRows } from 'void/schema-d1';

export const posts = sqliteTable('posts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
});

export const changes = sqliteTable('changes', {
  postId: integer('post_id').notNull(),
  event: text('event').notNull(),
});

export const [postInserted, postUpdated, postDeleted] = (
  ['insert', 'update', 'delete'] as const
).map((event) =>
  sqliteTrigger(`posts_${event}`, {
    on: posts,
    timing: 'after',
    event,
    run: (rows: SQLiteTriggerRows<typeof posts, typeof event>) => {
      const row = 'NEW' in rows ? rows.NEW : rows.OLD;
      return sql`INSERT INTO ${changes} (post_id, event) VALUES (${row.id}, ${sql.raw(`'${event}'`)})`;
    },
  }),
);
```

#### How migrations handle triggers

Generated triggers are marked `-- void:managed`. A changed trigger is dropped and recreated in the same migration. When a table change rebuilds a table, Void recreates that table's triggers after it. Removing or renaming a trigger is a destructive change: add `-- void:allow-destructive` to the migration after reviewing it.

**Existing triggers.** If earlier migrations already create a trigger, declare it with the same definition. Your next `void db generate` adopts it without creating it twice. Triggers you don't declare are left in place, and put back when a table change rebuilds their table.

`void db push` creates, updates and removes declared triggers in your local database as well. If the push fails or you abort it, your triggers stay as they were.

PostgreSQL and MySQL don't support `sqliteTrigger`. Write their triggers in a migration from [`void gen migration`](#hand-written-migrations).

## Querying

Void re-exports all common [Drizzle query operators](https://orm.drizzle.team/docs/select) from `void/db` so you don't need to install `drizzle-orm` separately. Import `db` from `void/db` and your tables from `@schema`:

```ts
import { users } from '@schema';
import { db } from 'void/db';
```

::: info What is `@schema`?
`@schema` is a Vite path alias that the Void plugin configures automatically. It points to your `db/schema.ts` file, or `db/schema/` if you split tables across files. You can just use it to import table definitions.
:::

### List rows

```ts
const allUsers = await db.select().from(users);
```

### Filter with `where`

```ts
import { users } from '@schema';
import { db, eq, and, or } from 'void/db';

const user = await db.select().from(users).where(eq(users.id, 1));

const admins = await db
  .select()
  .from(users)
  .where(and(eq(users.role, 'admin'), eq(users.name, 'Alice')));

const result = await db
  .select()
  .from(users)
  .where(or(eq(users.role, 'admin'), eq(users.role, 'editor')));
```

### Insert

```ts
await db.insert(users).values({
  name: 'Alice',
  email: 'alice@example.com',
});

const [created] = await db
  .insert(users)
  .values({ name: 'Bob', email: 'bob@example.com' })
  .returning();

await db.insert(users).values([
  { name: 'Alice', email: 'alice@example.com' },
  { name: 'Bob', email: 'bob@example.com' },
]);
```

### Update

```ts
await db.update(users).set({ role: 'admin' }).where(eq(users.id, 1));

const [updated] = await db.update(users).set({ role: 'admin' }).where(eq(users.id, 1)).returning();
```

### Delete

```ts
await db.delete(users).where(eq(users.id, 1));
```

### Column selection

```ts
const names = await db.select({ name: users.name, email: users.email }).from(users);
// names: { name: string; email: string }[]
```

### Ordering and pagination

```ts
import { users } from '@schema';
import { db, desc } from 'void/db';

const page = await db.select().from(users).orderBy(desc(users.createdAt)).limit(10).offset(20);
```

### Joins

```ts
import { users, posts } from '@schema';
import { db, eq } from 'void/db';

const results = await db
  .select({
    id: posts.id,
    title: posts.title,
    author: users.name,
  })
  .from(posts)
  .innerJoin(users, eq(posts.userId, users.id));
```

### Relational queries

If your schema defines [relations](https://orm.drizzle.team/docs/relations), you can use Drizzle's relational query API:

```ts
const usersWithPosts = await db.query.users.findMany({
  with: { posts: true },
});
```

## Seeding

Use `void db seed` to reset your local database, re-apply migrations, and then run a seed file.

Use `db/seed.ts` for a programmatic seed or `db/seed.sql` for SQL. JavaScript and `.mts` / `.mjs` files also work. If more than one seed file exists, choose one with `--file <path>`.

### Programmatic seeding

Use `db/seed.ts` when you want to generate seed data in code. Export a default function or a named `seed` function.

You can use your app’s TypeScript aliases in seed files and schema modules. For example, import a table from `@schema` just as you would in a route. Dynamic `import()` works too. If your `tsconfig.json` extends `.void/tsconfig.json`, run `void prepare` before seeding a fresh checkout.

```ts
// db/seed.ts
import { defineSeed } from 'void/seed';

export default defineSeed<typeof import('./schema')>(async ({ db, schema }) => {
  const rows = Array.from({ length: 100 }, (_, i) => ({
    text: `Seed message ${i + 1}`,
  }));

  await db.insert(schema.messages).values(rows);
});
```

The seed context includes:

- `dialect`: `"sqlite"`, `"postgresql"`, or `"mysql"`
- `db`: a Drizzle instance for the local database
- `schema`: the exports from your `db/schema.ts` or `db/schema/` modules

### SQL seeding

If you prefer raw SQL, keep using `db/seed.sql`:

```sql
INSERT INTO messages (text) VALUES ('Hello from SQL');
```

## Testing {#testing}

To run queries against a migrated local D1 database in Vitest, use `createTestEnv()` from `void/testing`. See [Bindings](./testing.md#bindings) in Testing.

## Schema-Derived Validators

Derive request validators from your tables with `void/drizzle-zod`, `void/drizzle-valibot`, or `void/drizzle-arktype`. Add the validator after your table definition:

::: code-group

```ts [Zod]
// db/schema.ts
import { createInsertSchema } from 'void/drizzle-zod';

export const insertUserSchema = createInsertSchema(users, {
  name: (schema) => schema.min(1),
  email: (schema) => schema.email(),
});
```

```ts [Valibot]
// db/schema.ts
import { pipe, minLength, email } from 'valibot';
import { createInsertSchema } from 'void/drizzle-valibot';

export const insertUserSchema = createInsertSchema(users, {
  name: (schema) => pipe(schema, minLength(1)),
  email: (schema) => pipe(schema, email()),
});
```

```ts [ArkType]
// db/schema.ts
import { type } from 'arktype';
import { createInsertSchema } from 'void/drizzle-arktype';

export const insertUserSchema = createInsertSchema(users, {
  name: type('string > 0'),
  email: type('string.email'),
});
```

:::

`createInsertSchema` generates a validator that matches `$inferInsert`. Columns with defaults or auto-increments become optional, while `NOT NULL` columns stay required. The optional second argument lets you refine individual columns, either with a callback that receives the generated schema or by passing a type directly to override a field.

Use the derived schema in your route handlers with [`withValidator()`](./server-routing.md#validation):

```ts
// routes/api/users/index.ts
import { users, insertUserSchema } from '@schema';
import { defineHandler } from 'void';
import { db } from 'void/db';

export const POST = defineHandler.withValidator({
  body: insertUserSchema,
})(async (c, { body }) => {
  const [created] = await db.insert(users).values(body).returning();
  return created;
});
```

Three functions are available:

| Function             | Purpose                                                                       |
| -------------------- | ----------------------------------------------------------------------------- |
| `createInsertSchema` | Validates insert data, excluding auto-generated columns and applying defaults |
| `createSelectSchema` | Matches the shape of selected rows                                            |
| `createUpdateSchema` | Like insert but all fields are optional (partial update)                      |

Void already bundles the Drizzle adapters. Install the validator library itself if you use its direct APIs in your schema file:

```bash
npm install zod
# or
npm install valibot
# or
npm install arktype
```

## CLI Commands

| Command            | Purpose                                              |
| ------------------ | ---------------------------------------------------- |
| `void db push`     | Apply schema changes locally without migration files |
| `void db generate` | Generate SQL migrations                              |
| `void db migrate`  | Apply pending migrations locally                     |
| `void db status`   | Check schema drift and pending migrations            |
| `void db seed`     | Reset the local database and run a seed file         |

See the [CLI reference](../reference/cli/database.md#database) for connection setup, SQL execution, Studio, exports, and other commands.

### Catch a missing migration in CI {#migrations-in-ci}

If you change `db/schema.ts` and forget `void db generate`, `void deploy` stops. Run `void db status` in CI to find out on the pull request instead:

```yaml [.github/workflows/ci.yml]
- run: npx void db status
```

The step needs no login and no database. Pending migrations don't fail it.

When the migration is missing, the step fails and tells you to run `void db generate`. Commit everything the command writes in `db/migrations/`. That includes the `meta/` folder, where Drizzle keeps a list of your migrations and a snapshot of the schema after each one.

If your app has an `auth.ts`, the command runs it to find the auth tables. Set the variables that file needs in the CI step.

See [`void db status`](../reference/cli/database.md#void-db-status) for every check.

### Fix migrations after a merge or rebase {#merged-migrations}

If you didn't merge or rebase, a file is probably missing from your commit. Go back to the checkout where you ran `void db generate` and commit everything in `db/migrations/`, including `meta/`.

When two branches each added a migration, Drizzle can't continue from both. Keep the main branch's migrations and generate yours again. If you rebase or cherry-pick onto another branch, keep that branch's migrations instead.

1. Resolve the conflicts in `db/schema.ts`, so it has the changes you want to keep from both sides. For a cherry-pick, add only the change you picked.
2. Copy any SQL you wrote yourself out of your branch's migrations.
3. Delete the `db/migrations/` folder.
4. Restore the folder from the branch whose migrations you keep. While you merge `main` into your branch, that is:

   ```sh
   git restore --source=MERGE_HEAD -SW -- db/migrations
   ```

   In other cases, replace `MERGE_HEAD`:

   | Where you are                                                        | Source                                                        |
   | -------------------------------------------------------------------- | ------------------------------------------------------------- |
   | A rebase, a cherry-pick or a merge into `main` stopped at a conflict | `HEAD`                                                        |
   | You already committed the merge of `main`, or the rebase is done     | `origin/main...` after `git fetch`                            |
   | You already committed the cherry-pick, or the merge into `main`      | the commit before it: `HEAD~1` if you committed nothing since |

   The three dots after `origin/main` stand for the newest commit of `main` that your branch contains.

5. Run `void db generate`.
6. Add your own SQL back with [`void gen migration`](../reference/cli.md#void-gen-migration).
7. Run `void db status`, then commit, or continue the rebase or cherry-pick.

A rebase can stop at several commits. Follow the steps at each one. When the rebase is done, run `void db status` again. If it fails, follow the steps once more with `origin/main...` as the source.

Your local database may have run the old files. Run `void db reset` to start over with the new ones.

#### If a deployed database ran your old migrations {#merged-migrations-deployed}

A deployed database that ran your branch's files, such as a staging database, would run the same changes again from the new file. Void can't sort that out for you. To avoid it, merge `main` into your branch before you deploy the branch to a database whose data you need.

If you don't need the data, start over with an empty database. How depends on where it is:

- **D1 on a Void platform:** delete the project and deploy it again. This also deletes the project's files, KV data, secrets, domains and deployments.

  ```sh
  void project delete my-app
  void deploy --platform void --project my-app
  ```

- **D1 on your own Cloudflare account:** delete the database. `void.lock.json` contains its name.

  ```sh
  npx wrangler d1 delete my-app-db
  ```

  In `void.lock.json`, remove the database from `d1_databases` under `resolved`. If `void.config.ts` has its `database_id`, remove that too. Then deploy, which creates a new database and applies every migration. Until then, requests that use the database fail.

  ```sh
  void deploy --platform cloudflare
  ```

- **PostgreSQL or MySQL:** set `DATABASE_URL` in `.env` to the deployed database. [`void db reset`](../reference/cli/database.md#void-db-reset) then drops its tables and applies every migration. Change `.env` back afterwards.

  ```sh
  void db reset
  ```

## Adopt an existing Drizzle PostgreSQL database {#adopt-existing-drizzle}

To use Void with a PostgreSQL database that Drizzle has already migrated, record its applied migrations before your first deployment:

1. Back up the database and pause deployments. Try the procedure on a restored copy first.
2. Set `database: 'pg'` in `void.config.ts`. Keep your existing schema, SQL filenames, and `db/migrations/meta/` directory. Do not regenerate or rename migrations during adoption.
3. Read Drizzle's migration history. The default table is `drizzle.__drizzle_migrations`; use your configured schema and table if different.

   ```sql
   SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY created_at;
   ```

   Match each row's `created_at` to `when` in `meta/_journal.json`, and its `hash` to the SQL file's SHA-256. Resolve any differences before continuing.

4. Save this as `adopt-void.sql`. Replace the example filenames with **only the migrations you verified as applied**, including `.sql`. Leave pending migrations out.

   ```sql [adopt-void.sql]
   BEGIN;
   CREATE TABLE IF NOT EXISTS _void_migrations (
     name TEXT PRIMARY KEY,
     applied_at TEXT NOT NULL
   );
   INSERT INTO _void_migrations (name, applied_at)
   VALUES
     ('0000_create_users.sql', CURRENT_TIMESTAMP::text),
     ('0001_add_email.sql', CURRENT_TIMESTAMP::text)
   ON CONFLICT (name) DO NOTHING;
   COMMIT;
   ```

5. Run the file with your PostgreSQL client, stopping on errors. Use the database and search path Void will use. This records the filenames without running their SQL or changing Drizzle's history.
6. Connect Void to the database and run `void db status`. Only new migrations should be pending. For direct Cloudflare deployments, set `DATABASE_URL` in the shell or CI environment that runs `void deploy`.

Repeat these steps for each database; development and production may have different migration histories. Keep Drizzle's history table, and use Void for future migrations.

## Change a table other tables reference on D1 {#d1-related-rows}

Changing a column's type, default, or `NOT NULL` makes SQLite drop and recreate its table. On D1, that would delete the rows that reference it with `onDelete: 'cascade'`. Migrations from `void db generate` keep those rows. Void refuses to apply an older or hand-written migration that would lose them, and says which files to change. See [Table rebuilds on D1](../reference/cli/database.md#void-db-generate-rebuilds) and [Migrations that would delete related rows](../reference/cli/database.md#void-db-migrate-related-rows).

## Hand-written migrations {#hand-written-migrations}

Deploy compares your Drizzle schema with the snapshots in `db/migrations/meta/`. If you have SQL migrations without this metadata, running `void db generate` would create another migration for the same tables.

To keep an existing migration history:

1. Make your Drizzle schema match the tables your SQL migrations create.
2. In a scratch copy of the project, remove `db/migrations/` and run `void db generate`.
3. Copy the generated `meta/` folder into your original migration directory. In `_journal.json`, replace `entries` with an entry for each existing SQL file in order. Use consecutive `idx` values starting at `0`, the file name without `.sql` as `tag`, increasing timestamps as `when`, and the generated entry's `version`. Set `breakpoints` to whether the file uses `--> statement-breakpoint` lines.
4. Rename the generated snapshot to `<prefix>_snapshot.json`, where `<prefix>` is the part of the last migration tag before its first `_`. For `001_create_users.sql`, use `001_snapshot.json`.

Review and commit the metadata, then run `void deploy` again. If no database has applied the SQL yet, you can instead replace it with migrations from `void db generate`.

On D1, declare triggers in your schema with [`sqliteTrigger`](#triggers) instead. For a D1 trigger you don't declare, and MySQL migrations containing triggers, procedures, functions or events, add a `--> statement-breakpoint` line after each complete SQL statement, including the trigger's closing `END;`. Keep the trigger body together.

## Scaffolding

The `void gen model` command generates dialect-appropriate `sqliteTable`, `pgTable`, or `mysqlTable` definitions.

```bash
void gen model posts title:string body:text published:boolean
```

This creates:

1. `db/schema/posts.ts`: a Drizzle table definition with `id`, `createdAt`, `updatedAt`, and your columns
2. Updates `db/schema.ts` with `export * from "./schema/posts"`
3. `routes/api/posts/index.ts`: `GET` for list and `POST` for insert with validation
4. `routes/api/posts/[id].ts`: `GET` by id with `404` handling

See the [CLI reference](../reference/cli/generate.md#code-generation) for the full list of generators.
