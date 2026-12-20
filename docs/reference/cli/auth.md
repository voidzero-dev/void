---
description: 'Connect the CLI to Cloudflare or a Void platform, and sign in to the account that receives deploys.'
outline: deep
---

# Connections and Authentication {#connect}

```sh
void connect
void connect platform.example.com
void connect --platform cloudflare
void connect --platform void
```

Connect a project to its deployment destination. With no arguments, choose Cloudflare or a Void platform interactively. A URL selects a Void platform directly. `--platform void` offers saved platforms and an option to enter another URL.

You can use a hostname: `void connect platform.example.com` connects over HTTPS. Loopback hosts (`localhost`, `127.0.0.1`, and `[::1]`) default to HTTP, so use `void connect localhost:8787` for a local platform. This also works in the interactive prompt. Include a scheme to override the default, for example `void connect https://localhost:8787`.

For Cloudflare, Void signs in through the browser when needed, selects an accessible account, and saves `cloudflare.account_id` in `void.config.ts` or resolved state in `void.lock.json`. It shares this setup with `void init`. An existing account selection is preserved; conflicting or inaccessible account settings must be resolved before continuing.

For a Void platform, Void checks the connection and signs you in through your browser when needed. It saves credentials in your system keychain separately for each platform.

The deployment preference is saved in `.void/project.json`. Connecting to another Void platform preserves an existing project link; the CLI explains when that link or an environment override still selects a different destination. Use `void project link` to explicitly choose a project. Cloudflare selection also retains existing Void project metadata so you can switch back later.

In a non-interactive shell, supply a URL or explicit target. Cloudflare requires usable credentials and an unambiguous account (`CLOUDFLARE_ACCOUNT_ID` when needed). For a Void platform, provide `VOID_TOKEN` with a matching `VOID_API_URL`, or reuse a valid origin-scoped keychain session. Use `void connect <url> --no-login` to save the verified connection without authenticating; this option is only available for Void platforms.

## Authentication {#authentication}

`void auth login`, `void auth status`, and `void auth logout` use the destination
saved for the current project by `void init` or `void connect`. If no destination
is saved, interactive commands let you choose Cloudflare or a connected Void
platform. In a non-interactive shell, pass `--platform cloudflare|void` or use
the explicit `void cloudflare` and `void account` commands. Choosing a destination
for authentication does not change the project's deploy target.

## Void platform account {#void-platform-account}

### `void account login` {#void-account-login}

Browser login through one of the platform's currently enabled methods. The token is saved in the operating-system keychain, scoped to the platform origin. Login checks the keychain before it opens the browser, and fails when no keychain is available instead of writing the token to a plaintext file. Headless environments use `VOID_TOKEN` from their secret manager.

Connect to a platform with `void connect <url>` before logging in. If an older project link has no platform URL, connect and run `void project link` to select its project again.

Set `VOID_API_URL` alongside `VOID_TOKEN` to identify the platform that issued it.
Both the URL and token are required for environment-based authentication, and the
URL must already be connected. In a fresh CI environment, run
`void connect "$VOID_API_URL" --no-login` before deploying. To use a platform's
saved login instead, unset `VOID_TOKEN`.

This is optional if you already completed auth during `void connect` or the interactive `void init` flow.

#### When a platform refuses the login {#refused-login}

If a platform refuses you after you sign in with GitHub or another provider, the browser and the terminal both show the reason, and the command exits with an error. For example, `This identity is not approved to join the platform.` means an administrator must [give your account access](/guide/platform/administration/access#giving-people-access) before you run the command again. This applies to every command that signs in through the browser, including `void connect` and `void deploy`.

The command can keep waiting while only the browser shows the reason. This happens when the login fails before it reaches the provider, or when the CLI or the platform is an older version. Press Ctrl+C to stop it, or it times out after five minutes.

#### When the keychain is locked or missing {#locked-keychain}

Commands that need your saved login, such as `void deploy`, `void account whoami`, and `void account login`, stop with a keychain error when the system keychain is locked or unavailable. They don't treat you as signed out. A token that an older CLI version saved in its config file still works. Unlock the keychain and run the command again. In a headless environment, set `VOID_TOKEN` and `VOID_API_URL` instead to skip the saved Void login. If the platform is behind Cloudflare Access, its Access login is still read from the keychain.

`vite dev` and `vite build` print the same error as a warning and continue as if you were signed out. `void init` warns and finishes without linking the project; run `void project link` once the keychain is available. Database commands in a project that isn't linked don't read the keychain, and `void db status` in a linked project warns and shows local status only.

### `void account link [connection-id]` {#void-account-link-connection-id}

Link another enabled login method to your current account. Sign in again if your
session is no longer recent, complete the additional provider's browser login,
and confirm the displayed identity. With no connection ID, choose an enabled
method interactively. The optional dashboard exposes the same flow in **Account**.

### `void account logout` {#void-account-logout}

Ends your session on the platform, then removes the saved token from this
machine. If the platform can't be reached, logout still removes the token and
warns that the platform may accept it until it expires. Says you're not logged
in when there is no saved token. With `--everywhere`, it first ends every
session of your account on the platform: other browsers, CLI logins and
connected apps. Project deploy tokens keep working. The
optional dashboard has the same action, **Sign out everywhere**, under **Account**. If the keychain is locked or unavailable, logout still removes a token that an older CLI version saved in its config file, then fails with the keychain error because the keychain couldn't be checked. Unlock the keychain and run it again.

### `void account whoami` {#void-account-whoami}

Prints your current login.

### `void account token` {#void-account-token}

Copies your human auth token to the system clipboard with `pbcopy` on macOS,
`clip` on Windows, or `xclip` or `wl-copy` on Linux. Without one of these, it
warns that the token wasn't copied. It is intended for
interactive troubleshooting and remains subject to login-method revocation. Do
not combine it with a Cloudflare Access service token for CI; machine Access
proof cannot turn a human Void token into an automation identity. Create a
project-scoped credential with `void project token create` instead.

## Cloudflare authentication {#cloudflare-authentication}

Use Void's Cloudflare commands to sign in and manage credentials. No separate Cloudflare CLI is needed. Browser credentials are encrypted and protected by your system keychain. Void keeps them in the same place as the `cf` CLI, so signing in with either one signs in both, and `cf` profiles work in Void. Set `CLOUDFLARE_AUTH_USE_KEYRING=false` to keep them in a plaintext file instead.

- `void cloudflare login` — sign in through your browser or switch Cloudflare users.
- `void cloudflare status` — show your identity, credential source, `cf` profile, accessible accounts, and deployment account.
- `void cloudflare logout` — sign out of the local browser session.

Interactive `void connect --platform cloudflare`, `void init`, and `void deploy --platform cloudflare` invoke the same login flow automatically when necessary. Non-interactive CI must set `CLOUDFLARE_API_TOKEN`.

Signing in changes the browser session, not `account_id` in the project configuration. Check `void cloudflare status` after switching users; if the new user cannot access the pinned account, resolve the project target separately before deploying.

When the project folder is bound to a `cf` profile, or `CLOUDFLARE_AUTH_PROFILE` is set, `void cloudflare login` and `logout` act on that profile instead of the default one, and deploys use the same profile. Logout revokes and removes the profile's saved sign-in but keeps the profile bound to the folder, so the next login signs in to it again. Run these commands from the project folder; `void cloudflare status` shows which profile is in use.

A global API key pair or an API token in the environment takes precedence over browser credentials, and the key pair wins when both are set. Explicit browser login stops with the names of these overrides; remove them from that shell before signing in. `status` reports the active credential source, and `logout` warns if environment credentials remain active. Explicit browser login requires an interactive terminal; automatic deployment checks continue to reuse valid sessions.

Void sends Cloudflare API requests the way the `cf` CLI does, with the same `User-Agent` and request headers. Behind a gateway or proxy that needs extra headers, set `CLOUDFLARE_API_HEADERS` to a JSON object of header names and string values, such as `{"CF-Access-Client-Id":"…","CF-Access-Client-Secret":"…"}`. Void adds them to every Cloudflare API request and stops with an error when the value isn't a valid JSON object, or when it sets a header the request owns, such as `Content-Type` or `Host`. A `void logs` tail stream doesn't receive them: its URL authorizes it. `HTTPS_PROXY` and `HTTP_PROXY` apply to sign-in, token refresh, status and deploys.
