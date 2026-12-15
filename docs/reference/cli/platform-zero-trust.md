---
description: 'Turn Cloudflare Access on or off for project hostnames from an administrator session.'
outline: deep
---

# Project Zero Trust {#operator-zero-trust}

Use your administrator session for these commands. See [Platform Management](./platform.md#operator-commands) for platform selection, previews, and confirmation.

Configure the installation-wide Cloudflare Access policy and project overrides:

```sh
void platform zero-trust status [--check]
void platform zero-trust requests [--page <n>] [--limit <n>]
printf '%s' "$ACCESS_API_TOKEN" | void platform zero-trust configure \
  --identity-providers <id[,id...]> \
  --policies <id[,id...]> \
  [--existing-projects <protected|public>] \
  [--protect-new-projects | --public-new-projects] \
  [--public-approval <admin|project>] \
  --token-stdin \
  --yes
void platform zero-trust reconcile
void platform zero-trust disable

void platform zero-trust project-status <project-id>
void platform zero-trust project-protect <project-id>
void platform zero-trust project-public <project-id>
void platform zero-trust project-reconcile <project-id>
```

New installations configure app access in `void platform install`. Use these
commands to inspect or change it later. To configure or renew public-only rules
for a Default-Deny account, omit identity policies and use `--public-apps`:

```sh
printf '%s' "$ACCESS_API_TOKEN" | void platform zero-trust configure \
  --public-apps --token-stdin --yes
```

Add `--existing-projects public` when enabling from a disabled configuration.
Public-only rules cannot be combined with protected project choices. To switch an
already protected configuration to public-only rules, first disable it; Access may
block traffic during that transition in a Default-Deny account.

When [scan before public](./platform-security.md#public-gate) is on, `project-public` reports a pending request. The project stays protected while the scan runs. Use `void platform security bypass` for an eligible request. To disable Zero Trust or switch to public-only configuration, turn off the scan requirement first with `void platform security public-gate off`.

Mutations support `--plan`, `--yes`, and `--timeout`; use `--plan` instead of
`--yes` to inspect this change without applying it. The Access management token
is accepted only on standard input. Zero Trust uses the Cloudflare account that
hosts the platform. `--protect-new-projects` protects new projects and `--public-new-projects` makes
them public. Omit both to keep the saved choice; the first configuration protects
new projects. A platform older than the CLI needs one of them, and `configure`
says so before changing anything; `--public-apps` always makes new projects public. `--public-approval admin` lets only installation administrators make
a protected project public; a project owner or administrator opens a request
instead. `status` counts the requests waiting for approval, and `requests` lists them a
page at a time, oldest first (`--limit` defaults to 20, up to 100). Approve one with
`project-public` or reject it with `project-protect`. Omit `--public-approval` to
keep the saved choice; the first configuration uses `admin`. A platform older than
the CLI cannot save it, so `configure` stops before changing anything and asks you
to run `void platform upgrade` first. See
[Approve Public Projects](../../guide/platform/administration/zero-trust.md#approve-public-projects). `--existing-projects` is required when you enable Zero Trust and
rejected once it is enabled; later configuration changes keep each project's
protection. `status` reports saved state; `--check` also compares it with
Cloudflare Access. Large changes run in steps: `configure`, `reconcile`, and
`disable` can return while status is still `configuring` or `disabling`. Void
continues the change within a few minutes; run `void platform zero-trust reconcile`
to continue it right away. Protected projects support up to 100 custom domains.

The token needs **Access: Apps and Policies Write** plus **Access:
Organizations, Identity Providers, and Groups Read**, scoped to the platform's
Cloudflare account. Select at least one Allow policy that matches people by
identity; Void rejects Bypass and Service Auth policies and rules that allow
Everyone or any service token. See [Project Zero Trust](../../guide/platform/administration/zero-trust.md)
for requirements and recovery.
