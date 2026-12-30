---
description: 'Preview platform changes, follow logs, and check health from an administrator session.'
outline: deep
---

# Operations

## Previewing Changes

Commands that change the platform show the affected objects before asking for confirmation. To inspect a change without applying it, add `--plan`:

```sh
void platform user suspend <user-id> --reason "Investigating unexpected traffic" --plan
```

The preview shows which account will be suspended and the effect on its projects. Run the command again without `--plan` to confirm interactively, or use `--yes` when the change is ready to apply:

```sh
void platform user suspend <user-id> --reason "Investigating unexpected traffic" --yes
```

Scripts must use `--yes` to apply these changes. The `void platform auth` session commands run directly and do not use `--plan` or `--yes`; changes under `void platform config auth` do use previews and confirmation. After a change, `void platform system events` shows the administrator, affected objects, and recorded outcome.

Changes can take longer when an account owns many resources. Requests that change the platform allow five minutes by default; use `--timeout` to set a different limit in seconds:

```sh
void platform user delete <user-id> --timeout 600 --plan
```

If a request times out or loses its connection, some work may already have finished. Check the affected objects and `system events` before retrying. Void reports partial results when it can and does not automatically repeat the change.

## Project Bindings

On a self-hosted platform, you can give one production project access to an existing Worker or [Secrets Store entry](https://developers.cloudflare.com/secrets-store/integrations/workers/). Bindings start off. The account operator approves resources, then a platform administrator decides which projects may use each one. Anyone who can deploy production code to a project can use its grants. Previews never receive them.

### Approve a service

Suppose your team has a Worker named `repository-bridge` that lists repositories. Give the Worker only the permissions it needs and have it check the method, path and inputs of every request. The app controls the request. For a service in another account, deploy a bridge in the platform account that already has permission to call it. The bridge can keep credentials private.

On the machine that manages the platform, save the following as `bindings.json`.

```json
[{ "name": "repositories", "service": "repository-bridge" }]
```

Review the change and apply it to your installation.

```sh
void platform upgrade <installation> --bindings bindings.json --plan
void platform upgrade <installation> --bindings bindings.json
```

The file replaces the approved list. Omit `--bindings` on later upgrades to keep it. Use `[]` to remove every resource. Changing a name or target gives it a new ID. Remove the old grant before granting the replacement. Revoke grants before reusing a Worker name or secret name for a different purpose.

### Grant access to a project

Open **Project bindings** in the admin dashboard and enable bindings. Search for the project, select **repositories**, enter `REPOSITORIES` as the binding name and choose **Grant access**.

From an [administrator session](../../../reference/cli.md#void-platform-auth-login), use the resource ID from `bindings list` and the project ID from `project list`.

```sh
void platform bindings enable
void platform bindings list
void platform project list
void platform bindings grant <resourceId> <projectId> REPOSITORIES
```

Deploy the app again. The binding appears on the next production Worker deployment. Leave `cloudflare.services` out of the app config. Tell TypeScript about the binding in a file included by your tsconfig.

```ts
// bindings.d.ts
import type {} from 'void';
import type { Fetcher } from 'void/cloudflare';

declare module 'void' {
  interface CloudBindings {
    REPOSITORIES: Pick<Fetcher, 'fetch'>;
  }
}
```

Call the service from a server handler.

```ts
// api/repositories.ts
import { defineHandler } from 'void';

export const GET = defineHandler((c) =>
  c.env.REPOSITORIES.fetch('https://bridge.internal/repositories'),
);
```

The platform checks the grant in its database on every call. Services support `fetch()` only. The platform does not forward arbitrary RPC methods or follow redirects on behalf of the app.

### Grant a secret

Only grant a secret if the app may read and copy its value. Otherwise, keep it in the service. To approve a secret alongside the service, replace the example store ID and secret name with the existing Workers-scoped entry in the platform account.

```json
[
  { "name": "repositories", "service": "repository-bridge" },
  { "name": "gateway", "storeId": "0123456789abcdef0123456789abcdef", "secretName": "GATEWAY_KEY" }
]
```

Run the upgrade again, grant **gateway** as `GATEWAY` and redeploy. Add `GATEWAY: { get(): Promise<string> }` to `CloudBindings`. Read the value with `await c.env.GATEWAY.get()` on the server. Keep secret values out of the file, logs and responses.

### Revoke access

Choose **Revoke** next to a grant or use the ID from `void platform bindings list`.

```sh
void platform bindings revoke <grantId>
```

Revocation blocks the next call on every deployment, including a rollback. It cannot cancel work already admitted or erase a secret the app read. Rotate that secret if needed. Transferring ownership ends access. A new grant requires a new deployment.

`void platform bindings disable` revokes all grants. Enabling bindings again starts with no grants. The platform supports up to 64 approved resources and 512 grants. Remove obsolete grants to free space.

## Following Logs

To investigate a deployment, find its ID and follow its runtime logs:

```sh
void platform deployment list --project <project-id>
void platform deployment logs <deployment-id> --since 10m --follow
```

Runtime logs include application messages, exceptions, and HTTP status codes. Without `--follow`, the command reads a page of historical logs. Use `--since` to choose a duration, an ISO date, or a timestamp in milliseconds.

Logs can become available after a request finishes. Following checks a five-minute overlap to pick up delayed records without printing them again. Records delayed longer than that may need a later historical query.

A deployment that fails with "The deployment ran out of time…" or "reached its time limit…" kept the live deployment serving. Each deployment has 10 minutes for its Worker upload and the steps before it. If the app has WebSocket routes, `void/live` streams or its own Durable Object classes, those classes then move to the new release, up to four at a time, by a deadline 3.5 minutes later. Each group of moves keeps half of the time it has left to undo itself if the deploy fails, so up to four classes fit even when the Worker upload uses all 10 minutes. If a deploy fails after they moved, they return to the live release, so WebSocket rooms may briefly have run the failed release and saved data with it. The message names the step that ran out of time. Deploy again. If it fails at the same step again, the app's Worker bundle is too large to upload in time: reduce the number of server modules, such as language grammars or icon sets that each become their own chunk.

Build logs use the build's ID:

```sh
void platform build logs <build-id> --follow
```

Following waits for the final logs before stopping, including diagnostics written after the build's status changes. For a GitHub Actions build, the command gives you the URL of its logs.

## Checking the Platform

### Health checks

Use the overview to see recent activity, or run a health check to test the platform's services and database:

```sh
void platform system overview
void platform system health
```

Health checks use the services configured for the selected platform. An unhealthy result exits with a nonzero status, so the same command can be used in a script.

The dashboard’s **System Status** page refreshes health checks every 30 seconds and shows errors beside the affected service.

Use `void platform upgrade`, `repair`, `disable`, and `enable` to maintain your platform. See [platform maintenance](/guide/platform/installation/maintenance#resume-repair-recover-and-upgrade).

During an upgrade or rollback, the admin UI shows progress at `/admin/status`. See [Follow upgrade and rollback progress](/guide/platform/installation/maintenance#follow-upgrade-and-rollback-progress).

For backups and restores, see [Prepare for disaster recovery](/guide/platform/installation/maintenance#prepare-for-disaster-recovery).

## Outbound network policy {#outbound-network-policy}

By default, project code can send `fetch()` requests to any host. If anyone in your company can publish, you can stop projects from reaching internal hostnames or address ranges. Turn on the outbound network policy with a deny list:

```sh
void platform upgrade --outbound-deny intranet.example.com,10.0.0.0/8 --plan
void platform upgrade --outbound-deny intranet.example.com,10.0.0.0/8 --yes
```

The plan shows `Outbound policy: On, denying intranet.example.com, 10.0.0.0/8`. After the upgrade, a project's `fetch('https://wiki.intranet.example.com/')` gets a `403` response, and the request never leaves the platform. Requests to other hosts are sent unchanged.

Each entry is one of:

- a hostname, which also covers its subdomains, such as `intranet.example.com`
- an IP address, such as `192.0.2.10`
- a CIDR range, such as `10.0.0.0/8` or `fd00::/8`

Addresses and ranges match only URLs that name an IP address, such as `http://10.1.2.3/`. A hostname that resolves to a denied address is not refused, so list internal hostnames as well.

The policy always refuses the platform's own API, proxy and dashboard hostnames, including their workers.dev hostnames, even with an empty list. Use `--outbound on` to turn on only that.

`--outbound-deny` replaces the whole list. Other upgrades keep the current setting. To clear your entries, pass an empty list. To turn the policy off, use `--outbound off`:

```sh
void platform upgrade --outbound-deny "" --yes
void platform upgrade --outbound off --yes
```

While the policy is on:

- Each `fetch()` subrequest from a project runs one more Worker request on the platform account, so subrequest-heavy projects cost more.
- Projects cannot open TCP sockets with `connect()`, so database drivers that connect directly fail. [Hyperdrive](https://developers.cloudflare.com/hyperdrive/) bindings keep working.
- Bindings such as KV, R2, D1, Queues and AI are not subrequests, and the policy does not apply to them.
- `fetch()` calls made inside a project's own Durable Object classes are not checked.
- `fetch()` calls from [Dynamic Workers](/guide/dynamic-workers) are checked like the project's own.
- Sandboxes cannot use the internet. See [Sandboxes](#outbound-sandboxes).
- `void platform rollback` refuses a runtime that does not support the policy. Run `void platform upgrade --outbound off` first.

### Sandboxes {#outbound-sandboxes}

The deny list cannot be applied inside a container, so the policy turns off Sandbox internet access instead:

- A Sandbox started with `enableInternet: true` is refused. The app's Sandbox call rejects with `SandboxUnavailableError`: "Sandbox internet access is off on this Void platform. Start the Sandbox without enableInternet."
- Sandboxes in deployments made before the platform enforced this are refused until their project redeploys. Their app sees "Managed Sandbox is unavailable", and `void project status` tells the project owner to redeploy.
- Sandboxes already running when you upgrade to a platform that enforces this stop within about 30 seconds.

The upgrade plan repeats this on every upgrade while the policy is on. Ask project owners with Sandboxes to redeploy after the upgrade. `void platform status --check` does not list the affected projects.

## Using Scripts

Add `--json` to read a command's result from another program:

```sh
void platform user list --page 1 --limit 50 --json
void platform system health --json
```

Results go to standard output. Command errors go to standard error as JSON and exit with a nonzero status. With `--follow`, each log response is a separate JSON line.

Operator tokens expire after one hour. For CI, mint a new operator token at the start of each job from a valid full API login session belonging to an active administrator. Choose the platform explicitly, inject the full session as `VOID_TOKEN` from your secret manager, and capture the exchange output directly into the protected job environment:

```sh
export VOID_API_URL=https://platform.example.com
VOID_OPERATOR_TOKEN="$(
  printf '%s' "$VOID_TOKEN" | void platform auth token --token-stdin
)" || exit 1
export VOID_OPERATOR_TOKEN
unset VOID_TOKEN
void platform system health --json
unset VOID_OPERATOR_TOKEN
```

An administrator's `VOID_TOKEN` in CI is a full administrator credential. Keep it out of deploy pipelines, which should use a [project deploy token](../installation/first-deployment.md) instead.

Disable shell tracing for the exchange and do not write either token to logs or plaintext files. A full API login session expires after the platform's [session length](./access.md#session-length) and can be revoked sooner; renew it through the normal authenticated login flow and update the protected CI secret. A job that runs longer than one hour must repeat the exchange while its full API session is still valid. An expired operator token cannot refresh itself, and Void does not issue permanent service tokens for administrator automation.

`auth login --token-stdin` performs the same elevation and saves the one-hour operator token in the system keychain for interactive use. See [operator authentication](../../../reference/cli/platform.md#operator-authentication) for the full command syntax.
