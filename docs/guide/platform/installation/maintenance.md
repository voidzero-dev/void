---
description: 'Resume, repair, upgrade, or recover an installation, including when the keychain or API is unavailable.'
outline: deep
---

# Maintenance and Recovery

## Browser installations {#browser-installations}

If setup stopped, reopen the [Void browser installer](https://void.cloudflare.app/) with the same Cloudflare login. You can resume there or retrieve the recovery files before selecting **Finish**.

For CLI maintenance after a browser installation, use the environment file and recovery archive you downloaded together. Connecting with `void connect` is enough to deploy apps, but repairs and upgrades also need the installation records.

1. Open `VOID-DEPLOY-RECOVERY.txt` in the ZIP and install the Void CLI version it specifies.
2. Follow the file’s instructions to restore the installation in a new private directory. The matching `.env` file contains the key to decrypt it. Keep both files outside your app repository.
3. Provide your own [Cloudflare management token](./credentials.md#runtime-token-permissions) through `CLOUDFLARE_API_TOKEN`. The installer’s Cloudflare authorization stays out of the downloads.
4. Run the status and preview commands from the archive. Check the installation name, account, and proposed changes before applying them.

Keep the restored directory and updated recovery files for future maintenance. The original downloads reflect the platform at installation time.

## Resume, repair, recover, and upgrade

Run `void platform list` to find the installation slug beside its name. Lifecycle commands accept this slug, an installation ID, or a saved connection ID. You can omit the selector when only one installation is configured. With several installations, choose one interactively or pass its slug or ID in CI.

### Resume an installation

If a CLI installation stops or fails, continue from the saved progress:

```sh
void platform install --resume --name <id>
```

You can correct the database URL if the initial connection failed. Once Void has claimed the database or provisioned Hyperdrive, that database is fixed for the installation. A later command with a different URL stops before making changes.

### Cloudflare Access blocks the health check {#cloudflare-access}

If you see “Waiting for Cloudflare Access rules to propagate…”, leave the
installer running. When Access returns **Default-Deny (error 1050)**, Void
retries every two seconds, up to 30 times for authentication setup, app access
setup, and each health check separately.

If the error persists, check that the Access application covers the blocked
hostname, then [resume the installation](#resume-an-installation).

Once the platform accepts the app access configuration, Void checks readiness
up to ten times, one second apart. These checks don't reset the Access retry limit.

Keep the company protection in place. Automatic Access setup saves its scoped
service credentials with the installation's encrypted recovery material. For an
existing gate, verify that its service policy admits the installation token and
that the application covers the printed API and proxy origins. A Cloudflare
management API token does not authenticate an Access-protected HTTP request.

For automatic setup, resuming also creates or verifies an Access exception
limited to `/health` and the paths under it on the reserved dispatch health
hostname. Void still requires its private probe token on that endpoint; requests
without it cannot reach an application. This lets installation check routing while employee protection and
account-wide Default-Deny remain enabled. It does not bypass Access for an entire
Worker or for deployed apps. When the installer also sets up app access,
[project Zero Trust](../administration/zero-trust.md#access-applications-void-creates)
usually opens `/health` on its shared application. When account Default-Deny
covers dispatch, the installer puts that exact public path override on a
dedicated application instead. It stays in place when project Zero Trust is disabled.

For externally supplied credentials, set `VOID_ACCESS_CREDENTIALS` from your
secret manager to an object keyed by each exact API/proxy origin, with
`CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` in each entry. Then rerun
`void platform install --resume --name <id>`. Void retains the saved resources
and stops if the gate still rejects its checks. Account-wide Default-Deny and
deployed-application policies remain your responsibility.

### Sign in to your company's Access application {#company-access}

If your company put its own Access application in front of the platform,
`void platform upgrade`, `repair`, `rollback`, and `enable` sign in to it before
they change anything. They check each address that the health check requests after
the deployment, and sign in if Access protects it:

- the API and the proxy
- `https://void-platform-health.<application-domain>`, or the `workers.dev` URL of the
  dispatch Worker if the platform has no application domain
- the email gateway, if platform email is on

For each address, the commands use the first of these that they find:

1. The entry for the address in `VOID_ACCESS_CREDENTIALS`.
2. The service token that Void saved with the installation. Void saves one for the API and
   the proxy when it sets up Access protection, and keeps it when you turn the protection off.
3. The sign-in that Void saved on this machine.
4. The sign-in in the cache of `cloudflared`.
5. A new sign-in in the browser. This needs a terminal.

While Access protection that Void set up is on, Void uses the saved service token for
the API and proxy and skips the sign-in check before maintenance. If your company
separately protects the email gateway or dispatch Worker, set `VOID_ACCESS_CREDENTIALS`
for that address before running the command.

If a saved sign-in is expired or Access rejects it, the commands use the next one. If Access
rejects a service token, they stop. If that was the saved one, set `VOID_ACCESS_CREDENTIALS` with
an entry for the address.

Without a terminal, set `VOID_ACCESS_CREDENTIALS` with an entry for each protected address, and
add a **Service Auth** policy for the service token to the Access application:

```json
{
  "https://void-team-api.example.workers.dev": {
    "CF_ACCESS_CLIENT_ID": "<service-token client ID>",
    "CF_ACCESS_CLIENT_SECRET": "<service-token client secret>"
  }
}
```

If the sign-in fails, the command stops and changes nothing. A sign-in needs HTTPS. If Access
protects an `http://` address, use its `https://` address.

`void platform domain set` and `void platform install --resume` don't sign in,
and neither do `repair` and `upgrade` if the installation's Workers were never deployed. Set
`VOID_ACCESS_CREDENTIALS` for these commands, also in a terminal.

### Accounts with Default-Deny {#default-deny}

When the account's Zero Trust organization uses Default-Deny, Cloudflare blocks
every hostname that has no Access application with error 1050, including
`workers.dev` hostnames. Hostnames in zones exempted from Default-Deny are not
affected.

For a platform without Cloudflare Access protection, `void platform install`
creates one public Access application for each blocked platform hostname: the
API, the proxy, and the email gateway when email is enabled. Each application
covers only that hostname and has a single Bypass policy for Everyone. Void's own
sign-in and tokens still protect these hostnames. Void skips a hostname that
already has an Access application on it (a bookmark or SaaS app doesn't count), and
`void platform uninstall` removes the applications it created.

Void creates these applications with the app-access token. The token needs
**Access: Apps and Policies Edit** and **Access: Organizations, Identity
Providers, and Groups Read** in the hosting account. The installer asks for it
interactively. In scripts, set `VOID_PLATFORM_APP_ACCESS_TOKEN`; without it,
installation stops before it provisions resources and names the blocked
hostnames.

An upgrade that adds a platform hostname, such as moving the API to a domain,
stops before making changes when Default-Deny would block that hostname. Set
`VOID_PLATFORM_APP_ACCESS_TOKEN` and rerun the upgrade so Void creates the
application. Or create a self-hosted Access application for the hostname with an
**Action → Bypass**, **Include → Everyone** policy, then rerun.

The upgrade that moves a platform hostname keeps the old hostname's public
application, because clients use the old hostname until the switch. The next
upgrade removes it, after checking that it still covers only that hostname with its
single Bypass policy. Removing it needs `VOID_PLATFORM_APP_ACCESS_TOKEN` or the
app-access management token Void stores. Without either, the upgrade continues
and names the applications to remove; set the variable and rerun the upgrade to
remove them. If someone changed the application, every upgrade that can remove
it stops until you delete it or restore it.

Platforms with Access protection use the company Access application instead, so
Void adds no Bypass applications for them. Cloudflare allows one Access
application per hostname, so when `void platform config auth protection enable`
creates the protection application, it first removes the Bypass applications
Void created for the API and proxy. If Cloudflare rejects the new application,
Void restores the public applications for hostnames that are still uncovered.
Enabling protection with an existing application stops while those Bypass
applications remain.

#### Resume interrupted protection setup

If Cloudflare rejected the create request and Void restored the public applications,
correct the reported error and rerun the original enable command.

If the create request was interrupted and its outcome is uncertain, check Cloudflare
Zero Trust for the protection application. When exactly one application has the
recorded name, verify its destinations and policies, then rerun the original enable
command. Void resumes using that application. If no application matches, finish
with a company-managed application as described below.

The command's `replacedPublicAccessHostnames` output lists the hostnames it
replaced during that run. An empty list on a retry can mean an earlier attempt
already replaced the public applications.

Before running Void against a protected API, sign in through company Access on
the installing workstation. Set `VOID_ACCESS_ORIGIN` to the API origin and
`CF_ACCESS_TOKEN` to the human JWT from `cloudflared access token --app=<api-origin>`.
The protection change also requires your Void operator session.

To restore service temporarily, create a self-hosted Bypass application for
each previously public hostname that is now uncovered. These manual replacements
have new IDs. Void leaves them in place on a create-mode retry.

To finish with a company-managed application:

1. In Cloudflare, configure one self-hosted application for all the origins from
   the protection plan, including the API, proxy, and any configured dashboard.
   Release each hostname from its temporary Bypass application immediately
   before assigning it to the company application. Plan for a brief interruption
   while the hostname is unassigned.
2. Select the company identity providers and policies. Add a **Service Auth**
   policy that admits the specific service token for Void's checks. Supply its
   client ID and secret in the separate environment variables named below.
3. Save the following as `access-existing.json`, replace the example IDs, and run
   `void platform config auth protection enable --installation <id> --file access-existing.json`.
   The file selects the existing application even when a previous create is pending.

```json
{
  "mode": "existing",
  "identityProviderIds": ["your-company-identity-provider-id"],
  "policyIds": ["your-company-allow-policy-id"],
  "protectionApplicationId": "your-protection-application-id",
  "serviceToken": {
    "id": "your-service-token-id",
    "clientIdEnv": "VOID_PROBE_CLIENT_ID",
    "clientSecretEnv": "VOID_PROBE_CLIENT_SECRET"
  }
}
```

### Expired administrator setup code

Resume an unfinished installation with `void platform install --resume --name <id>`.
For completed provisioning whose administrator setup is still pending, run
`void platform repair <id>`. Void prints a fresh setup code if the earlier code
expired. Enter it at `/setup`, sign in, and confirm the displayed identity.
An installation that already has an administrator does not reopen setup.

### First administrator sign-in fails

If sign-in fails after you enter the setup code, the page shows the reason and an
error code. When a provider setting may be the cause, it also shows the callback
URL the provider must have.

| Error code                                                                  | What to check                                                               |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `github_incorrect_client_credentials`, `github_failed`, `oidc_token_failed` | The client ID and client secret, and that the provider has the callback URL |
| `github_redirect_uri_mismatch`                                              | The callback URL registered in the GitHub OAuth app                         |
| `oidc_discovery_failed`                                                     | The issuer URL, exactly, including any trailing slash                       |
| `github_unverified_user_email`                                              | Verify the primary email of the GitHub account                              |
| `google_domain_not_allowed`, `oidc_group_not_allowed`                       | Sign in with an allowed account, or change the allowed domains or groups    |
| `login_denied`, `github_bad_verification_code`                              | Start a new sign-in                                                         |

If the provider shows its own error page instead, register exactly the callback
URL printed with your setup code.

To change the login settings, run repair on the computer that installed the
platform:

```sh
void platform repair <id>
void platform repair <id> --auth-config <path>
```

Interactive repair asks whether to change the login settings, with the saved
values filled in; leave the client secret blank to keep it. `--auth-config`
takes a file in the [install format](/guide/platform/installation/cli#finish-login-configuration)
and is the way to change OIDC allowed groups. Login methods and Access protection
stay as installed. Repair prints a new setup code and the callback URL.

A GitHub-only installation signs in with the GitHub OAuth App from its
installation settings. To replace its client ID and secret, set
`VOID_PLATFORM_GITHUB_CLIENT_ID` and `VOID_PLATFORM_GITHUB_CLIENT_SECRET` when
you run `void platform repair <id>`.

### Repair missing resources

Preview what needs repair, then apply it:

```sh
void platform repair [id] --plan
void platform repair [id]
```

Repair recreates missing infrastructure that the installer owns. It does not restore PostgreSQL rows or data stored in provider resources. If an adopted or external resource is missing, restore it yourself before continuing. A disabled platform stays disabled through repair and upgrade.

### See when a new version is out {#new-version}

Once a day, your platform asks npm if a newer version of Void is out. When there is one, administrators see a notice on the dashboard and an arrow beside **Platform status**. Nobody else sees it.

Select **See what changes** to open the version's page. It lists what changes for your platform and what to do after the upgrade, and it has the command to run:

```sh
npx void@1.22.0 platform upgrade <installation-id>
```

Run the command on the computer that has the platform's installation records. It needs a [management token](./credentials.md#runtime-token-permissions). On a computer without the records, run [`void platform discover`](#manage-an-installation-from-another-machine) first. [Upgrade the platform](#upgrade-the-platform) describes what it does and how to preview it.

- **The page offers a version that you can install now.** That's the newest stable version that your platform can upgrade to directly and whose `void` CLI is on npm too. If a later version needs a step in between, the page names both.
- **The list covers every version in between.** It leaves out changes to features that your platform has turned off.
- **A platform installed with `--runtime` gets two commands.** Both a rollback and your own build use `--runtime`, and the page can't tell which one yours is. After a rollback to a published version, run the plain command. A published version would replace your own build, so build the new version with your changes instead. Then run the new version's CLI with your build: `npx void@<version> platform upgrade <id> --runtime packages/platform/dist/runtime`, in the checkout where you built it. An older CLI may not know everything that the new runtime needs.
- **Your own build may need a step first.** If the new version can't upgrade your platform's database directly, the page has no command. It says how to [make your build upgrade it](https://github.com/voidzero-dev/void/blob/main/platform/meta/development/runtime.md#upgrading-the-database).
- **Your own build needs a version number.** Void can't compare a version such as `acme-main` with the releases on npm. The platform then sends no requests to npm, and **Platform status** says that it can't tell if a newer version is out.

To check without waiting for the next day, open **Platform status** and select **Check now**. The page also shows when npm last answered. If npm doesn't answer, the platform keeps its last answer and asks again the next day.

#### What the platform sends to npm {#version-check-request}

The platform sends two `GET` requests a day, to `https://registry.npmjs.org/@void/platform` and `https://registry.npmjs.org/void`. It sends both again each time an administrator selects **Check now**. Void adds nothing about your platform: no version, installation ID, name or account.

Cloudflare adds a [`CF-Worker` header](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-worker) to every request that a Worker sends. It has the name of the zone that owns the Worker, so npm can see that domain. A Worker can't remove the header.

To stop the daily requests, open **Platform status** and turn off **Look for new versions every day**. The platform then asks npm only when an administrator selects **Check now**. `void platform system events` shows who changed the setting.

### Upgrade the platform

Upgrade the platform before your team updates its CLI. Install the new CLI on the administrator's machine, run the upgrade below, then have the team update.

For apps using `void/sandbox`, add **Account → Containers → Edit** and **Account → Cloudchamber → Edit** to the runtime token. Edit its permissions in Cloudflare, or supply a replacement with `VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN`. See [Cloudflare API Tokens](/guide/platform/installation/credentials#runtime-token-permissions).

Use the installed CLI's packaged runtime to upgrade:

```sh
void platform upgrade [id] --plan
void platform upgrade [id]
```

An upgrade validates the runtime, applies supported pending migrations, deploys the Workers, and checks their health. Existing Worker secrets are preserved.

`upgrade`, `repair`, `enable` and `install --resume` install the version of Void that your CLI ships with. If the platform already runs a newer version, they fail before they change the platform, also with `--plan`:

```text
platform: This platform runs Void 1.22.0, but this CLI is 1.21.1. Run `npx void@1.22.0 platform repair example-a1b2c3d4`.
```

An unfinished install needs the version of Void that last ran it, or a newer version. With an older CLI, `install --resume` fails with a similar error. If the earlier run only saved credentials, any version can continue.

Run the printed command, or update the CLI. The command repeats the options that you passed. After a rollback, or when the platform was installed with `--runtime`, the error has no command, because npm may not have that version. The same applies to an unfinished install that Void 1.21 or older ran last. Run the command again with `--runtime` and the path to that version's runtime, or use a newer CLI.

To go back to an older version, use `void platform rollback`. The check doesn't apply when you pass `--runtime`.

With `--plan`, `upgrade`, `repair`, `enable`, `disable`, `rollback` and `uninstall` read the installed version and the features that are on from the platform's database. If they can't reach the database within 10 seconds, they show a warning and use the installation record on your computer, which can be out of date.

CLI versions up to 1.21.1 don't have this check, and install their own version without a warning. Update the CLI on every computer and CI job that manages the platform.

After an upgrade from a release before 1.21, Sandbox calls reject with `SandboxUnavailableError` until each app that uses Sandboxes is deployed again.

If the API or email gateway still reports the previous version during rollout, Void retries that check every two seconds for up to a minute. Leave the command running while Cloudflare rolls out the new version.

Install, upgrade, and repair also publish saved [AI Gateway logging](/reference/cli/platform-users#ai-gateway-logging) settings. Affected projects may show `pending` for about 2 minutes afterward, including projects returning to `inherit`. Check progress with `void platform project show <project-id>`.

Queue consumers run under the plan's CPU and subrequest limits. After upgrading from a release that did not apply them, run `void platform system backfill-queue-tokens --plan`, then without `--plan`, repeating with `--cursor` until the result is `complete`. Until then, each existing queue gets its limits at its project's next deploy or plan change.

If the upgrade reports a permission error, look for the credential name. Void checks access to the Cloudflare account, Workers, and existing R2 buckets before it starts, and lists the missing permissions together.

- **Management token.** Set `CLOUDFLARE_API_TOKEN` to a valid management token scoped to the installation’s account, then retry. It overrides the saved token.
- **Runtime token.** With browser login, Void uses the runtime token for AI Gateway. Set `VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN` to replace the token saved on this machine. You can also use a management token with **Account → AI Gateway → Edit** in `CLOUDFLARE_API_TOKEN` to switch from browser login.

Some upgrades pause application traffic until the new version passes health checks. If a command fails while traffic is paused:

1. Run `void platform status <id>` to see the saved progress.
2. Fix the reported problem.
3. Run the printed resume command with the same runtime. Traffic resumes when it succeeds.

An upgrade that first installs the security scan scheduler pauses traffic while Cloudflare creates its Durable Object class. If the upgrade stops after that point, resume with the same runtime. Cloudflare can no longer activate an older API Worker that lacks the class.

#### Upgrading to opaque tokens {#opaque-tokens}

The first release with [random platform tokens](../administration/access.md#token-format) changes how people and CI sign in:

- **Everyone signs in again once.** Logins from before [sign-in sessions](../administration/access.md#session-length) stop working. Logins from the previous release keep working until they expire, which can take up to 30 days.
- **CI keeps deploying.** Existing project tokens keep working until they expire, within 90 days. Replace each with `void project token renew <id>` before then. The new token lasts 30 days unless you pass `--expires-in`.
- **The CLI must be 0.7.10 or later.** The platform refuses older versions.
- **The upgrade needs the JWT signing key.** The proxy Worker no longer receives it; the upgrade derives the proxy's keys from it instead. On the machine that installed the platform, Void reads the key from its recovery data. Elsewhere, set `VOID_PLATFORM_JWT_SECRET`.
- **Sign-in cookies move to the `__Host-` prefix.** People sign in to the user dashboard again, and someone partway through connecting an app signs in again. Administrator dashboard sessions from the previous release carry over. Apps can't set the prefixed cookies, so an app sharing the platform's parent domain can't sign visitors in to another account. [Sharing a domain](/guide/platform/installation/domains#adding-a-domain)
- **Rollback stops at this release.** `void platform rollback` refuses a runtime from before it, which can't read the tokens issued since the upgrade.
- **Upgrade the platform before recovery or protection changes.** This CLI signs `void platform recover` and Access protection changes with keys that earlier runtimes don't accept. Earlier CLIs keep working against this release.
- **GitHub username grants become account grants.** The upgrade replaces each signup allowlist entry that names a GitHub username with an [identity entry](../administration/access.md#removing-someone-s-access) for the account that holds the username. A username GitHub can't resolve, for example after a rename or when its rate limit runs out, keeps its grant, and the next upgrade tries again. `void platform status --check` lists any that remain.

#### Platforms with custom domains {#custom-domains}

This section applies to platforms installed without `--dedicated-zone` that have [custom domains](./domains.md#project-custom-domains) turned on.

**Update the CLI first.** Everyone who manages the platform has to update the CLI, and so does every CI job. In a CLI from before this feature, `void platform upgrade`, `repair`, `enable` and `rollback` fail with `Custom domains need a dedicated application zone`. They change nothing.

**You can roll back** to a release that doesn't create Workers routes for custom domains:

- Active domains keep working.
- A domain that is added after the rollback works only with a proxied DNS record.
- A domain that is deleted after the rollback leaves its route in the zone. Delete the route `<domain>/*` in Cloudflare. If someone adds the domain again later, Void uses the route.
- A domain that was deleted shortly before the rollback can leave its route too. The rollback and its `--plan` show a warning when that is possible. Void deletes the route after the next upgrade.

[`void platform uninstall --purge-resources`](./uninstall.md#remove-everything-void-created) deletes all these routes.

After the rollback, `void platform repair` and `enable` can't use the older runtime. With `--runtime <older>`, they fail with `this runtime does not create Workers routes`. Without `--runtime`, they install the runtime of your CLI, which ends the rollback, as `void platform upgrade` does.

Once a runtime that creates these routes is installed again, Void creates the missing ones. It [looks for them every hour](./domains.md#custom-domain-routes).

#### Rolling back a platform with Sandboxes {#sandboxes}

This section applies to a rollback from the release that adds [several Sandbox images](../../sandboxes.md#images) to 1.21. If you roll back further, to a release before 1.21, the Sandbox calls of all apps reject with `SandboxUnavailableError` until each app is deployed again.

**Before the rollback**, ask the owners of the apps whether they list `sandbox.images` in `void.config.ts`. The platform doesn't show this. They have to save the files of their running Sandboxes: after the rollback, these are stopped within about 30 seconds, without a snapshot. Files are saved when a Sandbox with `snapshotOnIdle` stops for inactivity, or when the app calls `snapshot()`.

**On 1.21:**

- **Apps with one image:** starting a Sandbox from saved files or a `snapshot` rejects with `SandboxUnavailableError` until the app is deployed again. The files are kept.
- **Apps with several images:** starting a Sandbox rejects with `SandboxUnavailableError`. Rolling back the platform leaves the app's newer controller in place, so **`destroy()` still deletes saved files**, including those from named images. Deploying or rolling back to an app with several images also fails. The rollback error says that the deployment predates managed Sandbox controllers.

To use Sandboxes in an app with several images on 1.21, deploy it with one image: remove `sandbox.images` from the config and the `image` option from the `getSandbox()` calls that use one of those images.

::: warning Deploying on 1.21 can delete saved files
1.21 restores files saved with `snapshotOnIdle` only if the default image is still the one they were saved with. If the default image changed, a Sandbox starts empty after the app is deployed on 1.21, and its next idle stop deletes the saved files. Before you deploy such an app, set `sandbox.platformImage` to the previous image, or upgrade the platform again.
:::

**After upgrading again**, check [which saved files the app can restore](../../sandboxes.md#downgrading-to-1-21). Redeploy an app with several images if its project was transferred to another owner on 1.21, or if a deploy or rollback of the app failed there. Until then, `getSandbox()` can reject the named images.

::: details Migration safety, credential rotation, and rollback

To update the runtime Cloudflare token, GitHub OAuth credentials when GitHub login is enabled, or R2 credentials,
provide their `VOID_PLATFORM_*` environment variables when running `upgrade` or `repair`.
Only the supplied values replace live credentials. Recovery data from an older
workstation does not overwrite them, and upgrades preserve the live signing keys
and complete project-encryption keyring. Keep current credentials in your secret
manager so they can also restore a missing Worker during repair.

Set `VOID_PLATFORM_R2_ACCESS_KEY_ID` and `VOID_PLATFORM_R2_SECRET_ACCESS_KEY` together, even if
only the secret changed. Void checks the R2 pair against the assets bucket before it changes the
platform.

Database migrations only move forward. Void checks compatibility before upgrading and tells you if an intermediate release is needed. If deployment fails, it attempts to restore the previous Workers against the compatible database schema. Retrying does not repeat completed migrations.

After a successful upgrade, you can restore a declared-compatible earlier runtime without reversing migrations. If apps on the platform use Sandboxes, see [Rolling back a platform with Sandboxes](#sandboxes) first.

```sh
void platform rollback [id] --runtime /path/to/earlier/runtime --plan
void platform rollback [id] --runtime /path/to/earlier/runtime
```

**The rollback first checks for things that the older version can't handle**, and so does `--plan`:

- **Features:** a [feature that the older version lacks](../administration/features.md#upgrades) is on, or projects still have something of it, such as a Vectorize index.
- **Features that are off:** projects still have something of a feature, such as custom domains, that [the older version only manages while the feature is on](../administration/features.md#rollback-off).
- **Workflows and plans:** the platform has Workflows, or a plan has a limit that the older version doesn't know. See below.

The rollback then fails before it changes anything, and the error says what to do or how long to wait. If `--plan` can't reach the database, it says that it didn't check what projects and plans have.

**A rollback to a version from before `void platform feature` waits for deployments.** They can create something that the older version can't handle, so the rollback does these checks again when they have ended. New deployments fail in the meantime.

- A running deployment ends within 18 minutes.
- A queued deployment normally starts within 5 minutes. If none has been running for that long, the rollback continues without it, and the older version starts it.
- The rollback doesn't wait for a deployment whose Worker stopped. The older version cleans up after it.

If deployments are still running after 25 minutes, the rollback fails and lists their projects. Nothing has changed, and you can try again when they have ended. Versions before 0.23.0 can't end a deployment that another version started. A rollback to one waits for every deployment. If that never ends, run `void platform repair` so that the installed version can end them, or choose a later version.

If a check fails after the wait, nothing changes and apps can be deployed again. Ctrl+C, a closed terminal or a cancelled CI job also stops the rollback and opens deployments again. New credentials that you gave the command aren't saved either. If the command is killed, new deployments keep failing until you run `void platform repair` on any computer that has the installation. The errors of those deployments and **Platform status** in the dashboard say so.

Use Void CLI 1.13 or later to manage an installation running a runtime with managed Workflows. Once an installation has Workflow resources or saves Workflow limits in its plan catalog, choose a rollback runtime that supports managed Workflows.

Likewise, once a plan sets a [project](../administration/plans.md#project-limit) or [resource limit](../administration/plans.md#resource-limit) other than its default, such as on a copy of `standard`, Void refuses a rollback runtime from before these limits, which cannot read the plan catalog. The refusal lists each such limit with its plan's default: 20 on the built-in `standard` plan and 0 on other plans, including copies of `standard`. Choose a later runtime, or first set each limit back to its default with `void platform config plans set <plan-id> --file <file>`, or reset a built-in plan with `void platform config plans reset <plan-id>`.

Releases from before per-project Sandbox controllers authorize a Sandbox controller only while the deployment that created it is live. After rolling back to one, an app whose recent deployments share their project's controller gets `SandboxUnavailableError` until it is deployed again. Its hourly cleanup also deletes that shared controller, which stops the project's running Sandboxes and forgets which snapshot each `snapshotOnIdle` Sandbox resumes from. Those snapshots still count toward the project's snapshot limits until they expire, 30 days later, or are deleted. After you upgrade again, the next deploy of each such app creates its controller again.

Earlier releases also start [WebSocket rooms](/guide/websockets#room-storage) empty on every deploy. After rolling back to one, an app keeps its rooms' data until it is deployed again. That deploy starts the rooms empty and leaves the data aside. After you upgrade again, the next deploy returns to it.

Keep the earlier runtime files if you need rollback. If the installed version is a custom build, also pass its files with `--from-runtime /path/to/current/runtime`. Void checks that the earlier version can run against your current database and refuses incompatible rollbacks. A later `upgrade` can move forward again. See [Platform Development](https://github.com/voidzero-dev/void/blob/main/platform/meta/development/runtime.md#deploying-your-runtime) for working with custom builds.

Once an installation runs a release whose dispatch deletes every forged `Void-` header, Void refuses a rollback or `upgrade --runtime` to a runtime from before it. Projects deployed since then rely on dispatch to delete those headers, so an older dispatch would let forged ones reach them. See [HTTP Headers](../../../reference/headers.md#trust-levels). Roll forward with `void platform upgrade` instead.

This restriction holds only while everyone managing the installation uses a Void CLI that knows about it. Before you upgrade to that release, update the CLI on every machine and CI job that manages the installation. An older CLI allows these rollbacks, and when it saves the installation's state it drops the record of the release. A current CLI still refuses a rollback afterwards, because it also checks the installed runtime, but it no longer refuses `upgrade --runtime` to an earlier runtime.

Do not roll back to 0.26.0 or earlier after upgrading to a later release. Void does not refuse this rollback, but those releases reject the credentials that later releases give your apps. Every project deployed or rotated since the upgrade loses AI, email, ISR revalidation, remote D1, KV, and R2, and prerendering until you upgrade again. If you have rolled back that far, upgrade again, then run `void platform system rotate-proxy-tokens --all --yes` and check with `--plan` until nothing is pending or failed.

Rolling back can restore prompt and response logging:

- **1.8.0** applies project AI logging settings but ignores [plan defaults](/guide/platform/administration/plans#ai-gateway-logging). Projects without an override use the gateway's setting, which enables logging on a new installation. Plan defaults stay saved and are published again on upgrade.
- **Before 1.8.0**, no project or plan AI logging settings apply.

Let running rotations finish before you roll back. If an older proxy runs next to a newer API, prerendering and remote D1, KV, and R2 fail until both run the same release. After a rollback to the release just before credential rotation, projects deployed since the upgrade lose prerendering and remote D1, KV, and R2 until they are deployed again or you upgrade again. A rotated project deployed during any rollback stays broken after you upgrade again, and 0.26.0 and earlier also drop rotations that have not finished. After upgrading again from any rollback, run the same `rotate-proxy-tokens` commands.

:::

### Change runtime logs {#runtime-logs}

Switch an installed platform between [full and minimal runtime logs](/guide/platform/installation/cli#runtime-logs) with an upgrade:

```sh
void platform upgrade [id] --runtime-logs minimal
void platform upgrade [id] --runtime-logs full
```

The setting also applies to existing project deployments, and later upgrades keep it. Previously stored logs remain until Cloudflare's retention period ends.

If updating project logs fails, the platform upgrade still completes and prints a recovery command. Run `void platform repair [id]` after switching to minimal, or repeat the upgrade after switching to full.

While runtime logs are minimal, `void platform rollback` refuses a runtime that does not support the setting. Run `void platform upgrade [id] --runtime-logs full` first.

### Platform Workers changed outside Void {#workers-changed-outside-void}

Use Void commands to manage the platform's Workers. If their configuration was changed in Cloudflare, or Void cannot identify the active version, maintenance asks you to approve replacing it. Preview the affected Workers with `--plan`.

Run the printed command in a terminal and review **Replace the configuration of these Workers?** The default is No. Accepting restores Void's configuration, including removing manually added variables. You may see another confirmation with the configuration differences before deployment. Declining that later prompt leaves any resource and database preparation in place.

CI and `--yes` runs stop when this approval is needed. Complete the interactive command once, then resume automation. If a Worker uses a gradual deployment, first select one version for 100% of traffic in Cloudflare.

If traffic was already paused by an earlier failed run, follow [Upgrade the platform](#upgrade-the-platform) to resume it.

### Follow upgrade and rollback progress

Watching progress is optional: a running upgrade or rollback proceeds through
the CLI without action on the status page. During maintenance, navigating the
admin UI automatically redirects to `/admin/status`. You can also open it
directly on your platform API origin and sign in as an administrator.

The page shows the operation, source and target versions, and current traffic state. It refreshes every five seconds. If updates fail, it keeps the last confirmed snapshot
and marks it as out of date. Normal administrator changes remain paused.

Sign-in and status remain available while the API and authentication database
are reachable. A disabled installation keeps traffic
paused after an upgrade or rollback.

If an operation fails or waits for DNS or Sandbox drain work, the CLI prints
the recovery instructions and command needed to resume. Resolve the reported
problem, then resume with the same runtime files. For a custom rollback, retain
the source runtime files too. `void platform status <id>` also prints locally saved progress
before checking the live API; this local checkpoint can be out of date if another
administrator changed the installation.

When application traffic is paused, visitors receive a temporary-unavailability
page with a **Try again** link. API requests and form submissions still receive
HTTP 503 responses. Void does not automatically replay requests; visitors who
submitted a form should check its result before submitting it again.

### Manage an installation from another machine

Use `discover` to restore the administrator's local installation records:

```sh
void platform discover --account <account-id> --installation <id-or-name>
```

Discovery restores local installation records after verifying the resources belong to your platform. It also works for interrupted or disabled installations. If infrastructure is missing, run `void platform repair [id]` after discovery. If ownership cannot be verified, the command stops without changing resources.

If Cloudflare Access protects the API, `discover` [signs in](#company-access) in the same way. Without a terminal, set `VOID_ACCESS_CREDENTIALS` with an entry for the API URL.

After discovery, set `VOID_PLATFORM_DATABASE_URL` for migrations and administrator commands. An upgrade that preserves all deployed Workers can use their existing secrets. If you need to recreate a missing Worker, restore its original credentials from your secret manager:

| Missing Worker | Credentials to restore                                                                                                                                                                          |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API            | Runtime token (`VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN`), R2 credentials, JWT signing key and project-encryption keys. For GitHub-only installations, include the GitHub OAuth credentials. |
| Proxy          | Runtime token and JWT signing key.                                                                                                                                                              |
| Email gateway  | Email signing key (`VOID_PLATFORM_EMAIL_SIGNING_SECRET`).                                                                                                                                       |

For an email-enabled installation without the encrypted recovery file, also supply the email signing key when recreating the API or proxy. Cloudflare cannot recover these secrets for you.

If you have not rotated the project-encryption key, restore it with `VOID_PLATFORM_PROJECT_SECRET_KEY`. After rotation, supply `VOID_PLATFORM_PROJECT_SECRET_KEYS_JSON` with all retained keys and `VOID_PLATFORM_PROJECT_SECRET_ACTIVE_KEY_VERSION` with the active key's name. Keep older keys needed to decrypt existing project secrets. These values are used to recreate a missing API Worker; they do not replace the live keys during an ordinary upgrade. Supply them from your secret manager.

### Prepare for disaster recovery

`discover` reconstructs verified installation metadata on another machine. It does not download credentials, key material, or backed-up data. `repair` can then recreate missing installer-owned infrastructure, but it does not recover the data that infrastructure previously held.

Keep a coordinated recovery set for each installation:

- a PostgreSQL backup;
- the installation identity—the JWT signing secret, the email signing secret when email is enabled, and the complete project-encryption keyring—in a secret manager;
- provider-supported backups or exports for every data-bearing provider resource;
- the immutable runtime artifacts and manifest for the installed version or custom source revision.

Capture and label these items as one recovery point so PostgreSQL, provider data, identity, and encryption keys match. Backup and retention capabilities vary by provider and resource; choose and test the supported recovery process for each resource you use.

During a restore, keep platform and application traffic disabled before changing resources. Restore the matching PostgreSQL and provider data with their supported recovery tools, supply the original identity and keyring, and use the preserved runtime artifact. Then run `discover`, preview `repair` with `--plan`, and review every ownership decision and proposed resource change before applying it. Enable traffic only after the restored data and platform health have been verified.

### Where local state lives

By default, the CLI stores installation records in `~/.void/platforms/`. For a [restored browser installation](#browser-installations), use the directory specified by `VOID_PLATFORM_REGISTRY_DIR`.

Interactive CLI installations store credentials in encrypted recovery files, with the encryption key in your operating system's keychain. Keep your original secrets in a password manager for recovery on another machine. Signing and encryption keys that the CLI generated exist only in these files. To keep your own copy, [supply them when installing](/guide/platform/installation/credentials#signing-and-encryption-keys).

If the keychain isn't available, Void stops before writing secrets. Headless environments can supply `VOID_PLATFORM_RECOVERY_KEY`: a canonical base64-encoded 32-byte key from a secret manager. A temporary CI runner can use a new recovery-encryption key for each run only when every original credential remains available in protected CI secrets, including `VOID_PLATFORM_JWT_SECRET`, `VOID_PLATFORM_EMAIL_SIGNING_SECRET` for an email-enabled installation, and either the original `VOID_PLATFORM_PROJECT_SECRET_KEY` or the complete rotated keyring and active-version pair.

::: details Ownership and interrupted maintenance

Void checks resource ownership and the configured database before making changes. Concurrent maintenance commands are coordinated so one administrator cannot overwrite another's work.

If maintenance is interrupted, rerun the same command. Traffic may stay paused until verification succeeds. Existing routes, domains, and data are preserved.

:::
