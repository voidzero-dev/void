---
description: 'Give projects short-lived tokens that prove which project they are, for cloud federation and project-to-project calls.'
outline: deep
---

# Workload Identity

Let a project call a cloud provider or another project without storing a credential. With workload identity on, the platform is an OpenID Connect issuer. A project asks for a short-lived token for one audience, and the relying party checks that the token names that project.

## Turn it on

```sh
void platform upgrade --workload-identity --plan
void platform upgrade --workload-identity
```

The plan shows the issuer and warns that the change is permanent. The platform generates a signing key, keeps it in the installation's encrypted recovery data, and publishes the public key. Projects get the token binding at their next deploy. Once on, workload identity stays on.

The issuer is `<API URL>/oidc`. Its discovery document is `<API URL>/oidc/.well-known/openid-configuration` and its keys are at `<API URL>/oidc/.well-known/jwks.json`. With [company Access protection](./access.md) on, Void also creates an Access exception limited to `<API host>/oidc/.well-known`, so federation services can read both.

Each token carries:

| Claim | Value                                                 |
| ----- | ----------------------------------------------------- |
| `iss` | The issuer URL                                        |
| `sub` | `project:<project ID>`                                |
| `aud` | The audience the project asked for                    |
| `exp` | At most 60 to 900 seconds after issue, 300 by default |
| `jti` | A new random ID for every token                       |

The project ID comes from the platform, not from app code, so a project can only get tokens for itself. A project can mint 60 tokens a minute.

## Call another project

The caller asks for a token addressed to the receiving project and sends it as a bearer token:

```ts [routes/report.ts]
import { defineHandler } from 'void';
import { getWorkloadToken } from 'void/workload-identity';

export const POST = defineHandler(async (c) => {
  const { token } = await getWorkloadToken({ audience: 'project:proj_receiver123' });
  return fetch('https://reports.apps.example.com/ingest', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: await c.req.text(),
  });
});
```

The receiver checks the token and decides which callers to trust:

```ts [routes/ingest.ts]
import { defineHandler } from 'void';
import { verifyWorkloadToken } from 'void/workload-identity';

const TRUSTED = new Set(['proj_caller456']);

export const POST = defineHandler(async (c) => {
  const caller = await verifyWorkloadToken(c.req.raw);
  if (!caller || !TRUSTED.has(caller.projectId)) {
    return c.text('Forbidden', 403);
  }
  return c.text('ok');
});
```

`verifyWorkloadToken()` returns `null` when the request has no bearer token, or the token isn't valid or isn't addressed to this project. It accepts a token only when `aud` is `project:` plus this project's ID, so a token meant for another project never counts. The receiver's own Access policy still applies: this works for public projects, and for routes your Access setup lets through.

## Federate with a cloud provider

Register the issuer URL as an OpenID Connect identity provider in the provider's workload identity federation, and trust tokens on two conditions: `aud` is the audience the provider expects, and `sub` is `project:<project ID>`. Pin `sub`. Every project on the platform can request any audience, so a trust that checks only `aud` admits all of them.

In the project, request a token with that audience and send it to the provider's token exchange endpoint, which returns short-lived credentials:

```ts
import { getWorkloadToken } from 'void/workload-identity';

const { token } = await getWorkloadToken({ audience: '<audience the provider expects>' });
// Exchange `token` at the provider's token endpoint, then use the credentials it returns.
```

`getWorkloadToken()` mints a new token on every call, because some relying parties accept a token only once. Cache the credentials you exchange it for, not the token.

## Rotate the signing key

Supply the new key set with `VOID_PLATFORM_WORKLOAD_IDENTITY_KEYS_JSON` and `VOID_PLATFORM_WORKLOAD_IDENTITY_ACTIVE_KID` when you run `void platform upgrade`. See [credential rotation](../installation/maintenance.md) for the order of steps.

## Limits

- Tokens can't be revoked one by one. They expire within 15 minutes, and suspending a project stops new ones.
- The issuer follows the API URL, so adding or changing the API hostname changes the issuer. `void platform upgrade --plan` shows the old and new issuer. Cloud providers and other relying parties outside the platform must trust the new one; projects on the platform pick it up within a minute without a redeploy. Tokens issued before the change are refused until they expire.
- Outside a Void platform with workload identity on, including `void dev` and native Cloudflare deploys, both functions throw an error that names the requirement. Mock them in tests.
