---
description: 'Open the platform URL, connect the CLI, and deploy the first app into the shared Cloudflare account.'
outline: deep
prev:
  text: Overview
  link: /guide/self-hosted-platform
---

# First Deployment

Use the API URL of the platform you installed or the one your administrator shared. Open it in a browser to see the welcome page, CLI connection instructions, and administrator dashboard link.

If you used the Void browser installer, [set up the first administrator](../administration/access.md#signing-in) and save [both recovery files](./maintenance.md#browser-installations) first. For a dashboard at `https://void-team-api.example.workers.dev/admin`, the API URL is `https://void-team-api.example.workers.dev`.

## Connect and deploy

If you don’t have the Void CLI yet, install it with Node.js 24.22+ or 26.12+.

```sh
pnpm add --global void
```

In a [new Void app](../../quickstart.md) or one you haven’t linked yet, replace the example hostname with your platform’s API hostname. If Cloudflare Access protects the API, [install `cloudflared`](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/) before connecting.

```sh
void connect void-team-api.example.workers.dev
void deploy --platform void --project my-first-app
```

`void connect` validates the platform and signs you in when needed. Confirm project creation when deploy asks. To use a project that already exists, run `void project link` instead. An app already linked to another platform keeps its existing destination; use a fresh app directory for your first test.

Once accepted by the platform, a deployment continues independently of the CLI connection. The CLI reconnects automatically after a connection failure. Use `void project status` to inspect a deployment after closing the CLI, or `void project cancel` to request cancellation.

The CLI stores login credentials in your system keychain, separately for each platform URL. With no URL, `void connect` offers Cloudflare or a Void platform; `void connect --platform void` offers saved platforms and an option to enter another URL.

## Deploy from CI

For CI, create a bounded, project-scoped deploy credential while signed in as
the project owner:

```sh
void project token create --name ci --expires-in 30
```

Store the printed `VOID_TOKEN` and `VOID_API_URL` in the CI secret manager, then
run `void connect "$VOID_API_URL" --no-login` before deploying in each fresh CI
environment. Project files do not replace this connection step. CI cannot answer
the project prompt, so choose the project before `void deploy`: set `VOID_PROJECT`,
pass `--project <slug>`, or commit `.void/project.json` from `void project link`.
New apps ignore `.void` in `.gitignore`; to commit the link, replace that line
with `.void/*` and `!.void/project.json`. Rotate with `void project token renew <id>` and revoke with
`void project token revoke <id>`.

Don't put your own login token in CI. It can act on everything your account can,
and it ends when you log out. A project token reaches only one project, can be
revoked on its own, and expires within 90 days.

If Cloudflare Access protects the platform, Access proof and the project
credential are both required; the service token does not grant Void user or
operator authority. A deploy that uses prerendering or remote bindings calls
both the API and proxy, so store `VOID_ACCESS_CREDENTIALS` in the CI secret
manager with entries for both exact HTTPS origins. Include both entries even
when the same admitted service-token pair is used for both origins:

```json
{
  "https://void-team-api.example.workers.dev": {
    "CF_ACCESS_CLIENT_ID": "<service-token client ID>",
    "CF_ACCESS_CLIENT_SECRET": "<service-token client secret>"
  },
  "https://void-team-proxy.example.workers.dev": {
    "CF_ACCESS_CLIENT_ID": "<service-token client ID>",
    "CF_ACCESS_CLIENT_SECRET": "<service-token client secret>"
  }
}
```

`VOID_ACCESS_ORIGIN` can scope credentials to one origin only; setting it to
the API origin does not authorize proxy requests.

## Check platform health

As an administrator, verify the platform you connected to and sign in with the administrator login method selected during setup. This session is separate from the account you use to deploy apps.

```sh
void platform status
void platform auth login
void platform system health
```

If you manage more than one platform, use [`void platform list` and `void platform use`](../../../reference/cli/platform.md) to select a connection.

## Managing Access

If signup is restricted to invited users, allow a teammate’s verified email address. For Cloudflare Access sign-in, make sure the teammate also meets your Access policy.

```sh
void platform signup allow email teammate@example.com
```

Void shows the proposed access change and asks you to confirm it. Once approved, share the platform’s API URL so your teammate can connect and sign in.

To allow GitHub logins, domains, or OIDC identities, or to open signup, see [Giving People Access](/guide/platform/administration/access#giving-people-access).

Your administrator session lasts for one hour. Use it to inspect users, projects, logs, and platform health. The [Platform Administration guide](/guide/platform-administration) walks through those workflows, previews, and automation. You can also open `<API origin>/admin/login` to use the browser admin UI.

### Protect Project Hostnames with Zero Trust

After installation, an administrator can require Cloudflare Access on new project hostnames while allowing each project owner or project administrator to opt out. This is independent of Access login and protection for the platform API itself, and it needs its own Cloudflare API token. See [Project Zero Trust](/guide/platform/administration/zero-trust) for the requirements, setup command, and recovery.
