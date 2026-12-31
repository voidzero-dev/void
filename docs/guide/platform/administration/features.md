---
description: 'Turn parts of your Void platform on or off in the admin dashboard or with void platform feature, see which permission each one needs, and what happens to apps that already use it.'
outline: deep
---

# Features

A platform administrator can turn features such as AI Search, Images and custom domains on or off for the whole platform. The change reaches every location within about a minute. Nothing is deployed and traffic doesn't pause.

Suppose a team wants to use [Vectorize](/guide/vectorize#void-platform). First add **Account → Vectorize → Write** to the platform's runtime token in Cloudflare. The token's value stays the same, so you don't have to save it again. Then [sign in as an administrator](./access.md#signing-in), open **Platform → Features** in the admin dashboard and use the switch. In a terminal, run:

```sh
void platform feature vectorize on
```

Both check the permission, show what the change means, and ask before they apply it. If the permission is missing, they say which one to add and change nothing. The check can't tell Read from Write, so check in Cloudflare that Vectorize is **Write**. It also can't check Cloudchamber, which `sandbox` and `security-audits` need. The page and the command say so. Cloudflare also refuses the token for these two when the account has no Workers Paid plan.

A change does only what you saw. If another administrator changes the feature before you confirm, or another project starts to use a feature you're turning off, nothing changes and you're asked to check again.

The page also shows the projects that use a feature, and the last three changes. [`void platform status`](/reference/cli/platform#platform-features) lists every feature. The CLI, the API and your apps' logs use the same message when an app needs a feature that is off:

```txt
This app uses Vectorize, which is off on Example. A platform administrator can turn it on: https://api.example.com/admin/features
```

## Every feature {#list}

Cloudflare charges the platform's account for what projects use. Unless the table says otherwise, plans set no limit.

| Name               | Permission it needs                                                                            | What it gives projects                                                                                                                                                                                       |
| ------------------ | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ai`               | None                                                                                           | [Workers AI](/guide/ai) models. Plans set a limit. On after an installation.                                                                                                                                 |
| `web-search`       | None                                                                                           | [`websearch()`](/guide/ai#web-search) on the Workers AI binding. Needs `ai`. See [Web Search](#web-search).                                                                                                  |
| `ai-search`        | Account → AI Search → Write                                                                    | [AI Search](/guide/ai-search#void-platform). Read [Enable AI Search](../installation/credentials.md#enable-ai-search) first.                                                                                 |
| `vectorize`        | Account → Vectorize → Write                                                                    | [Vectorize](/guide/vectorize#void-platform) indexes.                                                                                                                                                         |
| `images`           | None                                                                                           | [Images](/guide/images#void-platform). Projects share the account's allowance: Images Free includes 5,000 unique transformations a month. Plans set a [limit](./plans.md).                                   |
| `media`            | None                                                                                           | [Media Transformations](/guide/video#void-platform). Free while in beta.                                                                                                                                     |
| `analytics-engine` | None                                                                                           | [Analytics Engine](/guide/analytics-engine#void-platform) datasets, to write to. Cloudflare [doesn't charge for it yet](https://developers.cloudflare.com/analytics/analytics-engine/pricing/).              |
| `pipelines`        | Account → Pipelines → Write                                                                    | [Basin Pipelines](/guide/pipelines#void-platform), for up to 20 projects. Read [Enable Pipelines](../installation/credentials.md#enable-pipelines) first.                                                    |
| `artifacts`        | Account → Artifacts → Write                                                                    | [Git repositories](/guide/artifacts#void-platform) that an app can create. Workers Free includes 1,000 operations a day, so use it with Workers Paid.                                                        |
| `sandbox`          | Account → Containers → Edit and Account → Cloudchamber → Edit                                  | [Sandboxes](/guide/sandboxes). Plans set limits. Needs Workers Paid. On after an installation.                                                                                                               |
| `dynamic-workers`  | None                                                                                           | [Dynamic Workers](/guide/dynamic-workers#void-platform). Needs Workers Paid, which includes 1,000 a month. The [outbound network policy](./operations.md#outbound-network-policy) checks their requests too. |
| `security-audits`  | Account → Containers → Edit and Account → Cloudchamber → Edit                                  | A review of each deploy. Needs Workers Paid. It scans nothing until you [choose a scan mode](./security-audits.md).                                                                                          |
| `custom-domains`   | Zone → SSL and Certificates → Edit and, without a dedicated zone, Zone → Workers Routes → Edit | [Domains of their own](../installation/domains.md#project-custom-domains). Needs [a few steps](#custom-domains) in Cloudflare first.                                                                         |

[Email](../installation/credentials.md#enable-email) needs a mail domain and a mail Worker, so an upgrade sets it up. It can't be turned off. Sign-in methods are part of the platform's [authentication configuration](/reference/cli/platform-config).

You can also turn features on with [`void platform install`](/reference/cli/platform-installation), which adds their permissions to the link for creating the runtime token.

### Web Search {#web-search}

Web Search needs AI Gateway credits or a search provider's key on the platform's gateway. The command can't check either. A thousand searches cost $0.25 to $7, depending on the provider the app picks.

Projects can't use another gateway or name a stored key. The gateway doesn't show which project made a search, and searches don't count toward a project's AI limit. Cloudflare always stores the text of a search in the gateway's log, so projects whose [AI logging](./projects.md#ai-logging) is `off` or `metadata` can't search.

### Custom domains {#custom-domains}

In the list, **Set up** opens a page with the four steps: the token's permissions, Cloudflare for SaaS, a DNS record, and the switch. Once a step is done, the button says **Continue**. The page checks the steps each time it opens. If Cloudflare doesn't respond, a step says **Couldn't check**. Select **Check again** after a minute. While custom domains are on, **Setup** beside the switch opens the same page.

Custom domains only work while Cloudflare uses the platform's hostname as the zone's [fallback origin](../installation/domains.md#fallback-origin). If they're on without it, the last step says why and how to fix it. `void platform feature custom-domains on` does the same: it shows that it would set the fallback origin, and asks first. If someone turned custom domains off in the meantime, both stop and leave them off. If custom domains are on and Cloudflare doesn't respond, the command fails, but still sends the saved setting to the platform's Workers.

[Project Custom Domains](../installation/domains.md#project-custom-domains) explains each step.

## Turn a feature off {#turn-off}

See which projects use a feature before you turn it off:

```sh
void platform feature images off --plan
```

It lists the projects whose live version uses the feature. For custom domains, it lists the projects that have one, including projects that were never deployed. For security audits, it lists the projects that the scan mode covers and those with a scan that hasn't finished. Void doesn't know which projects search the web.

In the admin dashboard, use the switch. For a feature that stops within about a minute, you type its name first when live projects use it. For Images, you also see how many images the platform made for each project this month. The number is missing in the first month that the platform counts them, because it would be too low.

Turning a feature off deletes nothing. When it applies depends on the feature:

| Applies                                     | Features                                                                                           |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Within about a minute                       | `ai`, `web-search`, `images`, `sandbox`, `security-audits`                                         |
| At the next deploy or rollback that uses it | `ai-search`, `vectorize`, `media`, `analytics-engine`, `pipelines`, `artifacts`, `dynamic-workers` |
| To new domains only                         | `custom-domains`                                                                                   |

With `ai` off, `web-search` doesn't work either. Its own setting stays saved, so turning `ai` on starts it again, and the page and the command say so before they apply it. To keep it off, turn `web-search` off first. You also can't deploy an app that uses AI, or roll back to a version that does. AI Search can still use a gateway.

With `sandbox` off, no new sandbox starts. Running sandboxes continue, and snapshots stay.

In the second group, live apps keep using the feature until they're deployed again. Cloudflare keeps billing the indexes, files and repositories they have. Keep the token's permission, because the platform needs it to delete them with their project.

With `custom-domains` off, existing domains keep working, and projects can still list and remove them.

`security-audits` can't be turned off while [a scan is required before a project goes public](./security-audits.md#scan-before-public). A scan that is running when you turn them off ends without a result. A queued scan is skipped when it has waited for 24 hours, and Void then deletes the code that `void project security check` uploaded for it. Void still deletes old scan output on schedule, and [uninstalling the platform](../installation/uninstall.md) removes the scanner. The scan mode stays saved. When you turn security audits on again, scans start with that mode, and the command says which one it is.

## Upgrades and rollbacks {#upgrades}

`void platform upgrade`, `repair` and `rollback` keep every feature as it is. While one of them runs, features can't change.

Features also can't change after a newer CLI saved settings that the platform's version doesn't know, such as after a rollback. The command then says to upgrade the platform.

- **Upgrade with a current CLI.** A CLI from before `void platform feature` turns Sandboxes on again when it upgrades a platform. With security audits off, uninstalling with CLI 1.22.0 or earlier leaves the scanner in the Cloudflare account. The current CLI removes it.
- **Roll back to a version that lacks a feature.** The rollback stops and says which feature to turn off first. `void platform rollback --plan` does too.
- **A rollback also stops while projects still have something of that feature, even if it's off.** This applies to Vectorize and AI Search indexes, Basin Pipelines, Artifacts repositories and feature flags, because the older version can't delete them. The error lists the projects. Delete each with `void project delete <name>`, wait a few minutes until the platform has deleted what they had, and roll back again. If you want to keep the projects, stay on a version that supports the feature.
- **Roll back with a current CLI.** CLI 1.22.0 and earlier only check which features are on. They roll back although projects still have indexes or pipelines, and the older version then can't delete them. They also don't check features that are off.
- **Don't roll platform Workers back in the Cloudflare dashboard.** A version from before this setting uses the features it was deployed with. Use `void platform rollback`.

### Roll back with a feature off {#rollback-off}

A version from before `void platform feature` only manages a feature while it's on. So a rollback to such a version stops if a feature is off and projects still have one of these:

| Feature                                                                                            | What blocks the rollback                                              | What to do if the feature should stay off                                                 |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `custom-domains`                                                                                   | Custom domains                                                        | Delete the domains.                                                                       |
| `security-audits`                                                                                  | Scans that haven't ended, and scans from the last 31 days             | Wait. The platform ends queued scans after 24 hours and deletes scan files after 30 days. |
| `sandbox`                                                                                          | Sandbox containers and snapshots                                      | Delete the projects.                                                                      |
| `ai-search`, `vectorize`, `media`, `analytics-engine`, `pipelines`, `artifacts`, `dynamic-workers` | A deployed version that uses the feature and can still be rolled back | Delete the projects.                                                                      |

The error lists the projects. You can also turn the feature on and roll back again. If you turn `security-audits` on for this, scans start with the saved mode. [Set the scan mode](./security-audits.md) to Off right after, because it can't be changed while audits are off.

If the platform is [disabled](../installation/uninstall.md), run `void platform enable` first. A disabled platform doesn't end or delete scans, and it rejects the commands that delete domains and projects or turn a feature on.

If a platform is too old for `void platform feature`, the command says how to upgrade it.

Every change is in `void platform system events`. A change that failed is there too, also when only its preview ran. A failed check of custom domains that are already on isn't there, because it changes nothing.
