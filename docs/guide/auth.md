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

When the Void auth client signs out, revokes all sessions, or signs in and receives a session directly, other open Pages tabs on the same origin reload their current URL. This resets in-memory state and can discard unsaved edits. The tab that made the call keeps control of navigation.

Tabs use a change marker in `localStorage` and check it again when they resume. The marker contains no user data or credentials. This requires shared storage and does not cover changes made outside the client, such as a server-side redirect callback or session expiry.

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
- [`getAuth(c)`](../reference/api/auth.md#getauth-c) returns the Better Auth instance serving the request, including plugin APIs inferred from `auth.ts`.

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

### Caching signed-in responses

By default, signed-in responses use `Cache-Control: no-store`. Keep that default for a page with sensitive account data.

To revalidate a personalized response, set `private, no-cache` and use Hono’s [`etag()`](https://hono.dev/docs/middleware/builtin/etag) middleware. A matching `ETag` lets the server return `304`. If you generate the tag yourself, make it specific to the user and the content. The browser keeps a copy under this policy, so Back can still show the page after sign-out. Void also honors a route’s own `no-store` directive.

An OpenSearch description is identical for everyone. A plain [route handler](./server-routing.md) can send `public, max-age=86400` so a signed-in visitor’s browser can reuse it for a day. Void changes `public` to `private`, keeps the freshness and strips `s-maxage` and CDN cache headers. If the response sets a cookie, including a session refresh, Void sends `no-store`.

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

Use `public` only when the body **and headers** are identical for every user. Set it in the handler itself. If middleware adds a per-user header, it must also set its own `Cache-Control`.

For signed-in requests, Void falls back to `no-store` for a freshness policy supplied or changed by middleware or [header rules](./edge/headers.md), for Pages responses, and for handlers composed with `defineHandler(middleware, handler)`. An explicit `private, max-age` also gets `no-store` because another account could sign in to the same browser.

Static files from your build and `public/` keep their own cache policy for signed-in requests, so the browser reuses cached JavaScript and CSS. When your app handles the request, the policy is marked `private`, and a request that refreshes the session cookie gets `no-store`.

### Cross-origin requests

For a frontend on a separate origin, add it to `trustedOrigins` (see [Customization](#customization)). Cross-origin `POST`, `PUT`, `PATCH`, `DELETE` and WebSocket requests can then use the signed-in session. If a route reads its own cookies, check the request’s `Origin`, for example with Hono’s [`csrf()`](https://hono.dev/docs/middleware/builtin/csrf) middleware.

### Sign-in rate limits

Deployed Cloudflare apps apply Better Auth’s per-IP limits, including three sign-in attempts per ten seconds. Each Worker instance counts separately. Use `rateLimit` in `auth.ts` to change or disable the limits. To share one count across instances, set `rateLimit: { storage: 'database' }` and run `void db generate` for a direct Cloudflare deploy.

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

### Object or function {#config-per-origin}

`auth.ts` can export a function, as above, or a plain object. The difference is how often Void sets up Better Auth.

**A function runs for each request.** It receives `defaults`, `env`, `dialect` and `origin`, the site address such as `https://example.com`. It may open a connection, such as a `pg` pool for `secondaryStorage`, because on Workers a connection works only in the request that opened it. Keep the function cheap, since every request waits for it.

**A plain object is set up once.** Void builds one Better Auth instance for each origin your app serves, and later requests in the same Worker isolate reuse it. An app without an `auth.ts` works this way too. Export an object when you don't need the values above:

```ts
import { defineAuth } from 'void/auth';

export default defineAuth({
  trustedOrigins: ['https://example.com'],
});
```

Void merges the object over `defaults`, one top-level option at a time. Don't open a connection in it, or in anything it calls, such as a `pool` function or a plugin's `init`. Export a function from `auth.ts` instead.

The function doesn't receive the request itself. Read per-request values in hooks, for example from `ctx.request` or `ctx.headers`.

An `auth.ts` that read `request` stops type-checking and throws when it runs. Use `origin` instead:

```ts
// Before
export default defineAuth(({ defaults, request }) => ({
  ...defaults,
  trustedOrigins: [new URL(request.url).origin, 'https://admin.example.com'],
}));

// After
export default defineAuth(({ defaults, origin }) => ({
  ...defaults,
  trustedOrigins: [origin, 'https://admin.example.com'],
}));
```

If the config chose something per visitor or per path, move that choice into a hook.

If an auth hook uses a helper that imports `@auth-schema`, load that helper inside the hook with `await import('./server/users')`. The generated schema does not exist yet on a fresh clone. This also applies to helpers that import your own tables when those tables reference the auth schema.

For the full set of available options, see the official [Better Auth options reference](https://www.better-auth.com/docs/reference/options).

## Sign-in on a Void platform {#void-platform}

On a Void platform with [Project Zero Trust](./platform/administration/zero-trust.md), a protected project signs visitors in with Cloudflare Access when the app has no auth of its own. Use `getUser()` or `requireAuth()` as with any sign-in method. There is nothing to configure.

```ts
// pages/index.server.ts
import { defineHandler } from 'void';
import { requireAuth } from 'void/auth';

export const loader = defineHandler((c) => {
  const user = requireAuth(c);
  return { email: user.email, name: user.name };
});
```

An app has auth of its own when it has an `auth.ts` or sets `auth.providers` in `void.config.ts`. Such an app keeps its sign-in, users and sessions whatever the project's protection, so a platform administrator protecting or opening a project doesn't change who can sign in. To sign visitors in with Access, it adds [`cloudflareAccess()`](#cloudflare-access) to `auth.ts`.

The first time someone visits, Void creates their user from the email and name that Access verified. While the project is protected, Void's default email and password sign-in is off. It turns on if the project becomes public.

To try it on the dev server, set `VOID_DEV_ACCESS_EMAIL=dev@example.com`.

The platform verifies the Access token for your project before your app runs. Void signs that person in on each request and decides from the request alone, so a change of protection takes effect without a redeploy:

| Request                                                        | Who signs in                                                                      | Email and password sign-in      |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------- |
| Protected project                                              | The person Access verified. A session for anyone else ends.                       | Off: their endpoints return 404 |
| Public project                                                 | Whoever signs in with email and password                                          | On                              |
| A custom domain with an Access application you manage yourself | As on a public project, unless you add [`cloudflareAccess()`](#cloudflare-access) | On                              |
| The dev server with `VOID_DEV_ACCESS_EMAIL`                    | That email, as on a protected project. Their name is the part before the `@`.     | Off                             |
| The dev server without it                                      | As on a public project                                                            | On                              |

- Void finds users by email. A user whose token has no name is named after the part of the email before the `@`, and takes the token's name once it has one. A name the person changed stays.
- If an account with that email already exists, Access signs the person in to it. When the account's email isn't verified, Void first deletes its password and its sessions on the person's first protected visit, even one from a browser already signed in to it, because anyone could have signed up with that email while the project was public. Void's email and password sign-up doesn't verify emails, so this applies to every account created that way. For about a minute afterwards, only Access can sign in to the account: any other request for it, such as a password sign-in already under way, fails and leaves no password or session behind.
- On a protected project the app serves only `/api/auth/get-session` and `/api/auth/sign-out`. Server code can still call Better Auth with [`getAuth(c).api`](#calling-better-auth-apis).
- `auth.signOut()` ends the Void session, but the next request starts a new one while Access still signs the visitor in. To sign out of Access too, send visitors to `/cdn-cgi/access/logout`.
- A request without an email, such as one with an Access service token, has no user.

### When a project becomes public

A platform administrator can make a protected project public. Void's email and password sign-in then applies, so anyone can sign up. To keep a public project closed, sign visitors in with [`cloudflareAccess()`](#cloudflare-access) instead. It turns other sign-in off on every request, so a public project signs nobody in.

Sessions that Access started continue until they expire or the person signs out. Users that Access created, and users whose account Access took over, have no password, and Void's default sign-in has no way to set one. Before the project goes public, give them a way back in:

- **Password reset.** Send the reset link from `sendResetPassword`. Keep `...defaults.emailAndPassword`, which holds Void's password hashing.

  ```ts
  // auth.ts
  import { defineAuth } from 'void/auth';
  import { sendEmail } from 'void/email';

  export default defineAuth(({ defaults }) => ({
    ...defaults,
    emailAndPassword: {
      ...defaults.emailAndPassword,
      enabled: true,
      sendResetPassword: async ({ user, url }) => {
        await sendEmail({
          to: user.email,
          subject: 'Set your password',
          text: `Set a password for your account: ${url}`,
        });
      },
    },
  }));
  ```

  The person requests the link with `auth.requestPasswordReset({ email, redirectTo: '/reset-password' })`, and the page at `redirectTo` sets the password with `auth.resetPassword({ newPassword, token })`. See Better Auth's [password reset](https://www.better-auth.com/docs/authentication/email-password#request-password-reset). A platform's shared sender only reaches [verified recipients](./email/sending.md#adding-recipients), so for more than a few people use a sender of your own or a social provider.

- **A social provider**, such as `auth: { providers: ['email', 'github'] }` in `void.config.ts`. Signing in with it finds the existing user by email, under Better Auth's [account linking](https://www.better-auth.com/docs/concepts/users-accounts#account-linking) rules.

Either one gives the app auth of its own, so Access sign-in stops when you deploy it, not when the project goes public. Until then, visitors still pass Access to reach the app, then sign in with its methods.

If the project becomes protected again and the app still has no auth of its own, Access decides on the next request: a session for the same email continues, and a session for anyone else ends. An app that kept the reset sender or a social provider keeps its own sign-in. To sign visitors in with Access again, add [`cloudflareAccess()`](#cloudflare-access).

Framework apps such as Astro can't use Void auth on a Void platform yet. Read the visitor with [`getAccessIdentity()`](./platform/administration/zero-trust.md#what-your-app-receives) instead.

## Cloudflare Access {#cloudflare-access}

If [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/) protects your app's domain with an Access application you manage, `cloudflareAccess()` signs visitors in with their Access identity. They don't need a password or a separate social login. On a Void platform, an app with no auth of its own doesn't need it: see [Sign-in on a Void platform](#void-platform). An app with an `auth.ts` adds it to sign visitors in with Access.

Add `cloudflareAccess()` to `plugins` in `auth.ts`. Access signs the visitor in before their request reaches Void, and the plugin verifies the token on that request.

```ts
// auth.ts
import { defineAuth } from 'void/auth';
import { cloudflareAccess } from 'void/auth/cloudflare-access';

export default defineAuth(({ defaults, env }) => ({
  ...defaults,
  plugins: [
    cloudflareAccess({
      teamDomain: 'https://your-team.cloudflareaccess.com',
      // A set but empty ACCESS_AUD signs nobody in instead of using the default.
      audience:
        typeof env.ACCESS_AUD === 'string' ? env.ACCESS_AUD.split(',') : 'your-application-aud-tag',
      devUser: { email: 'dev@example.com', name: 'Local Dev' },
    }),
  ],
}));
```

Find the team domain under **Settings** in Cloudflare One, and the audience on the Access application's page as **Application Audience (AUD) Tag**. The team domain must be an `https` origin with no path; anything else throws when auth starts. Pass an array when more than one Access application covers the app.

An empty audience disables sign-in and logs an error. In the example, only an unset `ACCESS_AUD` selects the default. Keeping that distinction prevents a blank override from admitting visitors from another application.

Put the whole app behind the Access application. A request that reaches it without a token signs the visitor out and deletes their session. That includes a path the application doesn't cover, a Bypass policy, and a service token without an email. A link from another site to such a path can sign your visitors out.

On each request, Void verifies the signed token that Access adds in the `Cf-Access-Jwt-Assertion` header. It checks the token against your team's signing keys, its issuer, its audience and its expiry. The first time someone visits, Void creates their user from the token's email and name, or signs them in to the existing account with that email. After that, `getUser()` and `requireAuth(c)` work as they do with any other sign-in method.

Void accepts tokens signed with `RS256`, the Access default, or [`ML-DSA-44`](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/#post-quantum-jwt-signing), and reads your team's keys from `/cdn-cgi/access/keys`. Before you switch an Access application to `ML-DSA-44`, add the `webcrypto_modern_algorithms` compatibility flag to your app and deploy it. Without the flag, the Worker can't verify those tokens, so their requests are signed out.

```ts
// void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  worker: {
    compatibility_flags: ['nodejs_compat', 'webcrypto_modern_algorithms'],
  },
});
```

On a Void platform, the platform's own token checks still accept only `RS256`, so keep the Access applications it verifies on `RS256`. Where the platform verifies a request, an `ML-DSA-44` token gets a `403` response, even with the compatibility flag on your app.

- A session lasts only while the requests carry a valid token for the same person. A request without one ends the session. A token for someone else replaces it.
- If Access's signing keys can't be fetched, the request is signed out but the session is kept.
- Void reads only the `Cf-Access-Jwt-Assertion` header. It ignores the unsigned `Cf-Access-Authenticated-User-Email` header and the `CF_Authorization` cookie. If you keep the plugin on a Void platform, it uses the identity the platform verified, and the AUD the platform verified must still be in `audience`. Ask your platform operator for it. Each request also carries it as [`Void-Access-Audience`](./platform/administration/zero-trust.md#what-your-app-receives).
- The app serves only `/api/auth/get-session` and `/api/auth/sign-out`. Other auth endpoints return `404`, so don't combine this plugin with email or social sign-in.
- `auth.signOut()` ends the Void session, but the next request starts a new one while Access still signs the visitor in. To sign out of Access too, send visitors to `/cdn-cgi/access/logout`.
- A `POST` or WebSocket connection from another origin doesn't sign the visitor in unless that origin is in `trustedOrigins`.
- A WebSocket upgrade without a session takes the user from the Access token for that connection and saves no session. A browser page's WebSocket uses the session from its page, and a client that keeps no cookies, such as a Node script, connects without leaving sessions behind.
  - That connection's `getSession()` has an ID that matches no stored session. To [close connections](./websockets.md#server-side-actions) when access is revoked, key them by user ID.
  - `databaseHooks.session.create` doesn't run for it, so fields those hooks add are missing.
- `devUser` signs in on the dev server when a request has no Access token. It never changes an existing account's logins or marks its email verified. Production builds ignore it.
- An existing account whose email was never verified loses its logins and sessions on its first Access sign-in. See [Accounts with an unverified email](#access-unverified-accounts).
- `appCallUsers` decides whether a [call from another app](./calling-another-app.md#local-users-in-the-called-app) gets a local user: omitted, `getUser()` is `null` on app calls; `'existing'` matches a user with that verified email; `'create'` also creates one. Any other value is an error.

This works the same whether you deploy directly to Cloudflare or to a Void platform. No extra bindings or paid features are required. To read the visitor's identity on a Void platform without Void auth, use [`getAccessIdentity()`](./platform/administration/zero-trust.md#what-your-app-receives).

::: warning Choosing an audience on a Void platform
With [Project Zero Trust](./platform/administration/zero-trust.md#access-applications-void-creates), ask your platform operator for the team domain and the AUD tag for the hostnames where visitors sign in.

- For the platform-provided project URL or its `workers.dev` testing URL, use the shared project application's AUD.
- For managed custom domains, use the project's custom-domain application AUD. One application covers all of that project's managed custom domains.
- If visitors sign in on both, pass both AUD tags in the `audience` array.
:::

### Accounts with an unverified email {#access-unverified-accounts}

Anyone could have signed up with an email before its owner proved it, for example with Void's email and password sign-up, which doesn't verify emails. So the first time someone signs in through Access to an account whose email was never verified, Void first:

- deletes the account's password and every linked login, including any provider tokens stored with them;
- ends all of the account's sessions.

Then it marks the email verified and signs the person in on that same request. The user, its ID and your app's data for it stay. An account whose email is already verified is signed in to unchanged.

If people also sign in to your app without Access, for example after you remove `cloudflareAccess()` or from a form that calls Better Auth's server API, a person whose account went through this has to get a login back:

- **Password.** Send a reset link from `sendResetPassword`, as in [When a project becomes public](#when-a-project-becomes-public). Resetting creates a new password for the same user. Better Auth's server-only `auth.api.setPassword()` does the same for the signed-in person.
- **Social login.** Signing in with a provider that reports the email as verified links it to the account again, under Better Auth's default [account linking](https://www.better-auth.com/docs/concepts/users-accounts#account-linking). Before the Access sign-in, Better Auth refuses to link a provider to the unverified account.

## Database and Migrations

Auth tables live alongside your app's tables. During local development, Void creates them automatically. While the dev server runs, saving `auth.ts`, or a local file it imports, updates the auth schema Void generates for your app. New auth tables and columns are created in the local database the next time the dev server starts.

Void platforms create auth tables automatically. For a direct Cloudflare deploy, include them in your checked-in migrations:

```sh
void db generate
```

Review and commit the SQL before deploying. Void includes your auth configuration and plugin tables; you don't need to duplicate them in `db/schema.ts` or run the Better Auth CLI.
