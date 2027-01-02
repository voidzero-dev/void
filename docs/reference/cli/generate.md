---
description: 'Scaffold a Drizzle table and the routes that list, create, and fetch a row.'
outline: deep
---

# Code Generation {#code-generation}

## `void gen model` {#void-gen-model}

```
void gen model <name> [columns...]
```

To add posts to a blog, generate the table and its API routes together.

```sh
void gen model posts title:string body:text published:boolean
```

The command creates the following files and updates your schema exports.

- `db/schema/posts.ts`: a table with `id`, `createdAt`, `updatedAt`, and your columns
- An export from `db/schema.ts`
- `routes/api/posts/index.ts`: `GET` for list and `POST` for insert with validation
- `routes/api/posts/[id].ts`: `GET` by id with `404` handling
- Regenerated types and TypeScript configuration in `.void/`

The generated routes automatically detect your validation library from `package.json` (`valibot`, `zod`, or `arktype`). If none is found, you will be prompted to choose one or skip validation. Run `void db push` to apply the schema locally, or `void db generate` to create migrations before deploying.

Use `title:string` for a required column or `subtitle:string?` for a nullable one. Supported types are `string`, `text`, `datetime`, `integer`, `boolean`, `real`, and `blob`. Give each column a unique name. Void supplies `id`, `created_at`, and `updated_at`.

Choose a model name you can use as a TypeScript variable, such as `posts` or `user_roles`. Start with a lowercase letter and use only lowercase letters, digits, and underscores.

To add a column to an existing `posts` table, edit `db/schema/posts.ts` and run `void db generate`. Running the model generator again stops as soon as it finds that schema file and leaves your files intact.

## `void gen migration` {#void-gen-migration}

```
void gen migration <name>
```

Create an empty migration file with a timestamp prefix (`YYYYMMDDHHMMSS`).

```sh
void gen migration add_avatar_to_users
# → db/migrations/20260410161500_add_avatar_to_users.sql
```

Migrations with a number instead of a timestamp, such as `0001_name.sql`, keep working. Don't rename them. If the number starts with `2` to `9`, such as `3_name.sql`, [check the order](./database.md#numbered-migrations) of your migrations.

## `void gen route` {#void-gen-route}

```
void gen route <path> [--methods get,post,...]
```

Create a route file with `defineHandler` exports. Defaults to GET.

```sh
void gen route api/health
void gen route api/users --methods get,post,delete
```

Creates `routes/<path>.ts` with an exported handler for each method. Supported methods: `get`, `post`, `put`, `patch`, `delete`.

## `void gen middleware` {#void-gen-middleware}

```
void gen middleware <name>
```

Create a numbered middleware file with `defineMiddleware` default export.

```sh
void gen middleware auth
# → middleware/01.auth.ts (or 02, 03, etc.)
```

The prefix is auto-detected from existing middleware files.

## `void gen ssr` {#void-gen-ssr}

```
void gen ssr [--react | --vue | --svelte | --solid]
```

Scaffold SSR entry points and a minimal App component for your framework.

Creates three files:

- `src/main.ssr.{tsx,ts}`: server entry with `defineRender`
- `src/main.client.{tsx,ts}`: client entry with hydration
- `src/App.{tsx,vue,svelte}`: minimal interactive component

If no flag is provided, the framework is auto-detected from `package.json` dependencies.

## `void gen cron` {#void-gen-cron}

```
void gen cron <name>
```

Create a cron job file in `crons/` with `defineScheduled` and a placeholder cron expression.

```sh
void gen cron hourly-sync
```

## `void gen queue` {#void-gen-queue}

```
void gen queue <name>
```

Create a queue consumer file in `queues/` with `defineQueue`, a `Message` type, and commented-out batch options.

```sh
void gen queue emails
```
