---
description: 'Query D1, PostgreSQL, or MySQL with the Drizzle client from void/db, and seed data from a script.'
outline: deep
---

# Database and Seeding {#database}

Imported from `"void/db"`. The `db` export is a [Drizzle ORM](https://orm.drizzle.team) instance for the configured database dialect: [Cloudflare D1](https://developers.cloudflare.com/d1/) by default, PostgreSQL with `"database": "pg"`, or MySQL with `"database": "mysql"`.

## `db` {#db}

Default Drizzle instance, pre-wired with your schema from `db/schema.ts`.

```ts
import { users } from '@schema';
import { db } from 'void/db';

const allUsers = await db.select().from(users).all();
```

`db` uses your configured dialect and schema.

- D1 projects resolve the `DB` binding and expose `DrizzleD1Database<Schema>`.
- PostgreSQL projects use `DATABASE_URL` during local development and Hyperdrive's `connectionString` in production, exposing `NodePgDatabase<Schema>`.
- MySQL projects use the same connection sources and expose `MySql2Database<Schema>`.

## `createDb(database)` {#createdb-database}

Creates a Drizzle instance for the active dialect.

For D1 projects, pass a specific D1 binding. Use this when you have multiple D1 databases or need a non-default binding.

```ts
import { env } from 'cloudflare:workers';
import { createDb } from 'void/db';

const db = createDb(env.MY_OTHER_DB);
```

For a fresh D1 read, pass `{ session: 'first-primary' }` and create the client inside the request. The default, `'first-unconstrained'`, allows the first query to use a replica. Both keep your schema and query types. See [Avoid stale reads with a primary-first session](../../guide/database/d1.md#reading-from-the-primary).

The `session` option also accepts `{ bookmark }` to resume from a D1 bookmark from a previous request. Use `getBookmark(client)` after queries to obtain the bookmark string to return to your client. See [Using `createDb`](../../guide/database/d1.md#using-createdb) for an example.

For PostgreSQL and MySQL projects, pass a connection string.

```ts
import { createDb } from 'void/db';

const db = createDb('postgres://user:password@host:5432/app');
```

In a Durable Object, a query inside `storage.transaction()` or `blockConcurrencyWhile()` hangs if its connection was opened before the callback. After 30 seconds, Cloudflare resets the object with `A call to blockConcurrencyWhile() in a Durable Object waited for too long`. Create the client inside the callback. Its connection closes when it has been idle for 10 seconds on PostgreSQL or 60 seconds on MySQL. See [Query PostgreSQL or MySQL in a storage transaction](../../guide/durable-state.md#query-in-a-storage-transaction).

**Signature:**

```ts
// D1
type DbSessionStart = 'first-primary' | 'first-unconstrained' | { bookmark: string };

function createDb(
  d1: D1Database,
  options?: { session?: DbSessionStart },
): DrizzleD1Database<Schema>;

// PostgreSQL
function createDb(connectionString: string): NodePgDatabase<Schema>;

// MySQL
function createDb(connectionString: string): MySql2Database<Schema>;
```

## `setSession(start)` {#setsession}

Call `setSession()` in middleware to choose where the current request’s first D1 query can run. Set it before reading any property on `db`, including `db.$client`. Use one of these starting values:

| Value                   | First query                                                                                                            |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `'first-primary'`       | Read from the primary.                                                                                                 |
| `{ bookmark }`          | Read from a database at least as up to date as the bookmark. Use the string from `getBookmark()` on the same database. |
| `'first-unconstrained'` | Allow a replica when you have no incoming bookmark. This preserves a stronger requirement set by earlier middleware.   |

Until the first access to `db`, you can replace the starting value. Once the session is open, you can repeat the original value, pass `'first-unconstrained'`, or supply a bookmark no newer than the current one. A request for a stronger guarantee throws. Use `createDb(binding, { session })` for a separate session.

The setting applies only to the default `db` for this request. Store bookmarks separately for each database and clear them when you switch databases.

```ts
function setSession(start: DbSessionStart): void;
```

## `getBookmark(client?)` {#getbookmark}

D1 only. Return the default request session's bookmark, or pass a client returned by `createDb()` to read that client's bookmark. Returns `null` when no bookmark is available. Reading the default bookmark does not open a database session.

Await consistency-critical database work before capturing the bookmark you send to the client. Deferred or background queries that finish after capture are not guaranteed to be reflected in that bookmark.

```ts
function getBookmark<TSchema extends Record<string, unknown>>(
  client?: DrizzleD1Database<TSchema>,
): D1SessionBookmark | null;
```

`setSession()` and the no-argument `getBookmark()` work in a Void app’s routes, pages, middleware, jobs and queue consumers. For a framework-owned endpoint, such as an Astro API route, use an [explicit client](../../guide/database/d1.md#using-createdb) instead.

For cookie and header middleware, a browser fetch wrapper, and guidance on combining both transports, see [See your writes in subsequent requests](../../guide/database/d1.md#cross-request-bookmarks).

## Query Operators {#query-operators}

`void/db` re-exports commonly used [Drizzle operators](https://orm.drizzle.team/docs/operators) so you never need to depend on `drizzle-orm` directly:

```ts
import { db, eq, and, or, desc, like, inArray, sql } from 'void/db';
```

**Full list:** `sql`, `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `and`, `or`, `not`, `desc`, `asc`, `like`, `ilike`, `notLike`, `inArray`, `notInArray`, `isNull`, `isNotNull`, `between`, `notBetween`, `exists`, `notExists`, `count`, `sum`, `avg`, `min`, `max`.

Use the exported Drizzle types `SQL`, `SQLWrapper`, `AnyColumn`, and `BatchItem` to type query helpers and batches:

```ts
import { posts } from '@schema';
import { db, sql, type BatchItem, type SQL, type SQLWrapper } from 'void/db';

function contains(column: SQLWrapper, text: string): SQL {
  return sql`instr(${column}, ${text}) > 0`;
}

// D1 only: `db.batch()` takes at least one query.
const writes: [BatchItem<'sqlite'>, ...Array<BatchItem<'sqlite'>>] = [
  db.update(posts).set({ published: true }).where(contains(posts.title, 'void')),
];
await db.batch(writes);
```

## Seeding {#seeding}

Imported from `"void/seed"`.

### `defineSeed(fn)` {#defineseed-fn}

Identity helper for programmatic seed modules used by `void db seed`.

```ts
import { defineSeed } from 'void/seed';

export default defineSeed<typeof import('./schema')>(async ({ db, schema }) => {
  await db.insert(schema.users).values([
    { name: 'Alice', email: 'alice@example.com' },
    { name: 'Bob', email: 'bob@example.com' },
  ]);
});
```

The callback receives:

- `dialect`: `"sqlite"`, `"postgresql"`, or `"mysql"`
- `db`: a local Drizzle instance for the active dialect
- `schema`: the exports from `db/schema.ts` or `db/schema/`

Seed modules can export either `default` or a named `seed` function.
