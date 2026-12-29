---
description: 'Preview and install a Void platform from your terminal or CI, then configure sign-in and app access.'
outline: 2
---

# Install with the Void CLI

Use `void platform install` to preview the resources Void will create, choose how your team signs in, and install the platform in your Cloudflare account. You can also [install from CI](./ci.md) or use the [Void browser installer](../../self-hosted-platform.md#two-ways-to-install).

## Preview the installation {#install-the-cli-and-preview}

Check the [prerequisites](./prerequisites.md) for your Cloudflare account and database. With Node.js 24.22+ or 26.12+, install the CLI and run a read-only preview.

```sh
pnpm add --global void
void platform install --plan
```

Sign in to Cloudflare when prompted. Choose your account and an unused installation name. For example, `team` creates resources such as `void-team-api` and `void-team-proxy`. The preview saves your choices locally without changing your account or requiring runtime secrets.

Choose `workers.dev` to try the platform without configuring DNS. For a domain installation, replace `example.app` with your domain. Press Enter to accept a suggested zone or display name.

| Prompt                                  | Answer                                              |
| --------------------------------------- | --------------------------------------------------- |
| Installation name                       | A short name, such as `team`                        |
| Application base domain                 | Your domain, such as `example.app`                  |
| Cloudflare zone                         | The same domain                                     |
| Platform display name                   | Any name your team will recognize                   |
| Optional custom API hostname            | Leave empty to use `workers.dev`                    |
| Dedicate all unmatched traffic to Void? | Yes only if this whole zone belongs to the platform |

You can also specify the domain or testing mode when you preview the installation. Run one of these commands.

```sh
void platform install --application-domain example.app --plan
void platform install --workers-dev --plan
```

`--workers-dev` cannot be combined with `--application-domain`, `--zone`, or `--dedicated-zone`.

Review the proposed changes and the list of [credentials](./credentials.md#void-cli) you’ll need. Once you have the [database URL](./prerequisites.md#platform-database) and credentials, [apply the saved plan](#install-and-configure-login).

## Install the platform {#install-and-configure-login}

If you want to [enable email](./credentials.md#enable-email), [enable Artifacts](./credentials.md#enable-artifacts), [enable AI Search](./credentials.md#enable-ai-search), [enable Vectorize](./credentials.md#enable-vectorize), [enable Pipelines](./credentials.md#enable-pipelines), [limit runtime logs](#runtime-logs), or [choose an R2 storage location](#choose-a-default-storage-location), review those settings before applying the plan.

Run the command printed by the preview, or select the saved plan interactively.

```sh
void platform install
```

Void checks the current Cloudflare resources again. Review the refreshed plan and confirm **Apply this plan?** to continue. Follow the prompts for the [Cloudflare API tokens](./credentials.md#runtime-token-permissions) and other credentials.

To start a new test installation without a saved plan, run `void platform install --workers-dev`.

::: details Use an existing management token from the shell

Set `CLOUDFLARE_API_TOKEN` to use an existing token instead of the prompt. In Bash or zsh, read it without displaying it or putting its value in command history:

```sh
printf 'Cloudflare management API token: '
read -rs CLOUDFLARE_API_TOKEN
printf '\n'
export CLOUDFLARE_API_TOKEN
void platform install
```

In PowerShell:

```powershell
$env:CLOUDFLARE_API_TOKEN = [System.Net.NetworkCredential]::new('', (Read-Host 'Cloudflare management API token' -AsSecureString)).Password
void platform install
```

:::

If you cancel setup, the installer saves your choices for next time, including paths to your authentication config and custom runtime. Plans contain no secrets. If a saved plan can't be read, `void platform install` skips it with a warning naming its file. Delete that file, or run the install again with `--plan` to replace it.

## Configure sign-in {#finish-login-configuration}

Choose how your team signs in and [who can access deployed apps](#choose-who-can-access-apps). You can enable Cloudflare Access protection with any login method.

### Choose login methods

Select one or more providers. For [GitHub](#github) and [Cloudflare Access](#cloudflare-access), follow the provider instructions below.

For Google, create an OAuth client and register the printed callback URL. You
can restrict it to named Google Workspace domains. For OIDC, provide the issuer
URL, client ID, and client secret.

Select **Company-approved
users** when the configured company policy should allow colleagues to create
accounts automatically without individual invitations. The installer offers it
for Google restricted to Workspace domains and for Cloudflare Access. It doesn't
ask for OIDC groups, so without Access protection an OIDC-only installation
offers invited or public signup. To use company signup with OIDC, set `requiredGroups` in an
`--auth-config` file, or [add a group after installation](../administration/access.md#giving-people-access).

When using the configurable setup, installation prints a one-time setup code
and a `/setup` URL. Enter the code, authenticate with the chosen administrator
method, and review the identity before confirming its administrator role. That
method becomes enabled; additional selected methods are saved as pending
configurations to test and enable in Settings. No GitHub account is required
for a Google-only or OIDC-only installation.

For scripts, pass `--auth-config <path>` with nonsecret configuration and
environment-variable references for secrets. For example:

```json
{
  "connections": [
    {
      "configuration": {
        "id": "google",
        "kind": "google",
        "label": "Company Google",
        "clientId": "your-google-client-id",
        "allowedDomains": ["example.com"]
      },
      "clientSecretEnv": "GOOGLE_CLIENT_SECRET"
    }
  ],
  "administratorConnectionId": "google",
  "admission": {
    "mode": "company",
    "connections": ["google"],
    "access": false
  }
}
```

For company signup through an OIDC login, give that connection
`"requiredGroups": ["employees"]` with a group your identity provider's
administrators control. Void refuses company signup through OIDC without one,
because any account at the issuer could otherwise join.

`--plan` reads this configuration without requiring the referenced secret.
Supply the secret through your secret manager when applying the installation.

### Cloudflare Access

Choose Access login, platform protection, or both. Protection can also be used
with GitHub or another login method. With company-approved signup, a colleague
who passes the company gate can create an ordinary account using GitHub even
when their GitHub email differs from their company email.

Your identity provider determines how employees sign in, such as through Okta or
Google Workspace. Your Access policies determine who can reach the platform and
which MFA or device requirements apply.

Automatic setup uses an existing Zero Trust organization, selected identity
providers, and existing company policies. Void creates dedicated applications
and a scoped service token for protected installation checks. It preserves your
company policies, including device and MFA requirements.

If no policy fits, choose **Allow my company’s email domain** in the policy list
and enter your domains. Void creates that Allow policy in your account and keeps
it there for reuse; you can add MFA or device rules to it in Cloudflare later.
For identity-provider groups or other rules, choose **Create in Cloudflare** and
follow the printed steps.

An Allow policy must name who may sign in: emails, email domains or lists,
identity-provider groups (Okta, Microsoft Entra ID, Google Workspace, GitHub
organizations, or SAML), authentication contexts, members of a Cloudflare
account, or Access groups built from them. Microsoft Entra ID groups and
authentication contexts count only when they come from an identity provider you
select. A login method also counts when it is one of the identity providers you select and uses
Cloudflare's connector for a company directory: Microsoft Entra ID, Okta,
OneLogin, PingOne, Centrify, Google Workspace, or the Cloudflare login with
**Restrict to account members** turned on. Policies that allow everyone, any
service token, or bypass Access are rejected, and so are policies that rely
only on One-time PIN, a public login such as GitHub, or a login added with the
generic **OpenID Connect** or **SAML** option, even one that fronts your
company directory. Void cannot tell who can sign in through a generic login;
add a Require rule such as **Emails ending in** your company domain to that
policy.

The setup credential needs **Access: Apps and Policies Write** and
**Access: Organizations, Identity Providers, and Groups Read** in the identity
account. Creating protection also needs **Access: Service Tokens Write**.
For setup in the installation account, the initial management-token link includes
these permissions. Void checks Access reads before provisioning and reuses that
management token during Access setup, so you do not need a second API token.
For applications in another account, provide a token scoped to that identity
account when asked. Void saves a token you enter only after Access setup
succeeds with it. When Cloudflare rejects the saved token while Void checks Access
reads, Void asks for a new one.
Scripts can supply an explicit override through
`VOID_PLATFORM_ACCESS_SETUP_TOKEN`. The platform's runtime token does not need
Access management permissions. See Cloudflare's
[Access API](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/applications/)
and [service-token permissions](https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/service_tokens/methods/create/).

To automate Access setup, add this to the authentication configuration file:

```json
{
  "protection": true,
  "cloudflareAccess": {
    "mode": "create",
    "identityProviderIds": ["your-company-identity-provider-id"],
    "policyIds": ["your-company-allow-policy-id"]
  }
}
```

Keep the file's `connections` list from the example above, or use a connection
with `{"id":"access","kind":"cloudflare-access","label":"Company Access"}`
to create Access login as well. Omit `protection` for login-only setup.

To connect applications managed elsewhere, select **Use Access applications your company already manages**.
Enter the account that owns the Access applications; it can differ from the
account hosting Void.
Scripts use `mode: "existing"`, optional `accountId`, and `loginApplicationId`
and/or `protectionApplicationId`. For login, set `loginClientSecretEnv`. For
protection, supply `serviceToken` with `id`, `clientIdEnv`, and `clientSecretEnv`
for a token already admitted by the application. Interactive setup asks for the
token instead and saves it only after setup succeeds. If Cloudflare reports the
saved token disabled, expired, or issued to another client, the next run asks
for a new one. The selected policies must
cover both printed API and proxy origins. Connecting existing resources needs
read access to their applications, policies, organization, identity providers,
groups, and service tokens; Void leaves their policies unchanged.

Access login alone can connect to another account using only its issuer, client
ID, and secret, without a `cloudflareAccess` block or Cloudflare management token.
Follow Cloudflare's [OIDC application guide](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/saas-apps/generic-oidc-saas/)
and register the exact callback printed by Void.

### GitHub

For GitHub login:

1. The installer opens [GitHub's new OAuth App form](https://github.com/settings/applications/new) when it needs OAuth credentials. Sign in as the account that will own the login integration.
2. Set **Application name** to your platform's display name and **Homepage URL** to the API URL Void just printed.
3. Set the **Redirect URI** (also called **Authorization callback URL**) to the exact printed URL ending in `/auth/callback`, then register the application. This URL is now pinned in your saved draft and remains the same if credential setup is interrupted.
4. Save the **Client ID**, generate a **Client Secret**, and save that too. GitHub's [registration guide](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app) describes the form.

This OAuth App handles sign-in.

### Choose who can access apps

The installer asks **Who should be able to access deployed apps?**

- **Same people allowed by the platform’s Access policy** reuses your selected company identities and policies. This is recommended when platform Access protection is enabled.
- **Anyone — public apps** allows public visits.
- **Choose a different Access policy** selects separate company rules for apps. Without platform protection, this option is **Set up Cloudflare Access protection**.

New projects inherit the access policy you select.

App protection uses the account hosting your platform. If platform login or
protection uses another account, select equivalent identity providers and policies
in the hosting account when prompted. Use the app domain’s apex or a workers.dev
hostname for the API so it stays outside the app wildcard.

If your account uses Default-Deny, Void adds public Access rules scoped to each public app and its verified custom domains.

Default-Deny also blocks the platform's own Workers until each hostname has an
Access application. Without platform Access protection, Void creates one public
Access application for each platform hostname: the API, the proxy, and the email
gateway when email is enabled. Each one has a single Bypass policy for Everyone.
These hostnames still require Void's own sign-in or tokens. To keep them behind
company sign-in instead, enable Cloudflare Access protection. See
[Default-Deny accounts](./maintenance#default-deny).

App rules need **Access: Apps and Policies Edit** and **Organizations, Identity
Providers, and Groups Read**. Void stores this management token encrypted for future
apps and domain changes. The installer asks before retaining a setup-only token for
that purpose, or guides you to create a dedicated token. Public apps without
Default-Deny need no ongoing Access-management credential.

For scripts, use `--app-access public|platform|custom`. Supply
`VOID_PLATFORM_APP_ACCESS_TOKEN` when app rules are needed, or add an `appAccess`
section to your `--auth-config` file:

```json
{
  "appAccess": {
    "mode": "custom",
    "identityProviderIds": ["hosting-account-identity-provider-id"],
    "policyIds": ["hosting-account-company-policy-id"],
    "tokenEnv": "APP_ACCESS_API_TOKEN"
  }
}
```

Keep the file’s existing `connections` configuration. For `mode: "platform"`,
same-account identity and policy selections are reused. Headless setup requires an
explicit app-management token; it never silently retains an installer-only token.

## Finish installation

The installer collects your runtime token, PostgreSQL URL, login-provider credentials, and R2 credentials, and generates the [signing and encryption keys](./credentials.md#signing-and-encryption-keys). It masks secret values and saves setup progress encrypted through your system keychain. Keep a password-manager copy for recovery on another machine.

Once installation finishes, open the printed admin dashboard link. For GitHub-only setup, sign in as the administrator selected during installation. For configurable login, use the one-time `/setup` code to confirm the administrator’s identity. Use the printed API URL to [connect and deploy an app](/guide/platform/installation/first-deployment).

If you supplied a management token through the shell, remove it when finished:

```sh
unset CLOUDFLARE_API_TOKEN
```

In PowerShell, use `Remove-Item Env:CLOUDFLARE_API_TOKEN`. Keep the saved token for future maintenance.

::: details If setup pauses for DNS or is interrupted

If Void created a zone, it stops in `waiting-for-dns` and prints nameservers. Set those at your registrar, wait for the zone to become active, then resume using the installation ID printed by Void:

```sh
void platform install --resume --name <installation-id>
```

Resume reuses the saved management token and asks for one if it is missing or rejected by Cloudflare. You can override it through `CLOUDFLARE_API_TOKEN`. When using a source build, also pass the same `--runtime` directory. Resume uses the saved checkpoint and original secrets; do not start a second installation or generate replacement keys. If setup stopped before a checkpoint was saved, rerun `void platform install` and select your saved plan, or rerun the original command.

You can also rerun `void platform install` and choose **Continue setup** for an unfinished installation. For non-interactive recovery, use `--resume --name <id>`. Manage completed platforms with `platform status`, `repair`, or `upgrade`.

Resume restores your selected Hyperdrive. If that selection is missing from the saved checkpoint, add `--hyperdrive <existing-id>` when resuming, using the same configuration you originally selected.

If Cloudflare rejects a saved runtime token, Void opens the token page and asks for a replacement. For a missing [email permission](./credentials.md#enable-email), update the existing token's permissions and resume. If you supplied a token through an environment variable, update that variable.

To replace a revoked runtime token, set `VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN` to its replacement and resume. Void saves it and updates any platform Workers deployed by the interrupted run.

:::

## Optional settings

### Choose what runtime logs record {#runtime-logs}

By default, runtime logs include request URLs, console output, and exception messages, and the request history keeps each request's path and user agent. Project members read them with `void project logs` and `void project requests`; administrators use `void platform deployment logs`. Logs stay in your Cloudflare account, in Workers Logs and the platform's log history.

If your apps can put personal data in URLs, logs, or error messages, install with minimal runtime logs:

```sh
void platform install --runtime-logs minimal
```

With minimal runtime logs:

- Workers Logs is disabled for platform and project Workers.
- The platform's log history keeps request times, methods, statuses, outcomes, deployments, log levels, and exception names. URLs and message text are omitted.
- You can still filter by `--level` or search exception names with `--filter`. Log views show that URLs and messages aren't recorded.
- [Visit analytics](/guide/analytics), which is on for every project by default, still counts page views but records no page paths, referrers, or user agents.
- The request history in `void project requests` keeps times, methods, statuses, and hosts. Paths and user agents are omitted.
- [Content Security Policy reports](/guide/pages-routing/content-security-policy#read-reports) are log messages, so their text isn't kept and can't be read.

The setting covers the whole platform. To change it later, see [Change runtime logs](/guide/platform/installation/maintenance#runtime-logs).

### Choose a default storage location

If most of your team’s apps serve users in Asia Pacific, you can request that region for new R2 buckets when you install the platform.

```sh
void platform install --storage-location apac
```

Supported hints are `apac`, `eeur`, `enam`, `weur`, `wnam`, and `oc`. The default is automatic placement by Cloudflare. Projects can override the default with [`storage.locationHint`](/reference/config#storage-locationhint).

To request Western Europe for future buckets, run `void platform upgrade <id> --storage-location weur`. Omit the flag to keep the current setting or use `--storage-location automatic` to let Cloudflare choose. Existing buckets and the platform’s own asset bucket stay in place. If you need a data residency guarantee, a [location hint](https://developers.cloudflare.com/r2/reference/data-location/) alone is insufficient.
