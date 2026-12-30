---
description: 'The error body every Void platform API response uses, and the codes that scripts and CI can act on.'
---

# Platform API Errors

When a Void platform API route refuses a request, the response body names the failure with a stable code and explains it in a sentence:

```json
{
  "error": "project_slug_taken",
  "message": "This project slug is already taken. Choose another slug."
}
```

- `error` is a snake_case code. It stays the same across platform releases, so branch on it.
- `message` is written for a person. Show it as it is, and don't match on it: its wording can change.

Some errors add fields of their own, such as `deployment` on `deployment_in_progress`. The tables below list them.

Two kinds of failure don't use this shape:

- A path or method the platform has no route for, such as `POST /capabilities`, answers a plain-text `404 Not Found`. A 404 with no JSON body means the route doesn't exist on this platform, for example because it is older than the feature you called. A 404 with a JSON body is a real miss, such as `project_not_found`.
- `GET /health` reports a failed check as `503` with `{ "status": "unhealthy" }`, the same shape as its `{ "status": "ok" }` success.

The `void` CLI reads these codes itself, so you only need them when you call the API directly, for example from a CI script, or when you read `--json` output. The [CLI reference](./cli.md) covers what each command prints.

```ts
const response = await fetch(`${platformUrl}/projects`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ slug: 'my-app' }),
});
if (!response.ok) {
  // A route the platform doesn't have answers plain text, not JSON.
  const body = (await response.json().catch(() => null)) as {
    error: string;
    message: string;
  } | null;
  if (body?.error === 'project_slug_taken') {
    // Pick another slug and try again.
  }
  throw new Error(body?.message ?? `HTTP ${response.status}`);
}
```

## Retry Later

These failures pass on their own. Wait, then send the same request again.

| Code                             | Status | When                                                             | Extra fields                                                    |
| -------------------------------- | ------ | ---------------------------------------------------------------- | --------------------------------------------------------------- |
| `platform_busy`                  | 503    | The platform has spent its Cloudflare read budget for now        | `retryAfterSeconds`, also sent as the `Retry-After` header      |
| `platform_disabled`              | 503    | An administrator paused the platform, or it is mid-upgrade       | `reason: 'maintenance'` while an upgrade or repair is running   |
| `deployment_in_progress`         | 409    | Another deploy, rollback or D1 restore of the project is running | `deployment`, the ID of the running deployment, if there is one |
| `deployment_canceling`           | 409    | The previous deploy is still being canceled                      | `deployment`                                                    |
| `branch_head_check_failed`       | 503    | GitHub did not confirm the branch head for a managed build       |                                                                 |
| `concurrent_build_limit_reached` | 429    | The platform is already running as many managed builds as it can |                                                                 |

## Sign-in and Credentials

| Code                             | Status | When                                                                                      |
| -------------------------------- | ------ | ----------------------------------------------------------------------------------------- |
| `unauthorized`                   | 401    | The request has no `Authorization: Bearer` header                                         |
| `invalid_token`                  | 401    | The token is malformed, expired, or was issued by a sign-in that has ended. Sign in again |
| `session_revoked`                | 401    | The sign-in behind the token was revoked. Sign in again                                   |
| `account_suspended`              | 403    | The account is suspended. A platform administrator can restore it                         |
| `deploy_credential_revoked`      | 401    | The project credential expired or was revoked. Ask the project owner to issue a new one   |
| `preview_authorization_required` | 403    | A private preview project can only be changed with a preview authorization                |
| `project_credential_not_found`   | 404    | The project has no active credential with that ID                                         |

## Access

| Code                              | Status | When                                                                                                                                                                           |
| --------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `project_not_found`               | 404    | The project doesn't exist, or you can't see it                                                                                                                                 |
| `forbidden`                       | 403    | Your role on the project doesn't allow this. `message` names the role you need                                                                                                 |
| `project_owner_suspended`         | 403    | The project's owner is suspended                                                                                                                                               |
| `platform_administrator_required` | 403    | Only a platform administrator can do this                                                                                                                                      |
| `capability_unavailable`          | 501    | The platform doesn't enable this feature. `capability` names it, such as `customDomains` or `flagship`, and the message includes the command that turns it on, if there is one |
| `cli_outdated`                    | 426    | The CLI is older than the platform supports. `minVersion`, if present, is the oldest it accepts                                                                                |

## Projects

| Code                            | Status     | When                                                               |
| ------------------------------- | ---------- | ------------------------------------------------------------------ |
| `invalid_project_slug`          | 400        | The slug is empty, too long, uses other characters, or is reserved |
| `project_slug_too_short`        | 403        | The project's plan doesn't allow slugs of five characters or fewer |
| `project_slug_taken`            | 409        | Another project uses the slug                                      |
| `project_slug_held`             | 409        | The slug belonged to a deleted project and is held for its owner   |
| `project_limit_reached`         | 403        | The plan's project limit is reached                                |
| `project_deleting`              | 409 or 410 | The project is being deleted                                       |
| `project_operation_in_progress` | 409        | Deletion is waiting for a running operation to finish              |

## Deploys and Rollbacks

| Code                              | Status | When                                                                                                                                                                                   |
| --------------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worker_modules_missing`          | 409    | Some uploaded Worker modules expired. `missing` lists them; upload them and deploy again                                                                                               |
| `deploy_build_inactive`           | 403    | The build behind this deploy token has finished or been canceled. Start a new build                                                                                                    |
| `destructive_rollback`            | 400    | The database has migrations that the target deployment doesn't. `destructiveMigrations` lists them. A rollback doesn't undo them; confirm to roll back anyway                          |
| `rollback_migrations_unconfirmed` | 409    | After a restore, the database doesn't list migrations that the deployment may need. `missingMigrations` lists them. Send exactly those in `allowMissingMigrations` to roll back anyway |
| `applied_migrations_changed`      | 409    | The database lost migrations that this request builds on, for example in a restore. `missingMigrations` lists them. Read the applied migrations again                                  |
| `d1_database_ambiguous`           | 409    | The project has more than one D1 database, and no live deployment says which one it uses. Deploy the app, then try again                                                               |
| `bookmark_of_another_database`    | 409    | The D1 bookmark belongs to a database that the live deployment doesn't use. Nothing was restored                                                                                       |
| `live_database_changed`           | 409    | Another D1 database became live after an earlier request read or named one. Nothing was migrated, renamed or restored. Run the command again                                           |
| `d1_database_unconfirmed`         | 409    | The project has more than one D1 database, and an older CLI didn't say which one it read. No migration was applied. Update the CLI                                                     |
| `restore_point_failed`            | 502    | Cloudflare gave no D1 bookmark, so this request migrated or restored nothing. Try again                                                                                                |
| `restore_refused`                 | 400    | Cloudflare refused the D1 restore, for example because the bookmark expired                                                                                                            |
| `restore_rate_limited`            | 429    | Cloudflare allows 10 restores of a database in 10 minutes. Try again later                                                                                                             |
| `restore_unconfirmed`             | 502    | The D1 restore may have finished. `previousBookmark` undoes it                                                                                                                         |
| `restored_database_unreadable`    | 502    | After a restore, Void could not read which migrations the D1 database has. Nothing was deployed or migrated. Try again                                                                 |
| `deployment_not_found`            | 404    | The deployment isn't part of this project                                                                                                                                              |
| `subdomains_unavailable`          | 409    | The project can't have subdomains, for example on a platform without a domain                                                                                                          |
| `certificate_missing`             | 409    | No certificate covers the project's subdomains. A platform administrator can order one                                                                                                 |
| `certificate_check_failed`        | 503    | The certificate check failed because of a Cloudflare error. Try again                                                                                                                  |
| `project_domain_changed`          | 409    | The project's separate domain or live deployment changed while the deploy or rollback was starting. Try again                                                                          |

If Void could not read the D1 database for a rollback, it compares with the list of migrations that it saved last. `destructive_rollback` and `rollback_migrations_unconfirmed` then name the database in `unreadDatabase`.

When Cloudflare doesn't let the platform's token read certificates, because it's invalid or lacks the permission, a deploy with [`routing.subdomains`](../guide/edge/subdomains.md) still succeeds. `GET /projects/:id/deploy/subdomains` and a rollback then return a `certificateWarning` to show to the user. The `done` event of `POST /projects/:id/deploy` also contains it. To show the warning before the deploy, send the `GET` request first. On platforms up to 1.21, the deploy fails with `certificate_check_failed` and status 409.

## Durable Object Classes

Read `GET /projects/:id/durable-objects/:className/deletion` before you delete a class. It lists what the delete removes, with a `confirmation`. Send that back as `DELETE /projects/:id/durable-objects/:className?confirmation=…`.

| Code                                   | Status | When                                                                                                                                                      |
| -------------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `durable_object_class_in_use`          | 409    | The live deployment uses the class, or an unfinished Workflow run is on an older deployment that does. `deployment` names that older deployment           |
| `durable_object_class_not_found`       | 404    | The project has no such class, or it was already deleted                                                                                                  |
| `durable_object_confirmation_required` | 400    | The delete has no `confirmation`                                                                                                                          |
| `durable_object_deletion_changed`      | 409    | The class or the deployments that use it changed since you read the `confirmation`. Nothing was deleted. Read it again                                    |
| `durable_object_deletion_canceled`     | 409    | The class was deployed again before its data was deleted, so the data was kept. `retiredDeployments` lists deployments that still can't be rolled back to |
| `project_requires_normalization`       | 409    | The project doesn't record which deployment is live. A platform operator must run `void platform project normalize`                                       |

## Secrets and Feature Flags

| Code                        | Status | When                                                                                             |
| --------------------------- | ------ | ------------------------------------------------------------------------------------------------ |
| `invalid_secret_name`       | 400    | The name isn't a valid environment variable name                                                 |
| `reserved_binding_name`     | 400    | The name is used by one of the project's bindings                                                |
| `secret_value_too_large`    | 400    | The value is over 128 KiB                                                                        |
| `secret_propagation_failed` | 502    | The secret was saved, but the running deployment didn't pick it up. `liveUpdated` says which did |
| `flags_not_deployed`        | 404    | The project's deployment has no feature flags yet                                                |

## Custom Domains

| Code                         | Status | When                                                                               |
| ---------------------------- | ------ | ---------------------------------------------------------------------------------- |
| `invalid_hostname`           | 400    | The hostname is malformed, or belongs to the platform                              |
| `hostname_in_use`            | 409    | Another project uses the hostname                                                  |
| `domain_limit_reached`       | 409    | The project has reached its domain limit                                           |
| `domain_not_found`           | 404    | The domain isn't attached to this project                                          |
| `domain_managed_by_platform` | 409    | A platform administrator assigned this domain. Only an administrator can remove it |

## Team

| Code                             | Status | When                                                     |
| -------------------------------- | ------ | -------------------------------------------------------- |
| `registered_user_not_found`      | 404    | No platform user has that email address                  |
| `project_member_exists`          | 409    | The user is already a member                             |
| `project_member_not_found`       | 404    | The user isn't a member                                  |
| `project_owner_not_member`       | 409    | The owner can't be invited, or have their role changed   |
| `project_owner_cannot_leave`     | 409    | The owner can't leave their own project                  |
| `too_many_pending_invitations`   | 409    | The project has too many open invitations                |
| `project_invitation_not_found`   | 404    | The invitation doesn't exist                             |
| `project_invitation_expired`     | 409    | The invitation has expired. Ask for a new one            |
| `project_invitation_not_pending` | 409    | The invitation was already accepted, declined or revoked |

## GitHub

| Code                             | Status | When                                                               |
| -------------------------------- | ------ | ------------------------------------------------------------------ |
| `github_identity_required`       | 403    | Link your GitHub account first, with `void github link`            |
| `github_already_linked`          | 409    | Your account already has a GitHub identity                         |
| `github_identity_conflict`       | 409    | That GitHub identity is linked to another platform user            |
| `installation_not_found`         | 404    | The GitHub App installation isn't known to the platform            |
| `installation_inactive`          | 409    | The installation is suspended or removed. Reinstall the GitHub App |
| `repository_not_accessible`      | 400    | The installation can't see the repository                          |
| `project_already_connected`      | 409    | The project is already connected to a repository                   |
| `github_connection_not_found`    | 404    | The project isn't connected to a repository                        |
| `connect_authorization_required` | 403    | Connecting needs an interactive sign-in                            |
| `invalid_connect_grant`          | 403    | The connect approval expired. Run `void github connect` again      |

## Security Audits

| Code                                          | Status | When                                                        |
| --------------------------------------------- | ------ | ----------------------------------------------------------- |
| `security_model_not_allowed`                  | 422    | The platform doesn't allow that model                       |
| `provider_notice_not_accepted`                | 422    | Accept the model provider's notice before running an audit  |
| `no_public_request`                           | 409    | The project has no request to go public                     |
| `public_request_closed`                       | 409    | Someone protected the project or the request finished first |
| `security_public_request_has_urgent_findings` | 409    | Open urgent findings block a bypass. `blockers` lists them  |

## Analytics

| Code                    | Status | When                                      |
| ----------------------- | ------ | ----------------------------------------- |
| `analytics_unavailable` | 503    | Cloudflare Analytics Engine didn't answer |
| `invalid_host`          | 400    | The `host` filter isn't a valid hostname  |

## Other Codes

Every other failure has a code too, such as `invalid_json`, `invalid_request` or `internal_error`. They mean the request or the platform needs fixing rather than a different action from your script, so `message` is the useful part.

## Older Platforms

Platforms released before 1.19 put a sentence in `error` for most failures, such as `project not found`, and sometimes leave out `message`. Current CLIs recognize the sentences they act on, so they work with those platforms. A script that calls an older platform should fall back to `error` when there is no `message`.

The platform reads `X-Void-CLI-Version` and sends older CLIs the sentences they act on. Clients that send version 1.19 or later get codes.

Requests without that header also get codes, with two exceptions for older CLIs that omit their version. On HTTP 503, platform discovery can return `Platform disabled` so `void platform status` recognizes paused traffic. Operator deployment logs can return `platform busy` so `--follow` waits and retries.
