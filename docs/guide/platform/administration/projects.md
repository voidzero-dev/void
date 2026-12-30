---
description: 'Find users, inspect their projects and usage, and change the plan assigned to an account.'
outline: deep
---

# Users and Projects

## Managing Users and Projects

Start by finding the user you want to inspect:

```sh
void platform user list --search teammate
void platform user show <user-id>
```

Use the ID from the list in the second command. The detail view shows the user's projects and usage. You can change their plan or list just their projects:

```sh
void platform user plan <user-id> pro
void platform project list --user <user-id>
void platform project show <project-id>
```

Project details include resources, domains, and recent builds and deployments. The [audit log](#project-audit-log) shows who changed a project. The [command reference](../../../reference/cli/platform.md#operator-commands) also covers suspending and restoring users, deleting projects, and removing accounts.

### Names of Deleted Projects {#deleted-project-names}

A project's slug names its hostname, the OAuth callbacks registered for it, and its mailbox on the shared mail domain. When a project is deleted, Void holds its slug and email alias for 30 days so the next person to claim the name does not receive its traffic or mail. During that time only the former owner or a platform administrator can create a project or set an email alias with that name. Anyone else is told the date the hold ends.

To keep a name from being claimed after the hold ends, sign in as a platform administrator and create a placeholder project with that slug.

### Project Audit Log {#project-audit-log}

Each project has one audit log of who changed its team, secrets, database URL, separate domain and security settings, who deleted stored data or restored the database, and who deleted the project. Read it newest first with the project ID:

```sh
void platform project audit-log <project-id>
void platform project audit-log <project-id> --page 2
```

The audit log stays after the project is deleted, so you can still find out who deleted it and what changed before. Each entry shows the slug the project had at the time and who acted: a user, a platform administrator, or Void itself, such as when previews expire.

| Change                                                                               | Recorded                                                                                                  |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| Invitations, joining, leaving, role changes and member removals                      | The member and, where it applies, the roles                                                               |
| The project transferred to another owner                                             | The new and the previous owner                                                                            |
| A secret set or deleted                                                              | The secret's name, and the project token that set it, if one did                                          |
| The database URL set                                                                 | That it changed                                                                                           |
| The D1 database restored                                                             | The bookmark or time it was restored to, the bookmark that undoes it, and whether Cloudflare confirmed it |
| [A separate domain](../installation/domains.md#project-domain) assigned or removed   | The domain                                                                                                |
| An unused Durable Object class deleted                                               | The class, and the deployments that can no longer be rolled back to                                       |
| That deletion canceled, because an earlier platform release deployed the class again | The class                                                                                                 |
| [Zero Trust protection](./zero-trust.md) turned on or off                            | Who changed it                                                                                            |
| The project's monthly security scan cap changed                                      | The old and new cap                                                                                       |
| A request to make the project public, and its outcome                                | The request and the state it reached                                                                      |
| The project deleted                                                                  | Who deleted it                                                                                            |

Secret values and database URLs are never recorded. To see the details of each change, such as the token that set a secret, use `--json`. When a project token set a secret, the entry's user is the one who created the token.

### Platform Administrators

Have the person sign in to the platform first. Then open **Users** in the admin
dashboard, select their account, and choose **Administrator** under **Platform
role**. Save the role and ask them to sign in to the admin dashboard. Choose
**User** to remove administrator access.

From the terminal, use `void platform user role <user-id> admin` or
`void platform user role <user-id> user`. Add `--plan` to preview the change.
Void keeps at least one active administrator.

### Project Teams

In the admin dashboard, open a project to view its team. Search for a platform user and choose a role to add them immediately; an email address is not required. You can also change or remove existing members. To remove the owner, transfer ownership first.

Pending invitations remain visible until accepted or revoked. If an invitation cannot be sent by email, share its ID so the user can accept it with `void project team accept <invitation-id>`.

Removing a collaborator or admin, changing one to reader, or suspending or deleting their account [replaces the project's platform credentials](../../project-collaboration.md#change-or-remove-access), the same as the CLI.

### Reserved Project Names {#reserved-project-names}

A project's slug is also its hostname under the application domain and its mailbox on the shared mail domain, so Void refuses names that people would mistake for the platform or the company. Besides common names such as `api`, `www` and `postmaster`, new projects and email aliases cannot use:

- role names: `ceo`, `finance`, `helpdesk`, `hr`, `it`, `legal`, `payroll` and `people`;
- the label under the application domain of this installation's API, dashboard, proxy and email gateway hostnames. With the application domain `apps.example.com` and the API at `void.apps.example.com`, no project can be named `void`.

Existing projects keep their names and their mail. To hold any other name, sign in as a platform administrator and create a placeholder project with that slug.

### AI Logging

Keep prompt and response bodies out of a project's AI Gateway logs while retaining request metadata:

```sh
void platform project ai-logging <project-id> metadata
```

Only platform administrators can change this setting. It covers the project's AI requests through the platform, including calls with the app's own provider key and calls from the dev server.

Use `off` to store no log entry or `full` to include prompts and responses. Use `inherit` to follow the owner's [plan default](./plans.md#ai-gateway-logging), then the gateway's own setting. A project setting overrides its plan default.

The command reports when new requests are expected to follow the change, normally within 2 minutes after publishing. Check progress on the project's dashboard page or with `void platform project show <project-id>`. See the [command reference](../../../reference/cli/platform-users.md#ai-gateway-logging) for logging scope, status messages, and recovery steps.

### Browser Run Rate {#browser-run-rate}

Give one project a different Browser Run request rate than its owner's [plan](./plans.md) allows:

```sh
void platform project browser-rate <project-id> 300
```

This project can now make up to 300 Browser Run requests per 10 seconds. To restore the plan rate, pass `inherit` instead of `300`. Changes take up to two minutes. Run `void platform project show <project-id>` to check the override, the plan rate, and the effective rate.

### Transferring Project Ownership

Only an installation administrator can change a project's owner. The new owner must already have an account on this platform. In the dashboard, search for the new owner on the project page and preview the transfer before applying it. The CLI accepts a user ID:

```sh
void platform project owner <project-id> <new-owner-user-id> --plan
void platform project owner <project-id> <new-owner-user-id> --yes
```

The preview shows both owners, their plans and suspension state, blockers, and the changes to routing and usage counters. If the new owner already owns as many projects as their plan's [project limit](./plans.md#project-limit) allows, the preview lists that as a blocker and the transfer is refused. A private preview counts against the owner's ten previews instead. Wait for active rollbacks and builds to finish. For an ordinary active deployment, wait or use `void platform deployment cancel <id>`; rollback deployments cannot be canceled. A Sandbox controller from a deployment made before the platform's per-project controllers also blocks transfer until its cleanup completes, even if no Sandbox container is running; the preview identifies that deployment. The project's own Sandbox controller doesn't block: the transfer moves it to the new owner, which restarts the project's running Sandboxes, and releases the previous owner's Sandbox capacity. If that step fails, the transfer reports an incomplete convergence; retry the transfer.

After the transfer, the former owner becomes a project administrator. Existing project tokens are revoked; create replacements as the new owner. The new owner's plan and limits apply immediately. Its AI logging default normally applies within 2 minutes, unless the project has its own setting.

Earlier usage stays with the former owner; later usage counts toward the new owner's limits. If the command reports an incomplete transfer, inspect the project and operator event log before retrying it.

## Account Limits and Administrator Access

By default, new users on a self-hosted installation start with the `custom` profile, which
does not cap application requests, AI usage, deployment frequency, or retained
Worker deployments. Named profiles such as `pro` apply the platform's quota and
retention policies; they do not purchase Cloudflare services or bill your users.
Storage figures are not a hard storage-quota boundary. Set an operating budget
and retention policy before opening signup beyond your invited team.

Use [Plans and Limits](/guide/platform/administration/plans) to define your own
plans, change limits, or choose a different default for new accounts.

The last active administrator cannot be deleted or suspended, including through
the browser admin UI. Another administrator must still have access. Automatic
usage limits do not remove administrator access and do not count as a manual
suspension.

When removing another administrator, Void revokes their administrator access
before changing application traffic or deleting resources. If cleanup fails,
access stays revoked and the error describes the partial result. A remaining
administrator can inspect it and retry cleanup.
