---
description: 'What to provide and save when installing a Void platform with the browser installer or the CLI.'
outline: deep
---

# Credentials

Both installation methods need a [dedicated PostgreSQL database](./prerequisites.md#platform-database), a Cloudflare runtime API token, and R2 upload credentials. The [Void browser installer](#void-browser-installer) can create the Cloudflare credentials for you. The [Void CLI](#void-cli) guides you through creating them in Cloudflare.

## Void browser installer

Select **Host on Cloudflare** in the [installer](https://void.cloudflare.app/). Review the permissions, enable **Account API Tokens Write** under **Sensitive scopes**, then select **Authorize**. This authorizes the installer to set up the platform. Your team signs in through [Cloudflare Access](./prerequisites.md#prepare-team-sign-in).

On **Credentials**, enter the database owner’s connection URL. If your account uses Default-Deny, follow the installer’s link to create the requested Access management token.

For **Runtime and R2 credentials**, choose one option.

- **Create tokens for me** — Review the permissions and confirm. Selecting **Continue** creates two permanent account-owned tokens before you approve the installation. If you abandon setup, revoke any unused tokens in Cloudflare.
- **Use my own tokens** — Enter your runtime API token, R2 Access Key ID, and R2 Secret Access Key. The installer links to the Cloudflare forms if you need new credentials.

When installation finishes, use the one-time code to [set up the first administrator](../administration/access.md#signing-in). Save **both downloads** in a password manager before selecting **Finish**.

- The environment file (`.env`) contains your credentials, signing and encryption keys, and the recovery key.
- The recovery archive (`.zip`) contains the installation records and `VOID-DEPLOY-RECOVERY.txt` with instructions for this platform.

**Finish** clears the installer’s saved copies. You’ll need both files and a separate management token for [CLI maintenance](./maintenance.md#browser-installations) or [updates from CI](./ci.md#existing-platform).

## Void CLI

Run [`void platform install --plan`](./cli.md#install-the-cli-and-preview) to see which credentials your configuration needs. During interactive installation, the CLI opens Cloudflare’s forms and prompts for the values. Save them in a password manager. For unattended setup, use the [CI environment variables](./ci.md#ci-inputs).

| Credential                             | Created by                       | Why the platform needs it                                                                |
| -------------------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------- |
| Management API token                   | You, in Cloudflare               | Lets the CLI create a zone, change DNS, and set up Access.                               |
| Runtime API token                      | You, in Cloudflare               | Stored as a Worker secret so the platform can deploy apps after you close your terminal. |
| PostgreSQL URL                         | You, with your database provider | Stores platform users, projects, and deployments.                                        |
| Login provider client ID and secret    | You, or Void for Access login    | Signs people in to the platform.                                                         |
| R2 Access Key ID and Secret Access Key | You, in Cloudflare               | Lets the platform sign upload links so `void deploy` sends static files straight to R2.  |
| Access setup and app-access tokens     | You, in Cloudflare               | Only with Cloudflare Access: create and manage Access applications.                      |
| JWT signing key                        | Void, on interactive installs    | The installation root key. Each signed value uses a key derived from it.                 |
| Project encryption key                 | Void, on interactive installs    | Encrypts app secrets stored by your platform.                                            |
| Email signing key                      | Void, when email is enabled      | Signs confirmation links and email requests.                                             |

## Cloudflare API Tokens {#runtime-token-permissions}

Follow the CLI’s [token-creation links](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/) to create a runtime token. Void also asks for a separate management token when it creates a zone, adds wildcard DNS, or configures Access. The links select the permissions and suggest names based on your platform's name.

For a domain installation, choose the zone scope in Cloudflare's form:

- **Existing zone:** change **All Domains** to **Specified Domains** and select your zone.
- **New zone:** keep **All Domains** on both tokens. The zone doesn't exist yet, and the runtime token will need cache-purge access to it.

Save the tokens in your password manager and paste them into the masked CLI prompts.

The CLI’s Cloudflare browser login can authorize workers.dev setup with the default API hostname. It also works for a domain installation with an existing proxied `*.<application domain>` record. If Void cannot read the account's Access requirements, it asks for a scoped Access token.

Configuring Access requires a management token, including on workers.dev. Protected apps and public apps under Default-Deny also need an ongoing app-management token, which Void stores encrypted. Under Default-Deny, the installer uses the same token to create public Access applications for the platform's own hostnames; see [Default-Deny accounts](./maintenance#default-deny). Skip zone permissions until you add a domain.

The CLI’s Cloudflare browser login does not grant AI Gateway access. Include **Account → AI Gateway → Edit** on the runtime token so Void can verify and create that resource.

The management token lets your CLI install and maintain the platform. The runtime token is stored as a Worker secret so the platform can deploy apps after you close your terminal. They are separate credentials.

Compare each token's form with the permission checklist below. The installer saves a management token entered at the prompt in this installation’s encrypted local checkpoint and reuses it on resume. Upgrades, repairs, and other lifecycle maintenance also use that saved management token. During installation, a rejected token can be replaced at the prompt. An explicit `CLOUDFLARE_API_TOKEN` or `CF_API_TOKEN` takes precedence. Keep your password-manager copy for maintenance or another machine; scripts supply it through `CLOUDFLARE_API_TOKEN`.

::: details Permissions to select for each token

Select **Workers → Admin** on both token forms. The management token lets the installer create the platform Workers. The runtime token lets your team deploy apps into the platform’s dispatch namespace. Use the table below for the remaining permissions. Cloudflare labels write access **Edit** or **Write**, depending on the screen. See the [Cloudflare permission reference](https://developers.cloudflare.com/fundamentals/api/reference/permissions/).

| Scope   | Permission           | Management                            | Runtime                                                                                                                               |
| ------- | -------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Account | Account Settings     | Read                                  | Read                                                                                                                                  |
| Account | Workers              | Admin                                 | Admin                                                                                                                                 |
| Account | Workers Tail         | Read                                  | Read                                                                                                                                  |
| Account | D1                   | Edit                                  | Edit                                                                                                                                  |
| Account | Workers KV Storage   | Edit                                  | Edit                                                                                                                                  |
| Account | Workers R2 Storage   | Edit                                  | Edit                                                                                                                                  |
| Account | Queues               | Edit                                  | Edit                                                                                                                                  |
| Account | Hyperdrive           | Write                                 | Write                                                                                                                                 |
| Account | Account Analytics    | Read                                  | Read                                                                                                                                  |
| Account | AI Gateway           | Edit                                  | Edit when installing with browser login                                                                                               |
| Account | Containers           | —                                     | Edit                                                                                                                                  |
| Account | Cloudchamber         | —                                     | Edit                                                                                                                                  |
| Account | Workers AI           | —                                     | Read, for [security audit](/guide/platform/administration/security-audits#models-and-the-provider-notice) models run by third parties |
| Zone    | Zone                 | Read                                  | —                                                                                                                                     |
| Zone    | DNS                  | Edit                                  | —                                                                                                                                     |
| Zone    | Workers Routes       | Write                                 | Edit, for [custom domains](/guide/platform/installation/domains#project-custom-domains) without `--dedicated-zone`                    |
| Zone    | SSL and Certificates | Read, for a nested application domain | Edit, for [custom domains](/guide/platform/installation/domains#project-custom-domains)                                               |
| Zone    | Cache Purge          | —                                     | Purge                                                                                                                                 |

When Void configures Access in the installation account, the initial management-token link also selects **Account → Access: Apps and Policies → Edit** and **Account → Access: Organizations, Identity Providers, and Groups → Read**. Protection adds **Account → Access: Service Tokens → Edit**. When the authentication configuration or saved setup selects existing applications, the link requests Read access instead of Edit. These permissions belong to the management token; the runtime token does not need them.

The management token also needs **Zone Edit** with authority to create zones if you ask Void to create the zone. If it already exists, use the selected zone with Zone Read and DNS Edit. Nested application domains additionally need **SSL and Certificates: Read** on the management token. An installation with [project custom domains](/guide/platform/installation/domains#project-custom-domains) needs **SSL and Certificates: Edit** and **Workers Routes: Edit** on the runtime token. A platform installed with `--dedicated-zone` doesn't need **Workers Routes: Edit**.

Void checks access before provisioning. If it reports a missing permission, update the token's permissions for the selected account or zone and retry.

:::

## Enable Email {#enable-email}

Choose a shared sender domain and its Cloudflare zone ID. The mail zone may differ from the application zone, but it must belong to the platform's Cloudflare account.

Before enabling platform email, configure [Cloudflare Email Routing](https://developers.cloudflare.com/email-service/get-started/route-emails/) for the shared sender domain. For a subdomain, add it under **Email Routing → Settings → Subdomains**. Let Cloudflare add the required MX and SPF records, then confirm that the domain's MX records point to Cloudflare.

Enabling email lets administrators [register email domains for projects](/guide/platform/administration/email#registering-email-domains-for-projects) and lets projects register destination addresses through the runtime token. The runtime token needs these permissions:

| Scope   | Permission              | Access |
| ------- | ----------------------- | ------ |
| Account | Email Routing Addresses | Edit   |
| Account | Email Sending           | Edit   |
| Zone    | Zone                    | Read   |
| Zone    | Zone Settings           | Edit   |
| Zone    | Email Routing Rules     | Edit   |

The zone permissions must include each zone that will carry mail, including the mail zone. Email Sending onboarding for arbitrary recipients needs Workers Paid.

For a new installation, set `VOID_EMAIL_SENDER_DOMAIN` and `VOID_EMAIL_SHARED_ZONE_ID` before `void platform install`. The runtime-token link then preselects these permissions.

For an existing installation, edit its runtime token's permissions in Cloudflare, or supply a replacement with `VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN`. Then run:

```sh
VOID_EMAIL_SENDER_DOMAIN=mail.example.com \
VOID_EMAIL_SHARED_ZONE_ID=your-zone-id \
void platform upgrade your-installation-id
```

Void saves this domain and zone for later upgrades. Choose them for the lifetime of the installation.

If setup reports a missing permission, add it to the runtime token and rerun the command. Select all permissions in the table, including Edit access and Email Sending.

When maintaining the platform from another machine, set `VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN` to the current runtime token so the CLI checks its permissions.

The installer configures the email gateway and shared mail route. If setup fails, fix the reported permission, DNS, or routing problem and rerun the command. Resume a fresh installation with `void platform install --resume --name <installation-id>`.

## Enable Artifacts {#enable-artifacts}

[Artifacts](/guide/artifacts#void-platform) adds **Account → Artifacts → Write** to the runtime token. The platform uses it to delete a project's repositories when the project is deleted and to revoke their tokens when the project changes owner. Apps get their own namespaces and no Cloudflare token.

Add the permission to the runtime token in Cloudflare, then run:

```sh
VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN=your-runtime-token \
void platform upgrade your-installation-id --artifacts
```

Before saving the change, the command checks that the token can reach Artifacts. That check can't tell Read from Write without changing a repository, so make sure the token has Write: with Read only, project deletion and transfers fail to clean up repositories and tokens. A new installation created with `void platform install --artifacts` preselects it in the runtime-token link.

## Enable AI Search {#enable-ai-search}

[AI Search](/guide/ai-search#void-platform) adds **Account → AI Search → Write** to the runtime token. The platform uses it to create a namespace when a project first binds AI Search, and to delete the project's indexes with the project. Apps get no Cloudflare token.

Add the permission to the runtime token in Cloudflare, then run:

```sh
VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN=your-runtime-token \
void platform upgrade your-installation-id --ai-search
```

The command stops if the token can't reach AI Search. It can't tell Read from Write, so make sure the token has Write. A new installation created with `void platform install --ai-search` preselects it in the runtime-token link.

::: warning
Never add an AI Search **service token** to the platform's Cloudflare account. With one, any project that binds AI Search could index every R2 bucket in the account, including other projects' files. The command stops if it finds one, but can't stop one added later. The Cloudflare dashboard and Wrangler add one by themselves when someone creates an AI Search instance over an R2 bucket, so do that in another account.
:::

::: warning
A project that binds AI Search can run models through any AI Gateway in the platform's Cloudflare account, including the platform's own. Those calls use any provider keys and credits the gateway has. They don't count toward the project's AI limit, and they work even if the platform has AI off. Cloudflare has no setting to prevent it, so turn AI Search on only if you accept that, and keep other gateways that hold provider keys in another account.
:::

## Enable Vectorize {#enable-vectorize}

[Vectorize](/guide/vectorize#void-platform) adds **Account → Vectorize → Write** to the runtime token. The platform uses it to create and delete each project's indexes. Apps get no Cloudflare token.

Add the permission to the runtime token in Cloudflare, then run:

```sh
VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN=your-runtime-token \
void platform upgrade your-installation-id --vectorize
```

The command stops if the token can't reach Vectorize. It can't tell Read from Write, so make sure the token has Write.

## Enable Pipelines {#enable-pipelines}

[Pipelines](/guide/pipelines#void-platform) adds **Account → Pipelines → Write** to the runtime token. The platform uses it to create and delete each project's pipeline. Apps get no Cloudflare token.

Add the permission to the runtime token in Cloudflare, then run:

```sh
VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN=your-runtime-token \
void platform upgrade your-installation-id --pipelines
```

The command stops if the token can't reach Pipelines. It can't tell Read from Write, so make sure the token has Write.

Cloudflare needs an R2 key to write each project's files. The platform gives it the [R2 upload credentials](#r2-upload-credentials) below, which must open **every bucket in the account**. A key limited to the assets bucket is enough for uploads, but deploys with a pipeline fail with it. Projects never see the key and can't change where their files go.

If you replace that key, the platform updates each pipeline within about an hour. Keep the old key active until then, or files can stop until the update.

## R2 Upload Credentials

`void deploy --platform void` uploads your app's static files straight to R2 instead of through the platform API. The API signs short-lived upload links for them with an R2 key pair.

The CLI opens the **R2 token creation** form with a token name based on your platform's display name, **Object Read & Write**, and **Apply to all buckets in this account (including newly created buckets)** preselected. Review the settings and create an account token, or a user token if your role requires it. Save its **Access Key ID** and **Secret Access Key** in your password manager, then paste both into the installer. These differ from the management and runtime API tokens. See [R2’s token instructions](https://developers.cloudflare.com/r2/api/tokens/).

If you create the token with the Cloudflare API instead, the Access Key ID is the token's ID and the Secret Access Key is the SHA-256 hex digest of the token value. Paste the Secret Access Key, not the token value.

## Signing and Encryption Keys {#signing-and-encryption-keys}

The **JWT signing key** is the installation root key. Nothing signs with it directly. Each kind of signed value, such as a security page link, uses its own key derived from the root, and the proxy Worker gets only its derived keys in `PLATFORM_PROXY_KEY`. Login and project tokens aren't signed at all; see [Token format](/guide/platform/administration/access#token-format). The **Project encryption key** encrypts app secrets stored by your platform. An interactive CLI install generates both and keeps them in this machine's encrypted recovery data. Lifecycle commands on this machine read them from there.

To keep your own copy, for example to repair the platform from CI or another machine, create both keys before installing and set `VOID_PLATFORM_JWT_SECRET` and `VOID_PLATFORM_PROJECT_SECRET_KEY`. Non-interactive installs must set both. Generate a separate key for each by running this command twice:

```sh
openssl rand -base64 32
```

Save each result in your password manager. The command generates 32 random bytes encoded as base64, suitable for either field. Keep the two original keys for recovery; do not regenerate them when resuming or upgrading.

::: details Generate the keys without printing them to your terminal

On macOS, this copies a suitable random value to the clipboard:

```sh
openssl rand -base64 32 | pbcopy
```

Paste it into your password manager as **JWT signing key**. Run the command again and save the second value as **Project encryption key**. On PowerShell, use `Set-Clipboard` instead of `pbcopy`. If OpenSSL is unavailable, use your secret manager's secure generator for 32 random bytes in base64, or `node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64"))'`.

:::

When email is enabled, Void also creates an independent **Email signing key** for confirmation links and service-to-service email requests. The installer keeps it in encrypted recovery state. Set `VOID_PLATFORM_EMAIL_SIGNING_SECRET` to a separate value of at least 32 random bytes when you need an externally custodied copy, including a headless installation whose local recovery files will not persist.
