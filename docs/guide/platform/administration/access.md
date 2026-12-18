---
description: 'Sign in to the admin UI, create the first administrator, and control who can access the platform.'
outline: deep
---

# Sign-in and Access

## Signing In

For the browser admin UI, open `<API URL>/admin` and use the administrator login method selected during setup. You can do this before creating an app or connecting the CLI.

To create the first administrator in the Void browser installer, copy the one-time code and select **Open admin dashboard**. Enter the code and sign in through Cloudflare Access. For a CLI installation, follow the [instructions printed by the CLI](../installation/cli.md#finish-installation).

Connect to your platform's API URL, then sign in as an administrator:

```sh
void connect platform.example.com --no-login
void platform auth login
```

The first command saves the connection. The second opens your browser to sign in and saves an administrator session in your system keychain. Sessions last for one hour and are stored separately for each platform.

You can check which account is signed in at any time:

```sh
void platform auth status
```

This shows your account, the session's expiry, and the features available on the platform. To end the session, run `void platform auth logout`.

If the platform is protected by Cloudflare Access, `void connect <url>` handles
the company sign-in before Void login. Interactive Access authentication uses a
locally installed `cloudflared` and saves its short-lived credential in your
system keychain for that platform origin. You do not need to copy browser cookies.

For CI, use a [project deploy token](/guide/platform/installation/first-deployment#deploy-from-ci) alongside your Access credentials in origin-keyed `VOID_ACCESS_CREDENTIALS`. An Access service token does not authorize a Void deployment. See [CI deployment setup](/guide/platform/installation/first-deployment#deploy-from-ci) for the required origins and shape.

## Choosing a Platform

If you manage more than one platform, list your connections and choose a default:

```sh
void platform list
void platform use <connection-id>
```

You can also select a platform for a single command with `--connection`:

```sh
void platform user list --connection <connection-id>
```

Use an ID or URL from the connection list. Administrative commands use this selection even when you run them inside an app with a different deployment destination.

## Recovering Administrator Login

If no administrator can use the configured identity provider, the installation
owner can recover an existing administrator with Cloudflare management access,
direct database access, and the original encrypted recovery credentials:

```sh
void platform config auth recover company --installation <id> --file recovery.json
```

The file identifies the existing account, for example
`{"administratorUserId":"existing-admin-id"}`. Recovery opens a real login test
and asks you to confirm the exact identity before restoring access. It does not
create a new administrator. To use a replacement provider, include its nonsecret
`configuration` with a new connection ID and supply the secret through
`--client-secret-env <name>`. To rotate an existing provider's secret, keep its
connection ID and identity configuration.

For `--yes`, also pin `expectedIdentity` with the exact `issuer` and `subject` in
the file. A successful browser login is still required. Use `--plan` to preview
the affected administrator and connection before starting recovery.

Recovery refuses a replacement for a method that a company signup rule trusts if
the replacement drops the restriction the method had, such as the group of an
OIDC login. If you cannot keep the restriction, close signup in the same step by
adding
`"admission": {"mode": "restricted"}` to the file. After recovery, only invited
or allowlisted people can join until you change the signup rule. Recovery cannot
open signup.

## Giving People Access

Open **Settings** in the administrator UI, or run `void platform config auth`,
to add, test, enable, or disable login methods. Access protection and login
methods are separate settings. A provider test shows the authenticated account
before you explicitly link it or enable the configuration.

To change the company gate, use the computer with your installation records and recovery credentials. For a browser installation, [restore the downloaded files](../installation/maintenance.md#browser-installations) first.

```sh
void platform config auth protection show
void platform config auth protection enable --installation <id>
void platform config auth protection disable --installation <id>
```

Enabling offers application creation or connection to an existing application.
It checks every API, proxy, and configured dashboard origin and requires a company
user sign-in. Changing protection ends all current human sessions; sign in again
afterwards. Before removing a gate used for company signup, select another
verified company rule or restricted signup. Removing protection retains the
Cloudflare applications for deliberate cleanup. Disabling an Access login method
does not remove the gate.

In an account with [Access Default-Deny](../installation/maintenance.md#default-deny),
enabling protection removes the public Access applications Void created for the
API and proxy. Disabling protection in Void leaves the company Access application
in place. To make the API and proxy public again, prepare a Bypass policy for
Everyone in Cloudflare and schedule a brief interruption. Release one hostname
at a time from the company application, then immediately create a self-hosted
Access application for that hostname with the prepared policy. Cloudflare blocks
the hostname with error 1050 between those steps. Delete the company application
only when all its remaining destinations are ready to be released.

Users can add another enabled login to their existing account with
`void account link <connection-id>` or **Account** in the optional
dashboard. Sign in again first if prompted, then authenticate with the additional
provider and confirm the identity shown. Matching email addresses alone do not
link accounts.

In the admin dashboard, open **People → Access** to choose who can join, invite
people, and manage individual signup grants. Choose **Company-approved or
individually approved users** to create accounts automatically for people who
meet your configured company rules while still allowing explicit invitations
and allowlist grants. Company protection at the platform edge still applies
before anyone reaches a login page.

A company rule trusts a login method only when that method limits who can sign
in: Cloudflare Access protection, a Cloudflare Access login, Google restricted to
your Workspace domains, or an OIDC login with a required group. GitHub,
unrestricted Google and OIDC without a group cannot qualify. OIDC accepts any
HTTPS issuer, including public ones where anyone can create an account, so the
group is what limits it to your company. Use a group that your identity
provider's administrators control, not one people can join themselves. For
example, to trust a `company` OIDC login, require its `employees` group:

```sh
void platform config auth configure company
void platform config auth enable company
```

Enter `employees` when asked for allowed groups. Enabling the change asks you to
sign in once to test it.

Void refuses a company policy that trusts an unrestricted method, unless the
policy also admits everyone approved by Access protection, whatever login they
use. If your platform saved such a policy before this check existed, people who
already have accounts keep signing in through that method. New accounts through
it are refused unless you invited or allowlisted them, or Access company signup
admits them. **People → Access** shows a notice naming the method, with a link
to its settings where you add the group.

Void checks such a policy again only when admission changes: when you save a
different signup rule, or when a method the rule trusts loses its group or
Workspace domains. Upgrades, renewing a setup code, recovery and other changes
keep working. To fix the policy, add a group as shown above, or save a signup
rule that no longer trusts that method.

With invited/allowlisted signup selected, let a teammate join with GitHub by adding their login to the allowlist:

```sh
void platform signup allow github teammate
```

Void shows the change and asks you to confirm it. The teammate can then run `void connect` with the platform's URL and sign in.

You can allow an email address or a whole email domain in the same way:

```sh
void platform signup allow email teammate@example.com
void platform signup allow email '*@example.com'
```

Email patterns apply across the platform's sign-in providers. Quote a domain pattern so your shell passes the `*` to Void.

For an OIDC login without a verified email, allow the identity by its login connection and stable provider subject instead:

```sh
void platform signup allow identity company-sso 'Employee-42'
```

Use the connection ID shown by `void platform config auth list` and the exact subject reported by your identity provider. The match is case-sensitive and does not infer an email address or link another account. Any domain or group restrictions configured for that login method still apply, and the account joins as an ordinary user. Remove the grant with `void platform signup disallow identity company-sso 'Employee-42'`.

To invite someone else by email, use:

```sh
void platform invitation send alex@example.org
```

An invitation grants signup access for that exact email address. The person must
sign in with a login method that supplies the same verified email address.
When platform email delivery is configured, Void also sends connection
instructions. If delivery is unavailable or fails, the grant still works:
share the platform's `/invite` page or `void connect '<platform URL>'` command
with the person yourself. The admin dashboard shows the delivery outcome
separately from the invitation's pending, accepted, or revoked status.

Inspect the current access settings and invitations with:

```sh
void platform signup show
void platform invitation list
```

Invitation history remains available after an involved account is removed. The stored actor ID
remains visible when that account's login no longer exists.

`void platform signup open` allows anyone to sign up. Everyone who signs up can deploy apps on your application domain, so check how those apps [share cookies](/guide/platform/installation/domains#adding-a-domain) before opening signup. Use `void platform signup restrict` to require an allowlist match again.

### Removing someone's access

With invited/allowlisted or company signup, the same rules decide who keeps
access, not just who can join. Void checks the account again each time someone
signs in, through whichever login they use. The account keeps signing in while
anything still admits it:

| What admits the account   | What it matches                                                                                                  |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Email entry or invitation | The email saved on the account                                                                                   |
| GitHub entry              | The account’s GitHub username, or that of any GitHub login linked to it                                          |
| Identity entry            | Any login linked to the account                                                                                  |
| Company login             | A linked login of a method the policy trusts, while it passes that method’s required groups or Workspace domains |
| Access company signup     | Every account, while Access protection is on                                                                     |

So someone approved by GitHub username keeps access when they sign in through a
linked Google login. A GitHub login linked before this release has no saved
username until it is next used.

A GitHub username can be renamed and then registered by someone else, so every `void platform upgrade` replaces each username entry, including ones added since the last upgrade, with an identity entry for the GitHub account that holds it. `void platform status --check` lists entries it could not convert. To convert one yourself, look up the account ID with `gh api users/<login> --jq .id`, then run `void platform signup allow identity github <id>` and `void platform signup disallow github <login>`.

A company login vouches only for the sign-in it carries. If the account has no
other grant, signing in through another login is refused with a prompt to use
the company login, and nothing is revoked. Someone who leaves the required
groups is refused at their next sign-in through the company login. When nothing
admits the account any more, Void refuses the login and ends all of the account's sessions, including CLI
logins and connected-app access. Project deploy tokens the account created are
revoked too.

Before you save a policy change or remove a grant that would refuse existing
accounts, the Access page names them and asks you to confirm. If the affected
accounts change before you save, Void asks you to review the updated list. The
`void platform signup restrict`, `disallow` and `config auth admission` previews
list them too. Accounts the saved rules already refuse, such as ones that joined
while signup was open, stay listed at the top of the Access page and in
`void platform signup show` until a grant admits them or they are removed.
Accounts linked to a trusted company login aren't listed, because only their
next sign-in shows whether they are still in its required groups.

The check runs when the person signs in, so sessions they already have keep
working until they sign in again or the sessions expire. To end them right
away, sign the user out everywhere with
[`void platform user sign-out <id>`](../../../reference/cli/platform-users.md) or
**Sessions** on their page in the admin dashboard. Signing out leaves the
project deploy tokens they created working. To cut someone off completely,
[suspend the account](../../../reference/cli/platform-users.md), which also
refuses those tokens, or have a project owner revoke each token with
[`void project token revoke`](../../../reference/cli/project.md).
Administrators are not checked again. Change an administrator's role in
**People** first.

### Session length

Login sessions on new installations last 7 days. A GitHub-only installation
gets the same 7 days once you initialize its authentication settings with
`void platform config auth initialize`. An installation that already had
authentication settings keeps its stored length, which is 30 days unless you
changed it. Change it with:

```sh
void platform config auth session --lifetime 12h
```

The lifetime is from 5 minutes to 30 days and applies to sessions started after
the change. Users can end all of their own sessions with
`void account logout --everywhere`, or **Sign out everywhere** under
**Account** in the optional dashboard.

### Token format {#token-format}

Platform tokens are random values, not signed data. A sign-in token starts with
`void_s_` and a [project token](../../../reference/cli/project.md#void-project-token-create-list-renew-revoke)
with `void_p_`, each followed by 43 base64url characters. The prefixes let
secret scanners recognize a leaked token. The platform stores only a SHA-256
hash of each token, so a copy of the database can't be used to sign in.

Logging out ends the session on the platform, not just the copy on your machine:
`void account logout`, **Log out** in the admin dashboard and **Logout** in the
optional dashboard all revoke it. Revoke a leaked project token with
`void project token revoke`.

Upgrading to the first release with these tokens signs everyone out once; see
[Upgrade the platform](../installation/maintenance.md#opaque-tokens).

## Connected apps

Register separate applications as OAuth clients through [Connected apps](./connected-apps.md). Users connect their identity and approve each publish on Void.
