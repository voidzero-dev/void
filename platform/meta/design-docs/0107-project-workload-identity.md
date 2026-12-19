---
title: Project workload identity
status: proposed
created: 2026-12-14
---

# Project workload identity

A deployed project cannot prove which project it is. To call a cloud provider, an external API
or another project, an app stores a long-lived credential as a project secret and rotates it by
hand.

This record proposes that the platform act as an OpenID Connect issuer for its projects. A
project gets a short-lived JWT for one audience. A cloud provider's workload identity federation
exchanges it for short-lived credentials, and another project verifies it against the
platform's JWKS. Nothing is stored in the project.

Background: [project secrets](./0058-project-secret-storage-transition.md),
[cross-project Access token replay](./0102-cross-project-access-token-replay.md).

## Problem

Workers have no runtime identity token. The alternatives all leave a secret in the tenant
Worker, where app code and its dependencies can read it: an access key, a client certificate's
private key, or a per-project secret generated at deploy as `BETTER_AUTH_SECRET` is
(`deploy/upload-worker.ts`). The visitor's Access token is absent in cron jobs and queue
consumers, and [0102](./0102-cross-project-access-token-replay.md) stops dispatch from
forwarding it.

## Design

### Issuer

The API Worker serves the issuer at `https://<api host>/oidc`:

- `GET /oidc/.well-known/openid-configuration`: `issuer`, `jwks_uri`,
  `id_token_signing_alg_values_supported: ["RS256"]`, `response_types_supported: ["id_token"]`,
  `subject_types_supported: ["public"]`, `claims_supported`.
- `GET /oidc/.well-known/jwks.json`: the public keys of every retained signing key, with
  `Cache-Control: max-age=3600`.

Federation services fetch both anonymously, so `platform-access.ts` lets `GET` and `HEAD` of
exactly these two documents through without a session. When company Access protection gates the
API origin, the installer also creates a path-scoped Access application for
`<api host>/oidc/.well-known` with a single Bypass policy for Everyone. A more specific path
application takes precedence over the company application on the hostname. This is the same
reconciler and pattern as the `/health` exception on the dispatch health hostname
(`platformAccessWorkloadIdentityTargets` in `packages/void/src/cli/platform-access-health.ts`).
An operator who manages Access themselves is asked to create that exception.

The company application is not changed. Its definition is fingerprinted when protection is
enabled, so adding a public path override to it later would be refused as drift.

### Signing keys

The installer generates the keys and sets them on both the API and proxy Workers, as it does
for `JWT_SECRET` (`apiWorkerSecrets`, `proxyWorkerSecrets` in
`packages/void/src/cli/platform-installer-secrets.ts`):

- `WORKLOAD_IDENTITY_KEYS_JSON`: private JWKs keyed by `kid`.
- `WORKLOAD_IDENTITY_ACTIVE_KID`: the key the proxy signs with.

The API publishes the public half of every key. The keys cannot live encrypted in PostgreSQL
because the proxy has no database binding.

Upgrades preserve these keys, as they preserve `JWT_SECRET` and the project-encryption
keyring. To rotate, the operator supplies `VOID_PLATFORM_WORKLOAD_IDENTITY_KEYS_JSON` and
`VOID_PLATFORM_WORKLOAD_IDENTITY_ACTIVE_KID` to `void platform upgrade`, as
`VOID_PLATFORM_PROJECT_SECRET_KEYS_JSON` is supplied today, in two runs:

1. Add the new key, with the old one still active.
2. After the JWKS `max-age` has passed, make the new key active.

A later run removes the old key once the maximum token lifetime has passed.

### Minting

Deploy adds to every tenant Worker:

```ts
{ type: 'service', name: '__VOID_IDENTITY', service: <proxy>, entrypoint: 'WorkloadIdentity', props: { projectId } }
{ type: 'plain_text', name: '__VOID_IDENTITY_ISSUER', text: <issuer URL> }
```

Both names go in `RESERVED_BINDING_NAMES`. This follows the `Images` and `BrowserRun` bindings
(`provisioning/provision.ts`), whose entrypoints read `this.ctx.props.projectId`. Only someone
who can deploy the caller can set `ctx.props`
([Context: props](https://developers.cloudflare.com/workers/runtime-apis/context/#props)), so
a project can mint only its own identity. The proxy token plays no part.

`WorkloadIdentity.token({ audience, lifetimeSeconds })` refuses a suspended project by reading
`project-suspended:<projectId>` in `ROUTING`, as dispatch does. It then signs, with `kid` in the
header:

| Claim        | Value                                                   |
| ------------ | ------------------------------------------------------- |
| `iss`        | The issuer URL                                          |
| `sub`        | `project:<projectId>`                                   |
| `aud`        | The requested audience, 1 to 256 printable ASCII        |
| `iat`, `nbf` | Now                                                     |
| `exp`        | Now plus `lifetimeSeconds`, from 60 to 900, default 300 |
| `jti`        | A random UUID                                           |

The token omits the slug, which can change.

### SDK

- `getWorkloadToken({ audience, lifetimeSeconds? })` returns `{ token, expiresAt }`. It mints
  on every call, because some relying parties accept each `jti` once. Apps cache the
  credentials they exchange it for.
- `verifyWorkloadToken(request)` verifies a bearer token against the JWKS of the platform's
  current issuer (cached by `jose`'s `createRemoteJWKSet`). It checks the signature,
  `iss`, `exp`, `nbf`, and that `aud` is `project:` plus the Worker's `__PROJECT_ID`, and
  returns `{ projectId }` or `null`.
- The current issuer comes from `__VOID_IDENTITY.issuer()`, which returns the proxy's
  `WORKLOAD_IDENTITY_ISSUER`. An isolate reuses it for 60 seconds. `__VOID_IDENTITY_ISSUER` is
  the fallback for a proxy without the method. The issuer follows the API hostname, so adding
  the first custom API hostname changes it. A value fixed at deploy would make every receiving
  project refuse tokens until it redeployed.

Without the bindings, both throw an error naming the requirement.

### Relying parties

**Cloud provider.** Register the issuer as an OIDC identity provider and trust tokens whose
`aud` is the provider's expected audience and whose `sub` is `project:<projectId>`. The app
exchanges the token for short-lived credentials.

**Another project.** The caller sets `audience` to `project:<receiving project ID>`, not an
origin, because a project has several hostnames and its slug can change. The receiver calls
`verifyWorkloadToken`. Its Access policy must still admit the request.

For calls between projects on one installation, [app-to-app calls](./0105-app-to-app-calls.md)
are the preferred path: they stay inside the platform, never meet Access, and can carry the
person. Workload identity tokens are for relying parties outside the platform, such as cloud
providers and external services that verify a token against the issuer's JWKS.

### Installation setting

Off by default. `void platform upgrade --workload-identity` turns it on and generates the first
key, as `--images` and `--security-audits` turn on their features. While off, the discovery
routes return 404, deploy adds neither binding, and `token()` refuses. Native Cloudflare
deploys are unaffected.

## Options considered

| Option                                                                             | Why not                                                                                                  |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Per-project key pair stored as a project secret                                    | The private key is readable by app code.                                                                 |
| Proxy HTTP route authenticated with `projectId` and `__VOID_PROXY_TOKEN`           | Another tenant holding both could mint that project's identity through its own `__VOID_PROXY` binding.   |
| Per-project identity Worker, as the Sandbox controller uses                        | One Worker per project for what one entrypoint with props provides.                                      |
| API-generated keys written to a proxy secret at runtime, public keys in PostgreSQL | Nothing lets the API edit proxy secrets today. The installer already manages secrets both Workers share. |
| Access service tokens or Linked App Tokens                                         | Static credentials that only Cloudflare Access relying parties accept.                                   |

## Security

- **Audiences.** Relying parties must pin `sub`. Pinning only `aud` admits every project on
  the installation.
- **Revocation.** None per token. Lifetimes are capped at 15 minutes. Suspending a project or
  turning the feature off stops new tokens.
- **Key exposure.** A leaked signing key signs for any project. The keys sit on the same two
  Workers that hold `JWT_SECRET`. For a leak, rotate in one run: add and activate a new key and
  drop the leaked one, accepting that tokens it signed stop verifying.
- **Rate limits.** The proxy limits mints to 60 a minute per project with a
  `WORKLOAD_IDENTITY_RATE_LIMIT` rate-limit binding. Billing metering covers only Browser Run
  and Images, so it does not apply.

## Future: Cloudflare federated credentials

Cloudflare's `federated_credentials` and `oidc_tokens` bindings are not supported on user Workers
in dispatch namespaces, so projects here cannot use them
([reference](https://developers.cloudflare.com/workers/configuration/federated-credentials/oidc-identity/#platform-limitations)).
If that changes, the public surface stays `getWorkloadToken()` and `verifyWorkloadToken()`. Apps
treat the token as opaque, and `lifetimeSeconds` is an upper bound, because Cloudflare tokens live
five minutes. Provider `fetch()` bindings would be added beside them, keeping the token functions
for other providers.

A move to Cloudflare's issuer changes what relying parties trust: the issuer is
`https://oidc.cloudflare.com/accounts/<account ID>` and `sub` is `worker:<worker ID>`, so cloud
trust policies must be registered again. `verifyWorkloadToken()` would also need a worker-to-project
mapping to keep returning `{ projectId }`.
