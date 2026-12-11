# Void Platform

The Void platform runs in your Cloudflare account and lets developers deploy through the Void
CLI. Its API, dispatch, proxy, tail and email gateway Workers ship in
[`@void/platform`](../packages/platform/README.md). The API serves the administrator dashboard
at `/admin/`. The separate user dashboard and managed builds require a custom installation.

[Install a platform](../docs/guide/self-hosted-platform.md) · [Administer a platform](../docs/guide/platform-administration.md) · [Develop a fork](./meta/development/README.md)

## Local development

With PostgreSQL running, start the admin dashboard from the repository root.

```sh
vp run build:core
vp run --filter @voidcloud/api setup --admin-email dev@example.com
vp run --filter @voidcloud/api dev:admin
```

Open `http://localhost:8787/admin/` for live reload. For the user dashboard, run
`vp run --filter @voidcloud/dashboard dev`. See [local development](./meta/development/local.md)
for configuration and [architecture](./meta/architecture.md) for the component map.

## Operations

Use `void platform` for installed platforms. Forks can build a runtime and use
`void platform upgrade --runtime`. The deployment scripts in `platform/package.json`
target the existing Void Cloud deployment. Use the [operations runbook](./meta/operations.md)
for its environments, credentials and smoke checks.

## Contributor guidance

- Read [the operating lessons](./meta/lessons.md) before changing the platform.
- After changing `packages/api/src/schema.ts`, run `vp run --filter @voidcloud/api db:generate`,
  not a bare `drizzle-kit generate`. It keeps one schema snapshot in `drizzle/meta/snapshot.json`.
  [Schema and CI](./meta/development/schema-ci.md)
- **Never** commit without asking for confirmation.
- Follow the [workspace instructions](../AGENTS.md) and [testing guide](../TESTING.md).
  This README is also the source for the `AGENTS.md` and `CLAUDE.md` symlinks.
- Keep technical decisions in [the design archive](./meta/design-docs/README.md). Check current
  code and release status before treating a plan as shipped. Keep commercial strategy,
  pricing research, competitor analysis and private operational inventories out of the repo.
