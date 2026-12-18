---
description: 'Install a new Void platform from CI or maintain one you set up with the Void browser installer or CLI.'
outline: deep
---

# Install from CI

Use the Void CLI in CI to [install a new platform](#new-platform) or [maintain one you installed with the browser installer or CLI](#existing-platform). To publish an app to an existing platform, follow [Deploy from CI](./first-deployment.md#deploy-from-ci) instead.

## Install a new platform {#new-platform}

Check the [prerequisites](./prerequisites.md) and install the Void CLI on the runner. An [interactive preview](./cli.md#install-the-cli-and-preview) lists the credentials to supply as [CI inputs](#ci-inputs).

Replace `<account-id>` and `example.app` with your Cloudflare account ID and domain. Preview the resource changes with `--plan`.

```sh
void platform install \
  --name team \
  --display-name "Team Void" \
  --account <account-id> \
  --application-domain example.app \
  --zone example.app \
  --plan
```

After reviewing the plan, replace `--plan` with `--yes` to install. Keep the same account, name, and domain options for both commands. If you use `--auth-config`, pass the same file to both commands. Custom runtimes also require `--runtime <directory>`. Register `<platform-api-url>/auth/callback` when creating a login provider’s OAuth or OIDC client manually. Automatic Access setup manages its own application. A custom API hostname is optional.

## Maintain an existing platform {#existing-platform}

Use the current installation records and credentials. The first time you set up a runner, follow the steps for the method you used to install the platform.

### Installed with the Void browser installer

1. Retrieve the [environment file and recovery archive](./credentials.md#void-browser-installer) you saved together. Keep them in protected CI storage.
2. Follow `VOID-DEPLOY-RECOVERY.txt` in the ZIP to install the matching CLI version and restore the records in a private directory on the runner. Set `VOID_PLATFORM_REGISTRY_DIR` to that directory. Supply the matching environment values, including `VOID_PLATFORM_RECOVERY_KEY`, through your CI secret manager.
3. Provide a separate [management API token](./credentials.md#runtime-token-permissions) as `CLOUDFLARE_API_TOKEN`. The installer’s Cloudflare authorization isn’t in the downloads.

If setup stopped before the platform was installed, [resume in the installer](./maintenance.md#browser-installations) first.

### Installed with the Void CLI

If the runner has no installation records, [discover the installation](./maintenance.md#manage-an-installation-from-another-machine) using your management token. Discovery recovers metadata only. Supply the original [database URL and keys](#ci-inputs) from your secret manager.

### Preview an upgrade

For either method, install the [Void CLI version you want to upgrade to](./maintenance.md#upgrade-the-platform). Replace `team` with your installation name. Check the account and installation before approving changes.

```sh
void platform status team
void platform upgrade team --plan
```

After reviewing the plan, run `void platform upgrade team --yes` with the same settings. Save the updated installation records and recovery material in protected storage for the next run. The original installer downloads reflect only the initial installation.

## CI inputs {#ci-inputs}

Inject credentials from protected CI secrets. Keep them out of the repository and job logs. Use the [credential guide](./credentials.md#void-cli) to create tokens and keys for a new platform.

| Environment variable                         | Value                                                                                       |
| -------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`                       | Management API token                                                                        |
| `VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN` | Runtime API token                                                                           |
| `VOID_PLATFORM_DATABASE_URL`                 | Dedicated PostgreSQL URL                                                                    |
| `VOID_PLATFORM_HYPERDRIVE_ID`                | Existing externally managed Hyperdrive ID, when applicable                                  |
| `VOID_PLATFORM_HYPERDRIVE_ORIGIN_HOST`       | Hyperdrive origin hostname, for a public database origin                                    |
| `VOID_PLATFORM_HYPERDRIVE_ORIGIN_USER`       | Hyperdrive runtime database user                                                            |
| `VOID_PLATFORM_HYPERDRIVE_ORIGIN_SERVICE_ID` | Workers VPC service ID, for a private database origin                                       |
| `VOID_PLATFORM_R2_ACCESS_KEY_ID`             | R2 Access Key ID                                                                            |
| `VOID_PLATFORM_R2_SECRET_ACCESS_KEY`         | R2 Secret Access Key (not the token value)                                                  |
| `VOID_PLATFORM_JWT_SECRET`                   | Original JWT signing secret                                                                 |
| `VOID_PLATFORM_EMAIL_SIGNING_SECRET`         | Dedicated email signing secret when email is enabled                                        |
| `VOID_PLATFORM_PROJECT_SECRET_KEY`           | Original base64-encoded project-encryption key                                              |
| `VOID_PLATFORM_RECOVERY_KEY`                 | Base64-encoded 32-byte key for local encrypted recovery state when no keychain is available |
| `VOID_EMAIL_SENDER_DOMAIN`                   | Optional shared mail domain; requires `VOID_EMAIL_SHARED_ZONE_ID`                           |
| `VOID_EMAIL_SHARED_ZONE_ID`                  | Cloudflare zone ID for that mail domain; requires `VOID_EMAIL_SENDER_DOMAIN`                |

For an existing Hyperdrive, set its ID and runtime user, plus either the origin host or the Workers VPC service ID. Do not set both host and service ID. Supply a database owner connection separately in `VOID_PLATFORM_DATABASE_URL` so Void can apply migrations.

For the default [GitHub-only login](./cli.md#github), also set `VOID_PLATFORM_GITHUB_CLIENT_ID`,
`VOID_PLATFORM_GITHUB_CLIENT_SECRET`, and `VOID_PLATFORM_ADMIN_GITHUB_LOGIN`.
For Google, OIDC, or Access login, pass `--auth-config <path>` using the
[configuration format](./cli.md#finish-login-configuration).
Inject each `clientSecretEnv` named in that file from your CI secret manager.
Automatic Access protection may also need `VOID_PLATFORM_ACCESS_SETUP_TOKEN`
with the [setup permissions](./cli.md#cloudflare-access). For [app protection](./cli.md#choose-who-can-access-apps), supply the app-management token through `VOID_PLATFORM_APP_ACCESS_TOKEN` or the variable named in your configuration.

Use the installation’s saved signing and encryption keys on every resume or repair that needs them. After a keyring rotation, use the [complete keyring recovery inputs](/guide/platform/installation/maintenance#manage-an-installation-from-another-machine). The database claim and tables remain after uninstall; use a fresh database for a different installation.

Set both email values to enable email during install or upgrade. Later upgrades reuse the recorded values. If an email-enabled installation has no recorded values, supply both before upgrading.

## If the CLI detects outside changes

In CI, `upgrade`, `repair`, `enable`, `rollback`, and `install --resume` stop before they change a platform Worker or pause traffic when a platform Worker was changed in the Cloudflare dashboard or with the Cloudflare API, or has an active version without a Void deployment record. See [Platform Workers changed outside Void](/guide/platform/installation/maintenance#workers-changed-outside-void).
