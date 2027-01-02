---
description: 'Require Cloudflare Access sign-in on project hostnames, including custom domains, before visitors reach an app.'
outline: deep
---

# Project Zero Trust

Project Zero Trust puts Cloudflare Access in front of the hostnames of projects deployed to your platform, including custom domains. Visitors sign in with one of your identity providers before they reach a protected project. Each project can still be made public.

This is separate from the Access login and protection for the platform API. Projects deployed directly to Cloudflare are not affected.

Choose app access during `void platform install`, or configure it later using this page. The installer reuses the platform policy or helps you select separate company rules, and finishes setup before opening traffic.

If you choose public apps in an account with Default-Deny, Void manages scoped
public rules instead. New projects and custom domains remain public automatically.
Keep these rules enabled while Default-Deny is on; removing them can block traffic.
Public-only installations need no identity providers or company policies until you
choose to protect apps. To renew their token in Admin, leave the policy fields blank.

## Requirements

- A Cloudflare Zero Trust organization in the account that hosts the platform, with the identity providers and reusable Access policies you want to use. Select at least one Allow policy that matches people by identity. Void rejects Bypass and Service Auth policies, and rules that allow Everyone or any service token.
- A Cloudflare API token for that account with **Access: Apps and Policies Write** and **Access: Organizations, Identity Providers, and Groups Read**. Void keeps it separate from the platform runtime token, stores it encrypted, and never shows it again.
- Free Access applications in the account. Cloudflare's default limit is 500 per account. Count the applications you already manage outside Void, then add the ones Void needs, as described in [Access Applications Void Creates](#access-applications-void-creates).
- Platform API, proxy, and email gateway hostnames outside the project application domain. Configuration is rejected when project protection would cover one of them. Any other hostname under the project application domain also asks for sign-in, except `/health` on `void-platform-health.<your domain>`. Void keeps these open for its health checks and answers them itself, never from a project. New projects cannot use that name. A project that already uses it keeps its other paths, protected or public like any other project, but cannot serve paths that start with `/health`.

## Enable Zero Trust

Open **Zero Trust** in the administrator UI, or use the operator CLI:

```sh
printf '%s' "$ACCESS_API_TOKEN" | void platform zero-trust configure \
  --identity-providers <id[,id...]> \
  --policies <id[,id...]> \
  --existing-projects public \
  --protect-new-projects \
  --public-approval admin \
  --token-stdin \
  --yes
```

- `--existing-projects protected|public` decides what happens to the projects that already exist. It is required when you enable Zero Trust.
- `--protect-new-projects` protects projects created from now on, and `--public-new-projects` makes them public. Omit both to keep the saved choice. The first configuration protects new projects. Before this change, a rerun without `--protect-new-projects` made new projects public again; now it keeps them protected.
- `--public-approval admin|project` decides who can make a protected project public. See [Approve Public Projects](#approve-public-projects). Omit it to keep the saved choice. The first configuration uses `admin`.
- Use `--plan` instead of `--yes` to check the change without applying it.

To change the identity providers, policies, token, new-project default, or public approval later, run the same command without `--existing-projects`. Existing projects keep their protection; use the project overrides below to change one project.

## Check Status

```sh
void platform zero-trust status
void platform zero-trust status --check
```

`status` shows the saved settings, the current operation, how many projects are protected, public, or waiting, and how many public requests wait for your approval. `--check` also compares the settings with Cloudflare Access and recommends settings for an installation where anyone can publish: `--protect-new-projects` and `--public-approval admin`. In the administrator UI, use **Check with Cloudflare**.

## Project Overrides

Project owners and project administrators can protect a project or make it public. Readers can see its state.

```sh
void project zero-trust status
void project zero-trust protect
void project zero-trust public
void project zero-trust reconcile
```

`status` also tells you whether protection can be changed right now. Making a project public does not change the default for new projects.

Before making a project public, check that the people Access signed in can get back in. If the app has no auth of its own, they have no password. See [When a project becomes public](/guide/auth#when-a-project-becomes-public).

Installation administrators can do the same from the project page in the administrator UI or with `void platform zero-trust project-status|project-protect|project-public|project-reconcile <project-id>`.

Deploys and rollbacks wait until a project's protection change is finished. If one is refused, run `void project zero-trust status` to see why; the owner or a project administrator can run `void project zero-trust reconcile` before you try again. A protected project can have up to 100 custom domains.

A project with [`routing.subdomains`](../../edge/subdomains.md) also answers names one level below its own, with the same protection. When you protect it, they ask for a sign-in before its own address does. When you make it public, they close for a moment and then open. In a protected project they use one of the 100 places, so it can have up to 99 custom domains.

### Managed OAuth {#managed-oauth}

A browser can follow the Access login redirect, but an MCP client or CLI cannot. To let those clients sign in, the owner or a project administrator turns on Cloudflare Access [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/):

```sh
void project zero-trust enable-oauth
void project zero-trust disable-oauth
```

Only a protected project can turn it on. Making the project public turns it off once the change is approved, and protecting it again leaves it off. Both changes are recorded in the project's audit log.

- The project gets its own Access application, with the platform's identity providers and policies, covering its `<slug>.<your domain>`, `workers.dev` testing URL and managed custom domains. It can have up to 98 custom domains, or 97 with `routing.subdomains`, and the `void-platform-health` project cannot use it.
- Clients on localhost or loopback redirect URIs can register. Their tokens last 15 minutes and refresh for 14 days.
- A client without a token gets a 401 that starts the OAuth flow, instead of a sign-in page. Cloudflare Access answers `/.well-known/oauth-authorization-server` on these hostnames, so don't turn it on for an app that serves its own OAuth metadata.
- The app receives the same identity headers, but `Void-Access-Audience` changes to the project application's AUD. Apps that use the [`cloudflareAccess()` plugin](/guide/auth#cloudflare-access) must set `audience` to it instead of the shared and custom domain AUDs.

Deploys wait while the switch is in progress. Installation administrators have no separate command for it. While any project uses Managed OAuth, or is still turning it off, Void refuses a [rollback](../installation/maintenance.md#upgrade-the-platform) to a runtime from before it.

## Approve Public Projects

With public approval set to `admin`, only installation administrators can make a protected project public. When a project owner or project administrator runs `void project zero-trust public`, Void saves a public request and the project stays protected. Use this on installations where anyone in your company can sign in and publish.

Requests waiting for you are listed under **Public requests** on the **Zero Trust** page, oldest first, 20 to a page. From the CLI, list them with `void platform zero-trust requests`, adding `--page` and `--limit` (up to 100) to see the rest:

```sh
void platform zero-trust requests --page 2
```

- **Approve** makes the project public. From the CLI, run `void platform zero-trust project-public <project-id>`.
- **Reject** cancels the request and keeps the project protected. From the CLI, run `void platform zero-trust project-protect <project-id>`.

Making a project public yourself, from its project page or with `project-public`, needs no request. With [scan before public](#scan-before-public) also on, a request waits for a clean scan and your approval, in either order. Only installation administrators can then bypass the scan, resolve an urgent finding as false-positive or accepted-risk, or lower its severity. Project owners and administrators can still resolve a finding as fixed, because the fix must pass a scan before the project goes public.

Installations created before this setting keep `project`, so project owners and administrators make projects public themselves. To require approval, check **Only platform administrators can make a project public** under **Configure** on the **Zero Trust** page, or configure again with `--public-approval admin`. If you turn approval off, requests still waiting are canceled within an hour and their projects stay protected; their owners can ask again. Public-only configurations make every project public, so they cannot require approval.

## Scan Before Public

With [scan before a project goes public](./security-audits.md#scan-before-public) enabled, `void project zero-trust public` opens a request. The app stays protected while Void scans its live deployment. It can go public after a scan finds no urgent issues, or after an authorized bypass. Your team can keep deploying while the request is open.

While it is on, `void platform zero-trust disable` and public-only configuration are refused. Turn the gate off first with `void platform security public-gate off`. In the administrator UI, **Disable** and the public-only option are unavailable, and **Make project public** says that the project stays protected until the scan passes.

## Disable Zero Trust

```sh
void platform zero-trust disable
```

This removes the Access applications Void created and makes all projects public. On large installations it runs in steps; run it again, or check `void platform zero-trust status`, until Zero Trust shows as disabled with no operation running.

Disable Zero Trust and wait for its applications to be removed before [uninstalling the platform](/guide/platform/installation/uninstall). If project deletion stopped partway, retry `void project delete` for that project.

## How Protection Works

Cloudflare Access handles sign-in and applies your policies. Void also verifies the token before serving a protected project. Public projects allow visitors without sign-in.

### What Visitors See

A protected project asks visitors to sign in with one of the identity providers you selected. If you selected exactly one, visitors go straight to it. Otherwise, they pick one of the selected providers. A sign-in lasts 12 hours. After that, Access asks again.

Protection follows the project to every hostname it answers on:

| Hostname                                                                             | Protected project | Public project |
| ------------------------------------------------------------------------------------ | ----------------- | -------------- |
| `<slug>.<your domain>`                                                               | Sign-in required  | Open to anyone |
| The project's `workers.dev` testing URL                                              | Sign-in required  | Open to anyone |
| Custom domains, such as `app.example.com`                                            | Sign-in required  | Open to anyone |
| `<name>.<slug>.<your domain>`, with [`routing.subdomains`](../../edge/subdomains.md) | Sign-in required  | Open to anyone |

On a public project, the app's own sign-in applies. On a protected one, apps that use Void auth with no `auth.ts` or `auth.providers` sign in the visitor Access verified. Apps with auth of their own keep it either way.

Void only covers the `workers.dev` testing URLs of this installation. Other Workers in the account are not affected. On an installation without a domain, the `workers.dev` testing URL is the only project URL, and the shared project application covers only those URLs.

#### The 403 Page

A request without a valid token receives `403 Cloudflare Access authentication required`. Page requests show an HTML error; API and asset requests receive plain text. These responses are never cached.

Visitors who went through the sign-in page normally never see it. They can see it:

- for a short time while the project is switching between protected and public;
- while a Zero Trust change is still being applied to the project;
- when a Void-managed Access application was deleted, or its hostnames were changed, in the Cloudflare dashboard. See [Editing Applications in the Dashboard](#editing-applications-in-the-dashboard).

#### Every Path Is Covered

Protection applies to the whole hostname. There are no path exceptions. `/api/*` routes, static files, hashed assets, `robots.txt`, `favicon.ico`, server-sent events, and WebSockets all require a signed-in visitor.

#### Webhooks and Other Non-Browser Clients

Project protection requires a person’s identity. Webhooks, CI jobs, uptime checks, and unauthenticated `curl` calls receive the sign-in page or a 403, or a 401 with [Managed OAuth](#managed-oauth).

If a project must accept such requests:

- make the project public with `void project zero-trust public` and check callers in your own code, or
- move the endpoints that machines call into a separate project, and make only that project public.

#### Calls From Other Void Apps

When the caller is another Void app on the same platform, such as a dashboard that reads another project’s data or a cron that posts a change signal, keep both projects protected and use [`callApp()`](../../calling-another-app.md) instead. The call goes from Worker to Worker without passing Access, the called project lists who may call it, and a call made while a person uses the caller carries that person’s verified identity.

To let machines or webhooks in while the project stays protected, put a small public app in front. It checks each request itself and passes it on with `callApp()`, or hands over a [WebSocket](../../calling-another-app.md#websockets).

### What Your App Receives

Void verifies the Access token before a protected project's code runs. It then removes the token from the request: the `Cf-Access-Jwt-Assertion` header holds a placeholder instead, and the `CF_Authorization` cookie and `Cf-Access-Token` header are gone. Your app's other cookies are passed on unchanged. The visitor's identity arrives in headers that only Void sets. Void deletes any copies a client sends, on every request to every project, public or protected. Clients that sign in with `cloudflared access` and its `Cf-Access-Token` header get the same identity.

| Header                 | Value                                                               |
| ---------------------- | ------------------------------------------------------------------- |
| `Void-Access-Email`    | The email address from the visitor's token                          |
| `Void-Access-Sub`      | The visitor's Access user ID (`sub` claim)                          |
| `Void-Access-Name`     | The `name` from the token, percent-encoded. Absent when it has none |
| `Void-Access-Project`  | The ID of the project Void verified the token for                   |
| `Void-Access-Audience` | The AUD tag of the Void-managed application that verified it        |

Read them with `getAccessIdentity()`. It returns the visitor's `email`, `sub` and `name`, without a further request:

```ts [routes/me.ts]
import { defineHandler, getAccessIdentity } from 'void';

export const GET = defineHandler((c) => {
  const visitor = getAccessIdentity(c.req.raw);
  if (!visitor) {
    return c.text('Not signed in', 401);
  }
  return c.json({ email: visitor.email, name: visitor.name ?? visitor.email });
});
```

- `name` is `null` when the token has no name. `sub` is `null` when it has no `sub`.
- `getAccessIdentity()` returns `null` when the request isn't behind Access: on a public project, on a custom domain with an Access application you manage yourself, outside a Void platform, and in code deployed before the platform set these headers. Treat `null` as signed out, and redeploy projects after upgrading the platform.
- The identity belongs to this project. `getAccessIdentity()` returns it only when `Void-Access-Project` matches the project the code is deployed to, so an identity verified on another project's hostname never counts.
- On the dev server, set `VOID_DEV_ACCESS_EMAIL` to the email `getAccessIdentity()` should return. `name` and `sub` are `null`. Production builds and the platform ignore it. It works in apps that use Void's routes; framework apps such as Astro don't get a dev identity yet.

Apps that use Void auth and have no `auth.ts` or `auth.providers` sign the visitor in automatically. See [Sign-in on a Void platform](/guide/auth#void-platform). Other apps can add [`cloudflareAccess()`](/guide/auth#cloudflare-access) to create users and sessions from the identity.

Access's cookie is `HttpOnly` on every application Void manages, so your app's scripts in the browser can't read it either.

#### Upgrading Apps That Verify the Token

An app that verifies `Cf-Access-Jwt-Assertion` itself receives the placeholder, so its check fails and it refuses visitors. Replace that check with `getAccessIdentity()`, or with `cloudflareAccess()` if the app uses Void auth. Rebuild apps that use `cloudflareAccess()` with `void` 1.16.0 or later: older builds verify the token themselves and sign every visitor out. Apps that only check whether the header is present keep treating the request as signed in.

### Access Applications Void Creates

Void creates and owns these self-hosted applications in your Zero Trust organization:

| Application                 | Covers                                                                                                                                                                                 | Policy                                                                   | Exists                                                                                                 |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| Shared project application  | `*.<your domain>` and this installation's `workers.dev` testing URLs                                                                                                                   | Your selected policies and identity providers                            | Once for protected-app configurations                                                                  |
| Public app management check | A reserved, unused dispatch check path                                                                                                                                                 | Deny Everyone; verifies management permissions without opening hostnames | Once, instead of the shared wildcard in public-only mode                                               |
| Public exception            | One public project's `<slug>.<your domain>` and `workers.dev` testing URL, and `*.<slug>.<your domain>` while its live deployment has [`routing.subdomains`](../../edge/subdomains.md) | A Bypass policy for Everyone, named `Void project is public`             | One for each public project                                                                            |
| Custom domain application   | All managed custom domains of one project, and `*.<slug>.<your domain>` for a protected project whose live deployment has [`routing.subdomains`](../../edge/subdomains.md)             | Company policies for protected projects; Bypass for public ones          | One for each project with managed custom domains, and each protected project with `routing.subdomains` |
| Managed OAuth application   | One protected project's hostnames, including its custom domains                                                                                                                        | Your selected policies and identity providers, with Managed OAuth        | One for each project with Managed OAuth, in place of its custom domain application                     |

Installations configured through the installer also manage public custom-domain
rules. Their custom-domain application changes policy when a project switches
between public and protected access.

By default, the shared application or public app management check also lists the
health hostname `void-platform-health.<your domain>`. A Cloudflare Access
[public path override](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/#make-specific-paths-public)
opens only `/health` on it.
On an installation without a domain, the health hostname is the dispatch
Worker's `workers.dev` hostname.

On an account with Default-Deny, the installer also creates one public
application for each API, proxy, and email gateway hostname of a platform without
Access protection. When Default-Deny covers dispatch, the installer creates a
dedicated application for its reserved hostname. Its public override opens
`/health` and its Deny policy covers the other paths. This keeps health checks
working after you disable project Zero Trust. Count these applications as well. See
[Default-Deny accounts](../installation/maintenance#default-deny).

The number of applications Void needs is:

```text
1 + public projects + projects with managed custom domains or Managed OAuth
  + other protected projects with routing.subdomains
```

The first application is the shared company policy or the public-app management check. For example, 40 projects with 10 public projects and 5 projects with managed custom domains need 1 + 10 + 5 = 16 applications. Void can inspect up to 20,000 Access applications in the account.

#### Upgrading From a Health-Check Exception

Earlier versions opened `/health` with a separate Access application whose name
ends in `-platform-health`. After you upgrade such a platform,
`void platform zero-trust status --check` reports `drifted: true` until you run:

```sh
void platform zero-trust reconcile
```

Void adds the override first, and deletes the old application only after
Cloudflare has saved the override. A health-check exception that the installer
created, named `void-<installation>-health-dispatch-…`, must remain in place
while Default-Deny covers dispatch. If you changed the covering Access policy after installing
Void, `void platform zero-trust disable` checks for an independent exception
and gives you the exact path to configure before retrying.

#### Recognizing Void's Applications

Run `void platform zero-trust status` for the shared application, or `void platform zero-trust project-status <project-id>` for a project's applications. These commands show their exact names and IDs.

### Editing Applications in the Dashboard

Manage Void’s applications through `void platform zero-trust configure` and the project commands. Editing or deleting them in Cloudflare can block access until you reconcile. Dashboard edits may be replaced the next time Void updates an application.

Turning off the `HttpOnly` cookie setting on one of Void's applications counts as drift. Reconcile turns it back on.

You can edit a selected reusable policy’s rules in Cloudflare. Changes affect every project using that policy. Keep an identity-based Allow policy without Everyone or service tokens, then check it with:

```sh
void platform zero-trust status --check
```

- `drifted: true`: run `void platform zero-trust reconcile`.
- `present: false`: check the token, application, identity providers, and policies, then reconcile.

This checks the shared application, including its `/health` override. For a public exception or custom-domain application, use the project's reconcile command.

#### The Access Cookie Uses SameSite=Lax {#same-site}

Void sets `SameSite` to `Lax` on every application that asks visitors to sign in: the shared one, those for custom domains of protected projects, and the one for the platform's API and dashboard. Any other value on the shared application counts as drift, including `Strict`, which Cloudflare warns can cause redirect loops.

Links to a protected app, requests between apps on the same domain and frames on it keep working. These don't:

- A protected app shown in a frame on another site.
- Requests from another site, such as a browser `fetch` with credentials, that rely on the visitor's sign-in.

Move the page that needs them to the same domain. From another Void app's server code, use [`callApp()`](../../calling-another-app.md).

On a protected platform installed before this setting, `void platform zero-trust status --check` reports `drifted: true` after the upgrade until you run:

```sh
void platform zero-trust reconcile
```

Reconcile covers the applications for projects. If the platform's API and dashboard are behind Access too, the upgrade names their application and where to change the setting in Cloudflare.

#### Repair Commands

| Command                                                   | Scope                                 | Who can run it                           |
| --------------------------------------------------------- | ------------------------------------- | ---------------------------------------- |
| `void platform zero-trust reconcile`                      | Platform and all projects             | Installation administrators              |
| `void platform zero-trust project-reconcile <project-id>` | One project                           | Installation administrators              |
| `void project zero-trust reconcile`                       | Linked project, or `--project <slug>` | Project owner and project administrators |

Project reconciliation requires platform status `ready`. Otherwise, reconcile the platform first.

If an application was renamed, restore its recorded name before reconciling. Remove duplicate copies yourself. Deleting the shared application temporarily blocks protected projects; removing its `/health` override can block upgrades and repair until you reconcile.

### What Happens During Changes

Protection changes can temporarily return a 403. If a step fails, a protected project stays protected or refuses visitors until the change finishes.

Protecting or making a project public usually finishes before the command returns. If it is still running or reports an error, inspect `void project zero-trust status`, fix the reported cause, and run `void project zero-trust reconcile`.

Platform-wide changes run in steps. During initial setup, custom domains and the names of `routing.subdomains` stay public until Void reaches their project. During disable, hostnames can become public at different times. Follow progress with `void platform zero-trust status`.

A new custom domain becomes reachable only after its project’s protection is ready.

### Caching

Requests carrying an Access token or identity bypass [ISR](/guide/edge/revalidation#cache-bypass) and the [static asset edge cache](/guide/edge/static-assets#non-hashed-assets). Protected pages render on each request, which can increase latency and request usage. Public projects keep their shared caches.

## Recovery

- **Status stays `configuring` or `disabling`.** Large changes run in steps. Scheduled maintenance continues them within a few minutes, or run `void platform zero-trust reconcile`.
- **Status shows an error.** Fix the cause shown, such as token permissions or the application limit, then run `void platform zero-trust reconcile`. Otherwise Void retries every hour.
- **One project shows an error.** The rest of the change still finishes. Void retries the project every hour, or its owner or a project administrator can run `void project zero-trust reconcile`. Until then, a project that was already protected stays protected, and a project being newly protected is never more open than before.
- **Adding a domain stays pending because of a project.** Void publishes the new domain only after every project is ready for it. Platform status shows an error that names the projects it could not update. Check each one with `void platform zero-trust project-status <project-id>`, fix the cause, then run `void platform zero-trust reconcile` or rerun the domain command. Void also retries every hour. Your `workers.dev` URLs keep working meanwhile.
- **A new project could not be set up.** Creating the project still succeeds with a warning. Void retries every hour, or run `void project zero-trust reconcile`.
- **The saved API token expired or was revoked.** Run `void platform zero-trust configure --token-stdin` with a replacement token and the same identity providers and policies. Omit `--existing-projects`. Void continues the unfinished change, including an unfinished disable. Finish it before changing other settings.
- **A selected identity provider or policy was deleted.** Run `void platform zero-trust disable` to stop the unfinished setup and remove its applications. This makes projects public. Then configure Zero Trust again with the new selections.
