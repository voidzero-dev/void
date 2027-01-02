---
description: 'Set up one platform where anyone in your company can sign in and publish internal apps, with company sign-in, protected apps and bounded quotas.'
outline: deep
---

# Let Every Employee Publish

A common setup is one platform for your company's internal apps, where any employee can sign in and deploy without asking. Apps are isolated from each other, but the defaults assume you trust everyone who can deploy: apps are public, and on a platform installed before the bounded `standard` plan, every account has unlimited quotas.

This page sets up a platform for Example Co, where only employees can join, apps stay behind company sign-in, and each account has a fixed budget. Run the commands as a platform administrator:

```sh
void platform auth login
```

Each step changes one setting and can be done on its own. Start with sign-in, so nobody outside the company can join while you finish the others.

## Only Employees Can Join {#company-sign-in}

Example Co signs in with Okta. Its OIDC login is called `company`, and only accounts in the `employees` group may join. Add the group to the login method:

```sh
void platform config auth configure company
void platform config auth enable company
```

Enter `employees` when asked for allowed groups. Use a group that your identity provider's administrators control, not one that people can join themselves. Enabling the change asks you to sign in once to test it.

Then let people who pass that login create accounts automatically. Save the signup rule in `company-signup.json`:

```json
{ "mode": "company", "connections": ["company"], "access": false }
```

```sh
void platform config auth admission --file company-signup.json --plan
void platform config auth admission --file company-signup.json --yes
```

An employee can now run `void connect <platform URL>`, sign in with Okta and deploy. Someone outside the group is refused before an account is created.

A company rule also accepts Google restricted to your Workspace domains, or Cloudflare Access protection in front of the platform. See [Giving People Access](./access.md#giving-people-access) for every option. Void refuses a rule that trusts GitHub, unrestricted Google or OIDC without a group, because anyone could then join.

The signup rule is checked when an account is created. When someone leaves the company, suspend their account:

```sh
void platform user suspend <user-id> --reason "Left Example Co"
```

## Keep Apps Behind Company Sign-In {#protect-new-projects}

Without [project Zero Trust](./zero-trust.md), every app is public on the internet. Turn it on and protect new projects, so an app is company-only until someone chooses otherwise:

```sh
printf '%s' "$ACCESS_API_TOKEN" | void platform zero-trust configure \
  --identity-providers <okta-idp-id> \
  --policies <employees-policy-id> \
  --existing-projects protected \
  --protect-new-projects \
  --public-approval admin \
  --token-stdin \
  --yes
```

A first configuration does both even without `--protect-new-projects` and `--public-approval admin`. An installation configured before keeps its saved choices, so pass both flags there. A later `configure`, for example to rotate the token, keeps both choices unless you pass a flag.

Check the result:

```sh
void platform zero-trust status --check
```

With `--public-approval admin`, only a platform administrator can make a project public. When the owner or a project administrator runs `void project zero-trust public`, the project stays protected and the request waits under **Public requests** on the **Zero Trust** page until a platform administrator approves or rejects it. See [Approve Public Projects](./zero-trust.md#approve-public-projects).

To have a scan check the live deployment as well, turn on [scan before a project goes public](./security-audits.md#scan-before-public):

```sh
void platform security public-gate on
```

The project then stays protected until a scan of its live deployment finds nothing urgent. An owner can bypass a scan with a reason, but never past an open urgent finding, and every bypass is recorded and sent to platform administrators. With `--public-approval admin`, only platform administrators can bypass, or resolve an urgent finding as false positive or accepted risk or lower its severity. Owners can still mark a finding fixed, and the next clean scan confirms it.

## Give Each Account a Budget {#bounded-plan}

A new platform gives new accounts the [`standard` plan](./plans.md#signup-default), which has the limits of `pro`. A platform that had accounts before `standard` existed keeps giving new accounts the `custom` plan, and every `custom` limit is unlimited. One account could use the platform's whole AI, Sandbox, Browser Run and build allowance.

To set your own budget, copy `standard` into an `employee` plan. If your catalog has no `standard` plan, [add it first](./plans.md#signup-default).

```sh
void platform config plans add employee --copy standard --name "Employee" --yes
```

Adjust any limit with a file. Omitted limits keep the `standard` values:

```json
{
  "limits": {
    "requestsPerMonth": 100000000,
    "aiNeuronsPerMonth": 500000,
    "sandboxMaxConcurrentInstances": 10,
    "concurrentBuilds": 3,
    "deploysPerDay": 3000
  }
}
```

```sh
void platform config plans set employee --file employee-plan.json --plan
void platform config plans set employee --file employee-plan.json --yes
```

Make it the default for new accounts, then move each existing account:

```sh
void platform config plans default employee --yes
void platform user plan <user-id> employee --yes
```

Changing the default does not move existing accounts. Give a team that needs more its own plan. See [Plans and Limits](./plans.md) for every limit.

## Hold Names Others Rely On {#hold-names}

Void [reserves names](./projects.md#reserved-project-names) such as `hr` and `payroll`. When you delete a project, Void [holds its name and email alias for 30 days](./projects.md#deleted-project-names). During that time, only the former owner or a platform administrator can claim either name.

To keep another name such as `handbook` beyond those 30 days, deploy a placeholder from an administrator account before the hold ends:

```sh
mkdir placeholder && echo 'Reserved' > placeholder/index.html
void deploy --project handbook --dir placeholder
```

Nobody else can create a project with that name while the placeholder exists. Names of five characters or fewer need a plan that allows short slugs. Every built-in plan except `free` does.

## Keep Mail to Verified Recipients {#email}

On a platform with [email](./email.md), keep the recipient policy at `verified`, so an app can mail only addresses its project has verified:

```sh
void platform email policy
void platform email policy-set verified
```

If one app has to email other people, [give that project its own policy](./email.md#project-recipient-policy) instead of changing the platform's.

An app sends from its own `<name>@<mail domain>` address, but it can choose any display name. Tell employees to check the address, not the name, before trusting a message.

## Use a Domain Only for Void Apps {#domain}

Apps on one application domain can set cookies that the other apps there receive. Use an application domain that serves only Void apps, and keep the platform API and dashboard on a different domain. See [Adding a Domain](../installation/domains.md#adding-a-domain).
