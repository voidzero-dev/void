---
description: 'Manage people, projects, deployment logs, and platform health from the terminal with void platform.'
outline: deep
---

# Platform Administration

`void platform` lets you manage the people and apps on a Void platform from your terminal. You can give teammates access, inspect their projects, follow deployment logs, and check the platform's health.

The operator commands for users, projects, deployments, and system status require an administrator account. Connection and installation lifecycle commands use their own authentication. If you're setting up a platform for the first time, start with [Install a Void Platform](/guide/self-hosted-platform).

## Busy platform

Cloudflare limits how often the platform can call its API. Dashboard pages and CLI reads, such as analytics, logs, requests, domain status and database migration status, share a part of that limit, so deploys always keep the rest. When the reads use up their part, users see "The platform is busy right now" with a time to wait. Analytics shows its last numbers instead when it has them. Wait the time shown and try again. `void platform deployment logs --follow` waits on its own and keeps following. Members who can apply migrations are not limited when they read migration status, so `void db migrate --remote` keeps working.

## Administration Guides

- [Sign-in and Access](/guide/platform/administration/access)
- [Users and Projects](/guide/platform/administration/projects)
- [Plans and Limits](/guide/platform/administration/plans)
- [Project Zero Trust](/guide/platform/administration/zero-trust)
- [Security Audits](/guide/platform/administration/security-audits)
- [Email](/guide/platform/administration/email)
- [Operations](/guide/platform/administration/operations)
