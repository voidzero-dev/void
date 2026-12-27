---
description: 'Create Git repositories from a Void route and hand out repo-scoped tokens with Cloudflare Artifacts.'
outline: deep
---

# Artifacts

Suppose each user of your app gets a notebook they can clone, edit and push back with Git. A Void route can create the repository with [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/) and give the user a token that works for that repository only. Your app never holds a Cloudflare API token.

Artifacts is generally available on every Workers plan, Free included.

## Add the binding {#setup}

Declare the binding in `void.config.ts`:

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: {
    artifacts: [{ binding: 'ARTIFACTS', namespace: 'notebooks' }],
  },
});
```

The namespace groups your app's repositories. Cloudflare creates it with the first repository. Run `void prepare` or start the dev server to generate the type for `c.env.ARTIFACTS`.

## Create a repository and mint a token {#usage}

This route creates the signed-in user's notebook and returns its Git remote with a write token:

```ts
// routes/api/notebook.ts
import { defineHandler } from 'void';
import { requireAuth } from 'void/auth';

export const POST = defineHandler(async (c) => {
  const user = requireAuth(c);
  const created = await c.env.ARTIFACTS.create(`notebook-${user.id}`, {
    setDefaultBranch: 'main',
  });
  return c.json({ remote: created.remote, token: created.token });
});

export const GET = defineHandler(async (c) => {
  const user = requireAuth(c);
  using repo = await c.env.ARTIFACTS.get(`notebook-${user.id}`);
  const token = await repo.createToken('read', 3600);
  return c.json({ token: token.plaintext, expiresAt: token.expiresAt });
});
```

`create()` returns the only copy of the initial token, so return or store it then. The remote doesn't change, so `GET` mints only a fresh read token that expires after an hour. `using` releases the repository handle when the handler returns. Prefer read tokens for cloning, and mint a write token only for the session that pushes.

Clone with the remote and token:

```sh
git -c http.extraHeader="Authorization: Bearer $TOKEN" clone "$REMOTE" notebook
```

The token is a repository credential. Keep it out of Git config, source files and logs. `repo.revokeToken(id)` revokes one early, `repo.fork(name)` copies a repository, and `c.env.ARTIFACTS.delete(name)` deletes one. See the [binding reference](https://developers.cloudflare.com/artifacts/api/workers-binding/) for every method.

## Development {#development}

The dev server and [`void/testing`](./testing.md) use Cloudflare's local Artifacts simulator, so you need no Cloudflare login. Install Git 2.32 or later. Local repositories are separate from deployed ones, and the remote is a loopback HTTP URL that works only while the dev server runs. The dev server warns that the binding uses the simulator. Add `remote: false` to the binding to silence the warning, or `remote: true` to use deployed repositories instead.

## Deployment {#deployment}

`void deploy --platform cloudflare` binds the namespace you declared. Workers Free includes 1,000 Artifacts operations a day and 100 MB of storage for the account. Workers Paid includes 10,000 operations a month and 1 GB, then bills for more. See [Artifacts pricing](https://developers.cloudflare.com/artifacts/platform/pricing/).

## Void platform {#void-platform}

A Void platform binds `cloudflare.artifacts` once its administrator [turns Artifacts on](/reference/cli/platform-installation#lifecycle-commands). Deploys to a platform without Artifacts fail before building. [`void platform status`](/reference/cli/platform#platform-features) shows whether yours has it.

Each binding gets its own namespace for your project, and the platform ignores `namespace`. Your code doesn't change: `create()`, `get()`, `fork()`, `delete()`, `createToken()` and `revokeToken()` work as above, and repositories from other projects aren't visible.

Deleting the project deletes its repositories. Transferring it to another owner revokes every token issued for its repositories, including any minted just after the transfer, so mint new ones once revocation finishes. The platform does both in the background, a little at a time so it doesn't use up the account's Cloudflare API limit: a few minutes for a handful of repositories, an hour or more for thousands.

All projects share the platform account's Artifacts allowance, and the platform sets no per-plan limit yet. On Workers Free, one busy project can use up the 1,000 daily operations for everyone. Run a platform with Artifacts on Workers Paid.
