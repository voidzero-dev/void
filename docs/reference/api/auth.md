---
description: 'Sessions, users, and auth clients from void/auth, plus the browser helpers in void/client.'
outline: deep
---

# Authentication {#auth}

Use `void/auth` in server code and `void/client` in the browser. The [authentication guide](../../guide/auth.md) walks through sign-in and session setup.

## `defineAuth(config)` {#defineauth-config}

Customize Better Auth in a root-level `auth.ts` file. Spread `defaults` to keep Void's configuration:

```ts
import { defineAuth } from 'void/auth';

export default defineAuth(({ defaults }) => ({
  ...defaults,
  trustedOrigins: ['https://example.com'],
}));
```

The function receives `defaults`, `env`, `dialect` and `origin`, the site address such as `https://example.com`. It runs for each request, so it may open connections and should stay cheap. It doesn't receive the request itself: read per-request values in hooks. An `auth.ts` that reads `request` throws; replace `new URL(request.url).origin` with `origin`.

If your config needs none of these values, export a plain object. Void merges it over `defaults` and builds it once instead of on each request. See [Object or function](../../guide/auth.md#config-per-origin).

**Signature:**

```ts
function defineAuth(config: VoidAuthConfig): VoidAuthConfig;
```

## `getUser()` {#getuser}

Returns the current authenticated user, or `null` when no user is present. It works in any server code during a request and returns `null` outside a request, such as at the top of a file. On a protected Void platform project with no auth of its own, it is the person Cloudflare Access signed in. See [Sign-in on a Void platform](../../guide/auth.md#void-platform).

```ts
import { getUser } from 'void/auth';

const user = getUser();
```

**Signature:**

```ts
function getUser(): AuthUser | null;
```

## `getSession()` {#getsession}

Returns the current user and session, or `null` when signed out. On a protected Void platform project with no auth of its own, the user is the person Cloudflare Access signed in.

```ts
import { getSession } from 'void/auth';

const state = getSession();
```

**Signature:**

```ts
function getSession(): AuthState | null;
```

## `getAuth(c)` {#getauth-c}

Returns the Better Auth instance serving the current request, including plugin APIs inferred from `auth.ts`. Later requests to the same origin reuse the instance, unless `auth.ts` exports a function. Use it with Better Auth plugin helpers or to forward requests to `auth.handler`.

```ts
import { defineHandler } from 'void';
import { getAuth } from 'void/auth';

export const GET = defineHandler((c) => getAuth(c).handler(c.req.raw));
```

Enable [authentication](../../guide/auth.md) before calling this helper; it throws if no instance is available. Anonymous requests can use it too. Call `requireAuth(c)` separately to require a signed-in user.

Void includes cookies set by `getAuth(c).api` calls in the response. For example, `signInEmail` and `signUpEmail` sign in the current browser. A cross-origin `POST` must come from a configured `trustedOrigins` entry for those cookies to be sent. See [Calling Better Auth APIs](../../guide/auth.md#calling-better-auth-apis) for session updates and account creation.

**Signature:**

```ts
function getAuth(c: CloudContext): AuthInstance;
```

## `requireAuth(c, options?)` {#requireauth-c}

Returns the signed-in user or throws a `401` `HTTPException` if no session is present:

```ts
import { defineHandler } from 'void';
import { requireAuth } from 'void/auth';

export const GET = defineHandler((c) => {
  const user = requireAuth(c);
  return { email: user.email };
});
```

In a page loader or middleware, that exception shows the nearest applicable [`_error` component](../../guide/pages-routing/errors.md#http-exceptions). To send visitors to login instead, pass `throwRedirect`:

```ts
import { defineHandler } from 'void';
import { requireAuth } from 'void/auth';

export const loader = defineHandler((c) => {
  const user = requireAuth(c, { throwRedirect: '/login' });
  return { email: user.email };
});
```

`throwRedirect` works in loaders, actions, and middleware. For a signed-out request, it stops execution with a `302` redirect for GET/HEAD requests or `303` for other methods. Pages client navigation follows the redirect without a document reload. Signing in does not repeat a rejected action.

Choose a trusted destination in your app; validate any URL supplied by a user before passing it here.

**Signature:**

```ts
function requireAuth(c: CloudContext, options?: { throwRedirect?: string }): AuthUser;
```

## `cloudflareAccess(options)` {#cloudflareaccess-options}

Add `cloudflareAccess()` to `plugins` in `auth.ts` to use the identity from an Access application you manage for the Void session. On a Void platform, an app with no auth of its own [signs visitors in](../../guide/auth.md#void-platform) without it. See [Cloudflare Access](../../guide/auth.md#cloudflare-access) for audience selection and sign-out behavior.

```ts
import { defineAuth } from 'void/auth';
import { cloudflareAccess } from 'void/auth/cloudflare-access';

export default defineAuth(({ defaults }) => ({
  ...defaults,
  plugins: [
    cloudflareAccess({
      teamDomain: 'https://your-team.cloudflareaccess.com',
      audience: 'your-application-aud-tag',
    }),
  ],
}));
```

| Option         | Type                               | Description                                                                                                                                                                                                          |
| -------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `teamDomain`   | `string`                           | Your Zero Trust team domain, an `https` origin with no path. Anything else throws when auth starts.                                                                                                                  |
| `audience`     | `string \| ReadonlyArray<string>`  | The AUD tag of the Access application, or several. A token must carry one. When it's empty, nobody can sign in.                                                                                                      |
| `devUser`      | `{ email: string; name?: string }` | Optional. Signed in on the dev server when a request has no Access token. Production builds ignore it.                                                                                                               |
| `appCallUsers` | `'existing' \| 'create'`           | Optional. Whether a [call from another app](../../guide/calling-another-app.md#local-users-in-the-called-app) gets a local user for its person. Omitted, `getUser()` is `null` on app calls. Any other value throws. |

The app serves only the `get-session` and `sign-out` auth endpoints while the plugin is active.

**Signature:**

```ts
function cloudflareAccess(options: CloudflareAccessOptions): BetterAuthPlugin;
```

## `getAccessIdentity(request)` {#getaccessidentity-request}

Returns the visitor that a Void platform verified with Cloudflare Access for this project, without Void auth. It returns `null` on a public project, on a host whose Access application the platform doesn't manage, and outside a Void platform. On the dev server, in apps that use Void's routes, `VOID_DEV_ACCESS_EMAIL` supplies the identity; framework apps such as Astro don't get a dev identity yet. See [What Your App Receives](../../guide/platform/administration/zero-trust.md#what-your-app-receives).

```ts
import { defineHandler, getAccessIdentity, type AccessIdentity } from 'void';

export const GET = defineHandler((c) => {
  const visitor: AccessIdentity | null = getAccessIdentity(c.req.raw);
  return c.json(visitor);
});
```

**Signature:**

```ts
function getAccessIdentity(request: Pick<Request, 'headers'>): AccessIdentity | null;

interface AccessIdentity {
  email: string;
  /** `null` when the token has no name. */
  name: string | null;
  /** `null` when the token has no `sub`. */
  sub: string | null;
}
```

## `AuthUser` {#authuser}

Better Auth user shape re-exported by Void. It also includes the fields that Better Auth plugins and `user.additionalFields` in `auth.ts` add, for example `role` from `admin()` or a custom `plan` field. Your tsconfig needs the generated Void types for this; see [Type Safety setup](../../guide/type-safety.md#setup).

```ts
interface AuthUser {
  id: string;
  email: string;
  emailVerified: boolean;
  name: string;
  image?: string | null;
  createdAt: Date;
  updatedAt: Date;
}
```

## `AuthSession` {#authsession}

Better Auth session shape re-exported by Void. It also includes the session fields that Better Auth plugins in `auth.ts` add, for example `impersonatedBy` from `admin()`.

```ts
interface AuthSession {
  id: string;
  token: string;
  userId: string;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
  ipAddress?: string | null;
  userAgent?: string | null;
}
```

::: tip Types inside `auth.ts`
In `auth.ts` and its imports, let Better Auth infer hook types or use its `User` and `Session` types. Using Void's inferred auth types or auth helper results there creates a circular reference. Callbacks such as `sendResetPassword` receive Better Auth's base `User` type.
:::

## `AuthState` {#authstate}

Combined authenticated request state:

```ts
interface AuthState {
  user: AuthUser;
  session: AuthSession;
}
```

## `auth` {#auth-1}

Imported from `"void/client"`. This is a ready-to-use Better Auth client instance preconfigured with `basePath: "/api/auth"`.

```ts
import { auth } from 'void/client';

await auth.signIn.email({ email, password });
await auth.signOut();
```

The exact client methods come from Better Auth. In pages apps, Void automatically chooses the framework-specific Better Auth client package when available.

For regular SPA apps that use Void for API/file routes without Void Pages mode, import the framework-specific client explicitly:

```ts
import { auth } from 'void/client/react';
// or: 'void/client/vue'
// or: 'void/client/svelte'
// or: 'void/client/solid'
```

Those subpaths keep the same `fetch`, `fetchStream`, and auth exports as `void/client`, but bind `auth` and `createAuthClient` to Better Auth's framework package.

## `createAuthClient` {#createauthclient}

Imported from `"void/client"`. Re-export of Better Auth's `createAuthClient` for advanced usage.

```ts
import { createAuthClient } from 'void/client';

const auth = createAuthClient({ basePath: '/api/auth' });
```
