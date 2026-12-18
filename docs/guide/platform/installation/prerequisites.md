---
description: 'Prepare your Cloudflare account, domain, sign-in method, and PostgreSQL database for a Void platform.'
outline: deep
---

# Prerequisites

Before installing a Void platform, prepare a Cloudflare account with Workers for Platforms, R2, and Analytics Engine enabled, and an [empty PostgreSQL database](#platform-database). You can use `workers.dev` for testing and [add a domain later](./domains.md#adding-a-domain).

Workers for Platforms requires its own paid plan. Analytics Engine is available on Workers Free, but you must enable it for the account. Review [Analytics Engine pricing and allowances](https://developers.cloudflare.com/analytics/analytics-engine/pricing/). Your database and Cloudflare usage are billed separately.

## Prepare your Cloudflare account and domain

In the [Cloudflare dashboard](https://dash.cloudflare.com/), select the account where you want the platform to live:

1. Open **Workers & Pages** and set up a `workers.dev` subdomain for the account.
2. Open **Workers for Platforms** and enable its plan. Review [Workers for Platforms pricing](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/reference/pricing/) before confirming.
3. Open **R2 Object Storage** and complete its activation. Void creates the bucket later.
4. Open **Analytics Engine** and select **Enable** if prompted. You do not need to create a dataset manually. If the page has no **Enable** action and installation reports code 10089, follow the [steps below](#if-cloudflare-rejects-analytics-engine).
5. For a domain installation, choose a domain you own, such as `example.app`. If you need one, register it with your preferred registrar. Use a spare domain's root: apps will be served at `my-app.example.app`. For workers.dev testing, skip this step and the DNS setup below.

If that domain is already in this Cloudflare account, use its existing zone. Otherwise, [add the domain to Cloudflare](https://developers.cloudflare.com/dns/zone-setups/full-setup/setup/) and follow the nameserver instructions until the zone is active. A zone is Cloudflare's DNS configuration for a domain; creating one does not buy the domain.

The Void browser installer uses an existing active zone. The CLI can also create a zone during installation. Adding it first lets you scope API tokens to that zone and finish without waiting for DNS. The platform API uses `workers.dev` by default, so it needs no additional domain.

### If Cloudflare rejects Analytics Engine

The platform stores request metrics and logs in Analytics Engine. If installation stops with "You need to enable Analytics Engine" (code 10089), open the Analytics Engine dashboard link in the error and select **Enable** for that account. Activation is available on Workers Free; this error does not require a Workers plan upgrade or a replacement API token. In the installer, select **Check again**. In the CLI, run the printed `void platform install --resume` command.

If your account's dashboard has no **Enable** action, create a disposable Hello World Worker, add an Analytics Engine binding under **Settings** > **Bindings**, and deploy it once from the dashboard. Then resume installation. Use a separate Worker for this step; leave the platform's own Workers unchanged.

## Prepare team sign-in

- **Void browser installer** — Use an account where you’re an **Administrator** or **Super Administrator**. In Cloudflare Zero Trust, set up an identity provider and a reusable [Allow policy](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/) that includes you and limits sign-in to your team. The installer links to any missing settings.
- **Void CLI** — Have an account with your [chosen login provider](./cli.md#choose-login-methods). The CLI supports GitHub, Google, OIDC, and Cloudflare Access.

## Create the platform database {#platform-database}

The platform stores users, projects, and deployments in its own PostgreSQL database. Individual apps can still use D1. You provide the empty database, and Void creates the tables and Hyperdrive connection.

Choose a provider that accepts connections from Cloudflare. For CLI installation, the database must also accept connections from your computer.

1. Create a fresh database or project dedicated to the platform, with no existing application tables. Use a database role that can create and manage its tables and schemas.
2. Open the provider’s connection details and select the primary database. Use a direct connection or a session-mode pooler. Transaction pooling is unsupported.
3. Save the PostgreSQL connection URL in your password manager, including the password and SSL settings such as `sslmode=verify-full`. Paste just the URL into **Database URL** in the installer or the CLI’s `PostgreSQL DATABASE_URL` prompt.

Void creates a Hyperdrive that trusts public certificate authorities. If your database uses a private certificate authority, [use an existing Hyperdrive](#use-an-existing-hyperdrive) with the CLI.

| Provider                                                                 | Connection setup                                                                                                                                                 |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [PlanetScale Postgres](https://planetscale.com/docs/postgres/connecting) | Choose **Postgres**, not Vitess/MySQL. Open **Connect**, create role credentials, and use the direct primary connection on port `5432`, not PgBouncer on `6432`. |
| [Neon](https://neon.com/docs/get-started-with-neon/connect-neon)         | Open **Connect**, select the database and owner role, and turn **connection pooling off**.                                                                       |

Leave at least five PostgreSQL connections available for migrations and administration. When Void creates a Hyperdrive or manages it during repair or upgrade, it lowers the [origin connection limit](https://developers.cloudflare.com/hyperdrive/configuration/tune-connection-pool/) to leave at least five connections free after PostgreSQL’s reserved slots.

If several apps or platform installations share the server, budget for all their pools and for temporary bursts. Adjust their Hyperdrive limits yourself. For a separately managed Hyperdrive, Void warns if fewer than five connections remain.

Once installation claims the database, continue using that same database for resume and maintenance commands. If a CLI installation stops before claiming the database because it cannot use it, set `VOID_PLATFORM_DATABASE_URL` to another database's URL before you resume. Uninstall never deletes external PostgreSQL.

### Use a provider CLI

You can create the database and retrieve its connection URL from either provider's CLI instead of its dashboard.

::: details PlanetScale Postgres

Install the latest [PlanetScale CLI](https://planetscale.com/docs/cli/planetscale-environment-setup). On macOS, use `brew install pscale`; the installation guide also covers Linux and Windows.

Sign in and list your organizations and regions:

```sh
pscale auth login
pscale org list
pscale region list --org <organization>
```

Replace `<organization>` with your organization slug and choose a region. List the available Postgres cluster sizes and their prices for that region:

```sh
pscale size cluster list --org <organization> --engine postgresql --region <region>
```

Create a dedicated Postgres database with your chosen cluster size, then create a role with permission to create and migrate Void's tables:

```sh
pscale database create void-platform \
  --org <organization> \
  --engine postgresql \
  --region <region> \
  --cluster-size <cluster-size> \
  --wait

pscale role create void-platform main void_owner \
  --org <organization> \
  --inherited-roles postgres
```

Save the **DATABASE URL** printed by the role-creation command in your password manager. Use the direct primary connection on port `5432` with `sslmode=verify-full`. The role's password is shown when it is created, so save it before closing the terminal.

See PlanetScale's [database commands](https://planetscale.com/docs/cli/database) and [role commands](https://planetscale.com/docs/cli/role) for more options.

:::

::: details Neon

Install the latest [Neon CLI](https://neon.com/docs/cli/install) and sign in:

```sh
pnpm add --global neon@latest
neon login
```

Create a dedicated project, database, and owner role. Replace `<region-id>` with one of Neon's [supported regions](https://neon.com/docs/cli/projects#create), such as `aws-us-east-2`:

```sh
neon projects create --name void-platform \
  --database void_platform \
  --role void_owner \
  --region-id <region-id>
```

Use the project ID from the output to retrieve a direct primary connection URL with TLS certificate verification:

```sh
neon connection-string --project-id <project-id> \
  --database-name void_platform \
  --role-name void_owner \
  --endpoint-type read_write \
  --ssl verify-full
```

Save the printed URL in your password manager. Keep this connection unpooled. See Neon's [connection-string command](https://neon.com/docs/cli/connection-string) for more options.

:::

### Use an existing Hyperdrive

The Void CLI can create Hyperdrive for you or use one you manage separately. For an existing configuration:

1. Point it at the dedicated platform database using a runtime user, and disable SQL result caching.
2. Select it in the installer and review the database and runtime user. Check the origin's host and port, or its Workers VPC service ID for a private database.
3. Supply a database owner connection at the PostgreSQL URL prompt so Void can apply migrations.

To create one first, choose **Set up a separately managed Hyperdrive** and follow the printed instructions or [Cloudflare’s setup guide](https://developers.cloudflare.com/hyperdrive/get-started/). Rerun the installer once it is ready. Void leaves its configuration under your control. For unattended setup, use the Hyperdrive variables in [Install from CI](./ci.md).

## Start installation {#install-the-cli-and-preview}

Check which [credentials](./credentials.md) to prepare and save. Then open the [Void browser installer](../../self-hosted-platform.md#two-ways-to-install) or [preview the installation with the CLI](./cli.md#install-the-cli-and-preview).
