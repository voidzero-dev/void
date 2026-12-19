---
description: 'Manage people, projects, deployment logs, and platform health from the terminal with void platform.'
outline: deep
---

# Platform Administration

`void platform` lets you manage the people and apps on a Void platform from your terminal. You can give teammates access, inspect their projects, follow deployment logs, and check the platform's health.

The operator commands for users, projects, deployments, and system status require an administrator account. Connection and installation lifecycle commands use their own authentication.

For a new platform, choose the [Void browser installer](./self-hosted-platform.md#two-ways-to-install) or [CLI setup](./platform/installation/cli.md). Once you’ve created the first administrator, [connect and sign in](./platform/administration/access.md#signing-in) from any computer with the Void CLI.

## Busy platform

If the dashboard or CLI says **The platform is busy right now**, wait for the time shown and try again. The platform reserves some of its Cloudflare API requests for deploys, so reads such as domain status or migration status can ask you to retry.

Two commands handle the wait for you. `void platform deployment logs --follow` resumes streaming on its own. `void project analytics --path` and `--by` show their last answer when one is available and tell you how old it is. The analytics overview and reports do not wait: they come from [Insights rollups](/guide/platform/administration/operations#insights) that the platform builds on a schedule. If `void db migrate --remote` asks you to retry while checking migration status, run it again after the wait.

## Administration Guides

- [Let Every Employee Publish](/guide/platform/administration/employee-publishing)
- [Sign-in and Access](/guide/platform/administration/access)
- [Connected Apps](/guide/platform/administration/connected-apps)
- [Users and Projects](/guide/platform/administration/projects)
- [Plans and Limits](/guide/platform/administration/plans)
- [Project Zero Trust](/guide/platform/administration/zero-trust)
- [Security Audits](/guide/platform/administration/security-audits)
- [Email](/guide/platform/administration/email)
- [Operations](/guide/platform/administration/operations)
