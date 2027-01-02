---
description: 'Define resource limits for accounts on your platform. Plans do not bill users or purchase Cloudflare services.'
outline: deep
---

# Plans and Limits

Plans define the resource limits you assign to accounts on your platform. They do not bill users or purchase Cloudflare services. Sign in with an administrator account and open **Plans** in the administration dashboard, or use the CLI:

```sh
void platform auth login
void platform config plans
```

Choose a plan to inspect or edit it, copy one into a new plan, or choose the default for new accounts. Changes require no app or platform redeploy.

## Signup Default

A new installation gives new accounts the `standard` plan. It has the limits of `pro`, plus 20 projects per account and 20 D1, KV, R2 and Queue resources per project:

- Per account each month: 100 million requests, 500,000 AI neurons, 200 Sandbox hours, 20 Browser Run hours and 50,000 image transformations.
- Per request: 50 ms of CPU by default, up to 30 seconds when an app asks for more, and 1,000 subrequests.
- 3,000 deploys a day, 25 retained deployments, 10 simultaneous Sandboxes, and 3 simultaneous builds of up to 15 minutes.

The first administrator starts on `standard` too. To lift your own limits, move your account to `custom` with `void platform user plan <user-id> custom --yes`.

The `custom` plan has no limits except the [Sandbox size](#sandbox-size). An installation that had accounts before `standard` existed keeps `custom` as its signup default, and every account keeps its plan. To bound new accounts there, make `standard` the default:

```sh
void platform config plans default standard --yes
```

If you saved plan changes before `standard` existed, your catalog doesn't have it. Resetting it adds the built-in plan with its current limits, and later releases keep its defaults up to date. Then make it the default:

```sh
void platform config plans reset standard --yes
void platform config plans default standard --yes
```

If your catalog already has a plan of your own with the ID `standard`, upgrading leaves it unchanged. Resetting it replaces its limits with the built-in ones; the preview shows the difference.

## Use the Dashboard

Open **Plans** to see each plan's stable ID, account count, and signup default. Choose **Add plan** to copy an existing plan, or **Edit** to change its display name, limits, build size, permission to use short project slugs, and [AI Gateway logging default](#ai-gateway-logging).

Choose **Review changes** to compare the current and proposed settings and see how many accounts are affected. Review any quota warnings, then choose **Apply changes**. If someone changed the catalog while you were reviewing, open the plan again and create a fresh review.

The edit page also lets you choose the signup default, archive or restore assignments, reset a built-in plan, or remove a plan with an active replacement. Every action has a review step.

Account updates continue automatically on the result page. If you leave the page or an update pauses, open **Plans** and choose **Continue account updates**. Finish pending account updates before changing plans again. Recorded usage and billing periods are preserved.

## Add a Plan

Each plan has a stable ID and an editable display name. Copy a plan to start with its limits, build size, short-slug permission, and AI logging default:

```sh
void platform config plans add team --copy pro --name "Team" --plan
void platform config plans add team --copy pro --name "Team" --yes
```

Assign it to an existing account or make it the default for new accounts:

```sh
void platform user plan <user-id> team --yes
void platform config plans default team --yes
```

Changing the default does not move existing accounts. Renaming a plan does not change its ID or assignments.

## Edit Limits

The interactive menu lets you change one limit at a time. For scripts or several changes, create a JSON file:

```json
{
  "name": "Team",
  "limits": {
    "requestsPerMonth": 10000000,
    "concurrentBuilds": 3,
    "buildTimeoutMinutes": 15
  },
  "buildInstanceType": "standard-4"
}
```

Omitted settings keep their current values. Preview, then apply:

```sh
void platform config plans set team --file team-plan.json --plan
void platform config plans set team --file team-plan.json --yes
```

Limits are nonnegative whole numbers; `0` means unlimited by the plan. Build timeouts always have a platform maximum of 60 minutes; `0` uses that maximum. You can configure:

| Setting                          | Limit                                                                                       |
| -------------------------------- | ------------------------------------------------------------------------------------------- |
| `requestsPerMonth`               | Application requests per account billing month                                              |
| `cpuMsPerRequest`                | Default CPU milliseconds per application invocation                                         |
| `maxCpuMsPerRequest`             | Highest CPU limit an application can request                                                |
| `subRequestsPerInvocation`       | Subrequests per application invocation                                                      |
| `deploysPerDay`                  | Deployments per day                                                                         |
| `aiNeuronsPerMonth`              | AI neurons per account billing month                                                        |
| `retainedDeployments`            | Worker versions kept. The previous active version is retained even at the limit.            |
| `sandboxRuntimeSecondsPerMonth`  | Sandbox runtime seconds per account billing month                                           |
| `sandboxMaxConcurrentInstances`  | Simultaneous Sandbox instances                                                              |
| `sandboxMaxSnapshots`            | Sandbox snapshots a project keeps                                                           |
| `sandboxMaxSnapshotBytes`        | Total bytes of the Sandbox snapshots a project keeps                                        |
| `workflowsPerProject`            | Provisioned Workflow definitions per project                                                |
| `workflowSchedulesPerProject`    | Recurring Workflow cron expressions across all definitions in a project                     |
| `workflowMaxConcurrentInstances` | Unfinished Workflow instances admitted per project, including sleeping and paused instances |
| `browserRuntimeSecondsPerMonth`  | Browser Run seconds per account billing month                                               |
| `browserRequestsPer10Seconds`    | Browser Run requests per app in 10 seconds                                                  |
| `imageTransformationsPerMonth`   | Cloudflare Images transformations per account billing month                                 |
| `concurrentBuilds`               | Simultaneous builds                                                                         |
| `buildTimeoutMinutes`            | Build timeout in minutes                                                                    |
| `maxProjects`                    | Projects an account owns, not counting previews                                             |
| `resourcesPerProject`            | D1 databases, KV namespaces, R2 buckets and Queues a project provisions                     |

### AI neuron limits

Void reads each account's AI usage from AI Gateway analytics every 15 minutes. It uses the runtime token, which needs **Account → Account Analytics → Read** ([token permissions](../installation/credentials.md#runtime-token-permissions)). If a read fails within a billing period, Void keeps the account's last usage and any AI blocks, logs the error, and tries again later. A new billing period still lifts the previous period's blocks.

### Sandbox limits

A running Sandbox checks its account's plan, suspension and runtime budget about every 30 seconds. Its operations reuse the last check for up to 15 seconds instead of checking again. So a suspension or an exhausted runtime budget stops a running Sandbox within about 30 seconds and blocks new operations within about 15.

If a check can't reach the platform, for example a timeout or a database outage, the Sandbox keeps running and tries again. It stops once checks have failed for about 60 seconds since the last one that succeeded. An explicit denial always stops it at once.

Each project has one Sandbox controller. After `void platform upgrade`, the app's next deploy updates it, and its Sandboxes follow these timings.

[Sandbox snapshots](../../sandboxes.md#snapshots) are stored in the platform's Cloudflare account and belong to the project that took them. `sandboxMaxSnapshots` caps how many a project keeps, 10 by default, and `sandboxMaxSnapshotBytes` caps their total size, 20 GB by default. A snapshot counts with everything it's built on, up to the disk of the Sandbox it was taken from. A snapshot past either limit fails with `SandboxLimitError`, and one that would go over the size limit is deleted. Lowering a limit keeps existing snapshots, but the project can't take more until it's below the limit.

Cloudflare keeps every snapshot that a newer one is built on. A Sandbox with `snapshotOnIdle` adds one at each idle stop, so your Cloudflare account can store more than what counts toward the limit. After `destroy()`, the platform deletes them.

The platform deletes a project's snapshots when the app deletes them or the project is deleted. It waits until no running Sandbox started from them and no other snapshot is built on them. It tries to delete up to 200 snapshots an hour, and fewer while Cloudflare's API is slow or limits it. Cloudflare deletes any snapshot 30 days after it was taken or last restored.

A plan that sets `sandboxMaxSnapshots` or `sandboxMaxSnapshotBytes` to anything other than its default blocks a [rollback](../installation/maintenance.md#upgrade-the-platform) to a runtime from before these limits.

#### Sandbox size

Runtime seconds count the same at any size, but an hour on `standard-4` costs up to 55 times an hour on `lite`. `sandboxMaxInstanceType` sets the largest Sandbox an account can start. In `team-plan.json`, next to `limits`:

```json
{
  "sandboxMaxInstanceType": "standard-2"
}
```

```sh
void platform config plans set standard --file team-plan.json --plan
```

The preview shows the change:

```txt
Largest Sandbox: standard-4 → standard-2
```

You can also choose it on the plan's page in the dashboard. Every plan starts at `standard-4`, `custom` included. Use `lite`, `basic` or `standard-1` through `standard-4`, or `none` to leave it to Cloudflare's own limits. A Sandbox fits when its vCPU, memory and disk are each within [that size](../../sandboxes.md#sizes).

A larger Sandbox fails to start with `SandboxLimitError`, and a deploy whose `sandbox.instanceType` is larger stops. Lowering the limit also stops larger Sandboxes that already run, within about 30 seconds.

A plan with any value other than `standard-4` blocks a [rollback](../installation/maintenance.md#upgrade-the-platform) to a runtime from before this limit, which would ignore it. Apps with a `sandbox.instanceType` [in numbers](../../sandboxes.md#sizes) don't block it, but until you upgrade again, they can deploy only with a named size, and moving one to another owner or rolling back to a deployment with numbers fails.

### Workflow limits

Say a project on the Free plan schedules five posts for tomorrow. If all five Workflow instances have started and are sleeping until publication, a sixth waits for a slot before it runs application code. Sleeping, paused, and waiting instances still count toward the project's limit.

| Plan                 | Definitions | Recurring schedules | Concurrent instances |
| -------------------- | ----------: | ------------------: | -------------------: |
| Free                 |           3 |                   1 |                    5 |
| Solo                 |          12 |                   3 |                   25 |
| Pro and Standard     |          32 |                  10 |                  100 |
| Sponsored and Custom |   Unlimited |           Unlimited |            Unlimited |

The schedule limit counts each cron expression across the project's Workflows, including on rollback. Lowering the instance limit lets running instances finish. Each provisioned definition also uses one Worker from the installation's [Cloudflare account limit](https://developers.cloudflare.com/workers/platform/limits/#account-plan-limits).

To replace a Workflow at the definition limit, remove it and deploy. On the default Free plan, deploy once more without it so the last version that used it leaves rollback retention. Plans that keep more versions may need more deploys. Once no retained version uses the old Workflow and its Cloudflare instances and results have expired, deploy the replacement. If your plan retains every deployment, you can raise the definition limit instead.

### Project limit

`maxProjects` is checked when an account creates a project and when an administrator transfers a project to it. Previews have their own limit, and projects being deleted don't count. Lowering the limit keeps an account's existing projects, but it can't create or receive more until it's below the limit.

The built-in `standard` plan allows 20 projects. The other built-in plans and your own plans, including one you named `standard`, have no project limit unless you set one.

### Resource limit

`resourcesPerProject` counts a project's D1 databases, KV namespaces, R2 buckets and Queues. A deploy that would provision more is refused before anything is provisioned. A resource stays with its project until the project is deleted, so one the app no longer binds still counts. A project already above a lowered limit keeps deploying as long as it adds no resources.

The built-in `standard` plan allows 20 resources per project. Other plans have no resource limit unless you set one.

A plan that sets `maxProjects` or `resourcesPerProject` to anything other than its default blocks a [rollback](../installation/maintenance.md#upgrade-the-platform) to a runtime from before these limits.

### Build and runtime limits

The CPU and subrequest limits apply to every invocation of application code: a request, a scheduled job run, a queue batch, a Workflow step, an incoming email, and the readiness check and prerendering a deploy runs before the new version goes live. Deploy migrations run once per deploy without them. A plan change applies the limits to running applications at once, including their queue consumers.

`cpuMsPerRequest` cannot exceed `maxCpuMsPerRequest`. An unlimited default CPU limit requires an unlimited ceiling. Build instance sizes are `standard-3` (2 vCPU, 8 GiB) and `standard-4` (4 vCPU, 12 GiB). New builds use the new size and timeout; running builds keep their recorded settings.

Advanced files can also set `"allowShortSlugs": true` to permit project slugs of five characters or fewer, or `false` to require longer slugs for future changes. Existing project URLs are preserved. Copying a plan inherits this setting; the built-in `free` plan disables it and the other built-in plans enable it.

Plans have no storage limits. Earlier releases showed D1, R2 and KV storage figures that were never enforced; saved plans that contain them still load, and the figures are dropped. Static deployments keep their existing retention policy.

The preview shows the affected account count and checks a sample for accounts already above a proposed quota. Lowering a quota can restrict existing apps, including accounts outside that sample. Usage history and billing periods are preserved, so a plan change does not reset usage. Manual administrator suspensions remain in effect.

A `void/image` render counts toward two limits: the owner’s monthly browser time and the app’s Quick Actions per 10 seconds. Set the rate to `1`, `300`, or `0` (unlimited), or [override it for one project](./projects.md#browser-run-rate). Rates are approximate. Even with `0`, all apps share the platform’s Cloudflare account limit.

Existing plans gain these defaults on upgrade. If you copied a plan, review its new limits:

| Plan              | Browser time per account per month | Requests per app per 10 seconds |
| ----------------- | ---------------------------------- | ------------------------------- |
| `free`            | 3 hours                            | 1                               |
| `solo`            | 10 hours                           | 300                             |
| `pro`             | 20 hours                           | 300                             |
| `sponsored`       | Unlimited                          | 300                             |
| `custom`          | Unlimited                          | Unlimited                       |
| Other saved plans | 3 hours                            | 300                             |

On a platform with [Images](/guide/images#void-platform), each `output()` call counts as one transformation. Cloudflare bills a repeated transformation once a month, so the platform counts more than Cloudflare bills. Existing plans gain these defaults on upgrade: `free` 1,000, `solo` 10,000, `pro` 50,000, and `sponsored` and `custom` unlimited. Other saved plans get 1,000.

A plan keeps its limit while [Images is off](./features.md#turn-off). Until you turn Images on again, you can only set the limit back to its default. If the limit isn't the default, you can't roll the platform back to a version from before Images.

Every project's transformations run on the platform's Cloudflare account and share its Images allowance. Images Free includes 5,000 unique transformations a month across all projects, so a few `free` accounts at the default limit can use it up for everyone. New transformations then fail until the month ends. [Upgrade to Images Paid](https://developers.cloudflare.com/images/pricing/), or lower the limits, before turning Images on.

## AI Gateway Logging {#ai-gateway-logging}

Set a plan's AI logging default to control what AI Gateway records for its projects. In the dashboard, edit the plan's **AI Gateway logging default**. From the CLI, add `aiLogging` to a plan file:

```json
{
  "aiLogging": "metadata"
}
```

```sh
void platform config plans set team --file team-plan.json --plan
void platform config plans set team --file team-plan.json --yes
```

`metadata` keeps request details without prompts or responses. Use `off` for no log entries, `full` to include prompts and responses, or `inherit` to follow the gateway's own setting. A new installation's gateway logs prompts and responses. See [AI Gateway logging](../../../reference/cli/platform-users.md#ai-gateway-logging) for the full scope of these settings.

Leaving `aiLogging` out preserves the plan's current value. A project's [own logging setting](./projects.md#ai-logging) overrides its plan default. If an account's plan is missing from the catalog, it follows the signup default plan.

The preview shows the old and new defaults and how many projects are affected. After applying, the CLI publishes the change and reports when new requests are expected to use it:

```txt
AI logging published to 120 projects; expected by 14:03:20 UTC (normally within 2 minutes).
```

Projects keep their previous logging behavior until the new setting is published. Changes normally reach new requests within 2 minutes after publishing. Check a project with `void platform project show <project-id>`.

If publishing stops, run `void platform config plans sync --yes`, or choose **Continue AI logging publish** on the **Plans** page. The platform also resumes unfinished work every hour.

Moving an account to another plan, replacing a removed plan, or transferring a project applies the new owner's plan default. Changing the signup default also changes logging for accounts whose plan is missing from the catalog.

Inspect a plan's default with `void platform config plans show <plan-id>` or the dashboard's user detail page. If the CLI reports that your platform does not support plan defaults, run `void platform upgrade` first.

## Security Scan Cap {#security-scan-cap}

To give every project on the `team` plan a $200 monthly budget for [security scans](./security-audits.md), preview the change and then apply it. You can also edit **Security scan cap** on the plan’s dashboard page.

```sh
void platform config plans set team --security-cap 200 --plan
void platform config plans set team --security-cap 200 --yes
```

The amount is in USD per project per calendar month (UTC). Use `none` to lift the default project cap for this plan, or `inherit` to use that default again. Plan files accept the same values in `securityCap`. A plan amount applies even when default project caps are off. A project-specific limit takes precedence, and the overall platform budget still applies.

The next scan uses the new cap. If you lower it during a scan, the scan can stop at its next model call. Copying a plan copies its cap. Moving an account to another plan gives its projects the new plan’s cap. See [Spending caps](./security-audits.md#spending-caps).

## Archive or Remove a Plan

Archive a plan to stop assigning it to new accounts while preserving its current accounts:

```sh
void platform config plans archive team --yes
void platform config plans restore team --yes
```

Choose another default before archiving the current default. To remove a plan with accounts, choose a replacement and review the changes first:

```sh
void platform config plans remove team --replacement pro --plan
void platform config plans remove team --replacement pro --yes
```

Removing the default also requires a replacement. An unused plan that is not the default can be removed without one. Accounts keep their usage when moved to a replacement plan. Restore the original limits and build size of a built-in plan with `void platform config plans reset <plan-id>`, which also adds a built-in plan the catalog doesn't have. Custom plans have no built-in reset values.

The removal review shows the replacement plan and any changes to its limits, build size, and short-slug permission before you confirm.

## Complete Pending Updates

After applying a change, the CLI updates accounts and publishes AI logging defaults. If an update fails or stops making progress, your configuration stays saved and the command reports pending work with a nonzero exit status. Inspect the plans, then continue:

```sh
void platform config plans show
void platform config plans sync --yes
```

`sync` resumes the saved updates. Finish pending work before editing plans again. If a request loses its connection, inspect the plans and [operator events](/guide/platform/administration/operations) before retrying it.

All commands accept `--connection <registered-id-or-url>` and `--json`. Scripted changes require `--yes`; use `--plan` for a read-only preview.
