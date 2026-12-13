---
description: 'Add Better Auth to your app, including its database, API routes, and client. Start with email and password or a social provider.'
outline: deep
---

# Authentication

::: warning ⚠️ Void Apps Only
Void-managed auth requires a native Void app on Cloudflare. For meta-frameworks or Node.js, Bun, and Deno, use Better Auth directly.
:::

Void configures [Better Auth](https://www.better-auth.com/) for your app, including its database connection, API routes, and client. Start with email and password, or add a social login provider.

## Quick Start

### 1. Enable auth

Import `auth` from `void/client` to enable email/password auth automatically. Use [configuration](#config) to add social providers.

### 2. Sign up and sign in

Use the preconfigured auth client from `void/client`:

```tsx
import { auth } from 'void/client';

await auth.signUp.email({
  email: 'alice@example.com',
  password: 'example-password-123',
  name: 'Alice',
});

await auth.signIn.email({
  email: 'alice@example.com',
  password: 'example-password-123',
});
```

### 3. Protect a server route {#protect-a-server-route}

Call `requireAuth` in a route handler or action to get the signed-in user or reject unauthenticated requests with `401`:

```ts
// routes/api/profile.ts
import { defineHandler } from 'void';
import { requireAuth } from 'void/auth';

export const GET = defineHandler((c) => {
  const user = requireAuth(c);
  return { email: user.email };
});
```

For a page that requires sign-in, pass `throwRedirect` with your login URL:

```ts
// pages/dashboard.server.ts
import { defineHandler, type InferProps } from 'void';
import { requireAuth } from 'void/auth';

export type Props = InferProps<typeof loader>;

export const loader = defineHandler((c) => {
  const user = requireAuth(c, {
    throwRedirect: '/login',
  });
  return { user };
});
```

An unauthenticated visitor is sent to `/login`, and the rest of the loader does not run. The same option works in actions and middleware. Signing in does not repeat the action that required it.

To allow unauthenticated access, use `getUser()` and return the nullable user. For custom guards, you can also [throw a redirect](../integrations/hono.md#redirects) from a helper.

### 4. Sign out

```tsx
await auth.signOut();
```

Signing in or out, or any other call that changes the session, clears the page data that [Pages](./pages-routing/overview.md#prefetching) prefetched or cached in this tab. A client from `createAuthClient` does the same. The next navigation to a page with [`clientProps`](./pages-routing/loaders.md#client-props) also asks the server, so middleware runs for the new session and the layout gets its shared data.

## Config

Auth turns on automatically when you:

- import anything from `void/auth`
- import `auth` from `void/client`
- add `auth` to `void.config.ts`
- add a root-level `auth.ts` file

Email/password is enabled by default. To add social providers:

```ts
// void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  auth: { providers: ['email', 'google', 'github'] },
});
```

Provider credentials come from `AUTH_<PROVIDER>_CLIENT_ID` and `AUTH_<PROVIDER>_CLIENT_SECRET`. `cognito` also needs a domain, region, and user pool ID: set `AUTH_COGNITO_DOMAIN`, `AUTH_COGNITO_REGION`, and `AUTH_COGNITO_USER_POOL_ID`, or set them in `auth.ts`.

See the full provider list in the [config reference](../reference/config.md#auth).

For example, `github` uses:

- `AUTH_GITHUB_CLIENT_ID`
- `AUTH_GITHUB_CLIENT_SECRET`

## Client Usage

The `auth` client uses [Better Auth's client API](https://www.better-auth.com/docs/concepts/client) at `/api/auth`. Void selects the client for your framework automatically.

For a custom client, import `createAuthClient` from `void/client`.

## Server Usage

`void/auth` provides the server-side helpers:

```ts
import { getSession, getUser, requireAuth } from 'void/auth';
```

- `getUser()` returns the current `AuthUser | null`
- `getSession()` returns `{ user, session } | null`
- `requireAuth(c)` returns the authenticated user or throws `401`
- `requireAuth(c, { throwRedirect: '/login' })` returns the user or throws a login redirect
- [`getAuth(c)`](../reference/api/auth.md#getauth-c) returns the request's Better Auth instance, including plugin APIs inferred from `auth.ts`.

Import `AuthUser` and `AuthSession` from `void/auth` for type annotations. They include the fields your Better Auth plugins and `user.additionalFields` add, such as `role` from `admin()`. See their fields in the [API reference](../reference/api/auth.md#authuser).

### Calling Better Auth APIs

Use `getAuth(c).api` to call Better Auth from a handler. Void sends any cookies it sets with the response, so changes to the browser's session take effect on its next request.

`getUser()` and `getSession()` return the session from the start of the request. After an action changes the signed-in user, redirect to load the page with the updated session.

Calls such as `signUpEmail` sign the current browser in as the new user. To create an account for someone else, use the admin plugin's `createUser` instead.

## Querying Authentication Tables

To list the people who signed up most recently, import `userTable` from `@auth-schema` and order the rows by `createdAt`. The alias works like `@schema` when your root `tsconfig.json` extends `.void/tsconfig.json`.

```ts
import { userTable } from '@auth-schema';
import { db, desc } from 'void/db';

export function listUsers() {
  return db.select().from(userTable).orderBy(desc(userTable.createdAt));
}
```

The same schema gives you `sessionTable`, `accountTable`, `verificationTable`, and the tables added by your Better Auth plugins. You can also use them in your own schema. For example, give each post an author by referencing `userTable.id`.

```ts
import { userTable } from '@auth-schema';
import { sqliteTable, text } from 'void/schema-d1';

export const postTable = sqliteTable('post', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => userTable.id, { onDelete: 'cascade' }),
});
```

This example uses D1 and the default text IDs. For PostgreSQL or MySQL, use `void/schema-pg` or `void/schema-mysql`. With `advanced.database.generateId: 'serial'`, use an integer foreign key.

Void regenerates `.void/better-auth-schema.ts`. Configure authentication in `auth.ts` rather than editing the generated file.

## Behavior

Auth sessions use the same database as your app. Void creates `BETTER_AUTH_SECRET` on deploy if it is missing and reuses it on later deploys.

Local development needs no secret setup. To preview a production build locally, provide `BETTER_AUTH_SECRET`.

Responses to signed-in requests get `Cache-Control: no-store`, so neither the browser cache nor a shared cache keeps a user's data. A route keeps its own policy when it sets `no-store`, or `private` together with `no-cache`. To answer repeat requests with `304`, use `private, no-cache` with Hono's [`etag()`](https://hono.dev/docs/middleware/builtin/etag) middleware. If you set the `ETag` yourself, make it differ per user, so the `304` doesn't reuse another account's page. The browser cache keeps a copy of a `private, no-cache` page, so the Back button can show it again after the user signs out. Keep the default `no-store` for pages that must not stay in the browser cache.

A plain [route handler](./server-routing.md) that sends `public` with `max-age` says the response is the same for every user, such as a versioned avatar. On a signed-in request, Void keeps that freshness in the browser only: `public, max-age=31536000, immutable` becomes `private, max-age=31536000, immutable`, and `s-maxage` and CDN cache headers are dropped. A response that sets a cookie, including a refreshed session cookie, still gets `no-store`:

```ts
// routes/opensearch.xml.ts
import { defineHandler } from 'void';

const description = `<?xml version="1.0"?>
<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">
  <ShortName>Example</ShortName>
  <Url type="text/html" template="https://example.com/search?q={searchTerms}"/>
</OpenSearchDescription>`;

export const GET = defineHandler((c) =>
  c.body(description, 200, {
    'Content-Type': 'application/opensearchdescription+xml',
    'Cache-Control': 'public, max-age=86400',
  }),
);
```

Only send `public` when every user gets the same response, headers included. Only the route handler's own `Cache-Control` counts: a policy that middleware adds or changes gets `no-store`. Middleware that adds a per-user header to a `public` response must set its own `Cache-Control`. `private, max-age` still gets `no-store`, because the browser could show the cached copy to the next account that signs in. For a response that differs per user, use `private, no-cache` with an `ETag` that differs per user. Pages responses and `Cache-Control` from [header rules](./edge/headers.md) get `no-store` even with `public`, because a page response also carries shared data and layouts, and a rule covers every matching response. A route built with `defineHandler(middleware, handler)` also gets `no-store` on a signed-in request, because its middleware can change or replace the handler's response. Export the handler without middleware to keep its freshness.

Static files from your build and `public/` keep their own cache policy for signed-in requests, so the browser reuses cached JavaScript and CSS. When your app handles the request, the policy is marked `private`, and a request that refreshes the session cookie gets `no-store`.

`POST`, `PUT`, `PATCH` and `DELETE` requests and WebSocket connections from another origin don't use the signed-in session unless that origin is in `trustedOrigins`. If a separate frontend calls your app, add its origin there (see [Customization](#customization)). If your routes use their own cookies, check the request `Origin` yourself, for example with Hono's [`csrf()`](https://hono.dev/docs/middleware/builtin/csrf) middleware.

Deployed apps on Cloudflare limit auth requests per client IP with Better Auth's defaults, for example 3 sign-in attempts per 10 seconds. Each Worker instance keeps its own count. Change or turn off the limits with `rateLimit` in `auth.ts`. To share one count across instances, set `rateLimit: { storage: 'database' }`, then run `void db generate` for a direct Cloudflare deploy.

### Proxies and end-to-end tests

All requests from one IP share one count. Two common setups reach the limits:

- A server calls your auth endpoints for your users, such as a backend-for-frontend, a rewrite from Vercel or nginx, or another Worker's `fetch`. All of those users share that server's IP.
- End-to-end tests sign up or sign in many times against a deployed app.

Don't read the client IP from `x-forwarded-for` instead: any client can send that header. Give the trusted caller a secret header, and skip the limits only for requests that carry it:

```ts
import { defineAuth } from 'void/auth';

export default defineAuth(({ defaults, env }) => ({
  ...defaults,
  rateLimit: {
    customRules: {
      '/**': (request, rule) =>
        env.AUTH_TRUSTED_KEY && request.headers.get('x-auth-trusted-key') === env.AUTH_TRUSTED_KEY
          ? false
          : rule,
    },
  },
}));
```

`'/**'` matches every auth endpoint. Returning `false` skips the limit, and returning `rule` keeps the default limit for everyone else. Declare `AUTH_TRUSTED_KEY: string().optional()` in `env.ts` and set it with `void secret put AUTH_TRUSTED_KEY` (see [Environment variables](./env-vars.md#production-server-values)).

Your app no longer limits requests that carry the key, so:

- A proxy that sends it must limit every auth request it forwards for each of its users, including sign-up, password reset and verification emails.
- A test runner should send it only to your app. Never put the key in code that runs in your users' browsers.

## Customization

For advanced configuration, create `auth.ts` at the project root and export `defineAuth(...)`:

```ts
import { defineAuth } from 'void/auth';

export default defineAuth(({ defaults }) => ({
  ...defaults,
  trustedOrigins: ['https://example.com'],
}));
```

`defaults` already includes Void's conventions. Extend it explicitly instead of expecting a deep merge.

If an auth hook uses a helper that imports `@auth-schema`, load that helper inside the hook with `await import('./server/users')`. The generated schema does not exist yet on a fresh clone. This also applies to helpers that import your own tables when those tables reference the auth schema.

For the full set of available options, see the official [Better Auth options reference](https://www.better-auth.com/docs/reference/options).

## Database and Migrations

Auth tables live alongside your app's tables. During local development, Void creates them automatically. While the dev server runs, saving `auth.ts`, or a local file it imports, updates the auth schema Void generates for your app. New auth tables and columns are created in the local database the next time the dev server starts.

Void platforms create auth tables automatically. For a direct Cloudflare deploy, include them in your checked-in migrations:

```sh
void db generate
```

Review and commit the SQL before deploying. Void includes your auth configuration and plugin tables; you don't need to duplicate them in `db/schema.ts` or run the Better Auth CLI.
