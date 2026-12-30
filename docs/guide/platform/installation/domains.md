---
description: 'Add an application domain to an installed platform, including its DNS, routing, and HTTPS certificate.'
outline: deep
---

# Domains and Resources

## Adding a Domain

In the Void browser installer, choose **Existing zone** to use an active Cloudflare zone during setup. If you started with `workers.dev`, [restore your installation records](./maintenance.md#browser-installations) before using the CLI to add a domain.

To give deployed apps addresses such as `my-app.example.app`, choose an application domain. If Void needs to create the zone or DNS records, have your [management token](./credentials.md#runtime-token-permissions) ready.

Preview the DNS and routing changes, then apply them. Select the installation when prompted.

```sh
void platform domain set example.app --plan
void platform domain set example.app
```

Once the zone exists, the installed platform’s runtime token needs **Cache Purge: Purge** on it. Void checks that permission through the running platform.

Void verifies HTTPS and project protection before publishing the new app URLs. If nameservers, certificates or Zero Trust are still pending, follow the printed instructions and rerun the command. The existing `workers.dev` URLs keep working. Developers can keep their saved connections and login callbacks because the platform API URL stays the same.

Use `--installation <id>` to select an installation explicitly, `--zone example.com` for an app domain such as `apps.example.com`, or `--dedicated-zone` for catch-all routing on a dedicated zone. Nested domains still need the wildcard certificate described below. This command adds the first domain; replacing an existing application domain is not currently supported. It uses the installed runtime and does not require `--runtime` or an app redeploy.

Choose an application domain whose wildcard leaves existing Worker Custom Domains reachable. Existing more-specific routes covering all requests can preserve those hostnames. If Void reports a conflict, choose another application domain; for a new installation, you can start with `void platform install --workers-dev` and add a suitable domain later.

Browser login sessions are specific to each origin. Apps using their own OAuth providers may need to register their new callback URLs. Void's built-in auth uses the request origin automatically unless the app overrides that configuration.

Apps on one application domain can set cookies that the other apps there receive. With a nested domain such as `apps.example.com`, apps can also set cookies for `example.com` and its other subdomains. Apps on `workers.dev` testing URLs can set cookies that every Worker on your account's `workers.dev` subdomain receives. If people outside your team can deploy, use a domain that serves only Void apps.

Keep the platform API and dashboard off the domain your apps share. Void's own sign-in cookies use the `__Host-` prefix, so an app can't set them or sign visitors in to another account. After the upgrade that added the prefix, people sign in to the user dashboard once more. But an app can still set other cookies the platform receives, and browsers treat the platform and the apps as one site. Install, upgrade and `domain set` plans warn when the API or dashboard is on the application zone, or, while apps have `workers.dev` URLs, on your account's `workers.dev` subdomain. A platform that serves thousands of independent developers can also apply to list its application domain on the [Public Suffix List](https://github.com/publicsuffix/list/wiki/Guidelines).

### What Changes in Testing Mode?

In testing mode, each app gets a `workers.dev` URL. These URLs continue working after you add a domain; new apps then use the domain.

Testing URLs support WebSockets, SSE, and shared ISR storage, but skip the extra edge response cache. Deleting an app deletes its forwarding Worker, and `void platform uninstall --purge-resources` deletes any that remain. Platform disablement and project suspension still block their traffic.

## Other Domain Options

::: details Custom API hostname

Pass `--control-plane-domain platform.example.net` during installation. The hostname must belong to a zone the selected account and management token can manage. Omitting it keeps the API on `workers.dev`.

To move an existing workers.dev API to its first custom hostname:

1. In Cloudflare, attach the hostname as a **Custom Domain** on the installed API Worker. Open `https://platform.example.net/.well-known/void-platform` and check the installation ID.
2. Register `https://platform.example.net/auth/callback` with each login provider. If your platform uses Cloudflare Access, its policies must cover the new API origin.
3. Run `void platform upgrade <installation-id> --control-plane-domain platform.example.net --plan`, then run the same command without `--plan`.
4. Open `https://platform.example.net/admin/` and sign in. Developers can switch with `void connect platform.example.net`. Login sessions and CLI credentials are scoped to the origin.

:::

### Using a Nested Application Domain

::: details Use apps.example.com within an existing company zone

An app at `my-app.apps.example.com` needs a certificate for `*.apps.example.com`. Universal SSL for `example.com` only covers first-level hostnames. Configure an active wildcard certificate with [Advanced Certificate Manager](https://developers.cloudflare.com/ssl/edge-certificates/advanced-certificate-manager/), a paid add-on, or use an existing custom wildcard certificate before installation:

```sh
void platform install --application-domain apps.example.com --zone example.com --plan
```

The management token needs **SSL and Certificates: Read** (or Edit) on that zone for the certificate check. Void does not order certificates or enable paid products automatically. Leave `--dedicated-zone` off: that flag is only for installations whose application domain is the entire zone and adds catch-all routes for otherwise unmatched traffic.

:::

## Project Custom Domains

Projects can serve their own domains, such as `shop.example.com`, through [Cloudflare for SaaS](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/). If your platform only has a `workers.dev` address, [add a domain](#adding-a-domain) first.

A platform administrator does these steps once, in this order. `example.app` stands for your application domain. If your application domain is `apps.example.com`, the zone is `example.com`.

1. **Add two permissions to the platform's runtime token**, both on the zone: **SSL and Certificates: Edit** and **Workers Routes: Edit**. Edit the existing token in Cloudflare. You don't need to create a new one. A platform installed with `--dedicated-zone` doesn't need Workers Routes.
2. **Turn on Cloudflare for SaaS.** In the zone, open **SSL/TLS > Custom Hostnames** and enable it.
3. **Add a proxied DNS record for `cname.example.app`**, for example an `AAAA` record that points to `100::`. Every custom domain points to this hostname.
4. **Set the fallback origin.** Back in **Custom Hostnames**, enter `cname.example.app` and wait until it's active.
5. **Update the CLI** of everyone who manages the platform, and of every CI job that does. On a platform installed without `--dedicated-zone`, [older CLIs can't manage it](./maintenance.md#custom-domains) after the next step.
6. **Turn on custom domains.** The command first checks the token, and fails without changing anything if a permission is missing. For SSL and Certificates, it can't tell Read from Edit.

   ```sh
   void platform upgrade <installation-id> --custom-domains
   ```

To turn on custom domains during installation, pass `--custom-domains` to `void platform install`. Its link for creating the runtime token includes both permissions. Do steps 2 to 4 before anyone adds a domain.

### Add a Domain to a Project {#add-a-project-domain}

A project owner or administrator runs:

```sh
void domain add shop.example.com
```

Void prints the DNS records to publish: a `CNAME` to `cname.example.app` and sometimes a `TXT` record. Add them after running the command. If you add them earlier, visitors see a Cloudflare error page until the domain is active. The `CNAME` can be proxied or DNS only, and you can switch between the two.

`void domain status shop.example.com` shows what the domain is waiting for. The domain works when Cloudflare has verified it and issued its certificate, and the project has been deployed. If the project is protected, visitors have to sign in on this domain too.

| What you see                                   | What to do                                                                                                                                                                                                                      |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `The hostname is associated with a held zone.` | The Cloudflare account that has `example.com` holds the zone. Ask its owner to [release the hold](https://developers.cloudflare.com/fundamentals/account/account-security/zone-holds/). Void checks again every hour.           |
| `Certificate error:` with `CAA` in the message | Cloudflare couldn't read the domain's CAA records, or they don't allow its certificate authority. Correct the [CAA records](https://developers.cloudflare.com/ssl/edge-certificates/caa-records/) at the domain's DNS provider. |
| `awaiting_platform` or `Workers route:`        | The platform couldn't create the domain's Workers route. Send the message to a platform administrator. If you only see `pending`, update the CLI.                                                                               |

### Workers Routes for Custom Domains {#custom-domain-routes}

When Cloudflare has verified a custom domain, Void creates a Workers route for it in your zone, such as `shop.example.com/*`. The route sends the domain's requests to the platform's router. If the domain's DNS record is DNS only, Cloudflare uses this route. If the record is proxied, Cloudflare uses the route for `*.example.app/*` that your platform already has.

Void deletes the route when you delete the domain or its project. If that fails, Void retries automatically, usually within 75 minutes. A backlog or a Cloudflare API error can delay cleanup.

If someone deletes the route of an active domain in Cloudflare, Void creates it again if it can. It looks for missing routes every hour, and when someone runs `void domain status` for the domain. The hourly check makes at most 300 requests to Cloudflare and stops when Cloudflare limits them. The next check continues with the other domains. The domain stays `active` in the meantime, but only works if its DNS record is proxied. If Void can't create the route, for example because the zone has 1,000 routes, `void domain status` shows the reason after `Workers route:`.

- **Reserved hostnames.** A project can't add your zone, any hostname in it, or the hostname of the platform's API, proxy, dashboard, email gateway or mail domain.
- **Routes you created.** If you already created the route `shop.example.com/*` to the platform's router, Void uses it. Void then deletes it together with the domain. If the route goes to another Worker, Void doesn't change or delete it, and the domain stays pending until you delete the route. Void doesn't change routes for a part of the domain, such as `shop.example.com/api/*`.
- **Limit.** Cloudflare allows 1,000 routes in a zone. When the zone has 1,000, new domains stay pending and `void domain status` shows the reason.
- **Rejected routes.** If Cloudflare rejects a route, new domains stay pending and `void domain status` shows Cloudflare's reason. When you have fixed it, Void creates the route automatically.
- **Dedicated zone.** Void creates no routes on a platform installed with `--dedicated-zone`. Its route `*/*` already sends every request in the zone to the router.

### Require a TXT Record in Company Zones {#verified-zones}

A CNAME to `cname.<application domain>` is enough for Cloudflare to accept a custom hostname. In your company's own zones, that means anyone who can change a project's settings could claim a hostname left over from an old service, or one covered by a wildcard CNAME. List those zones as verified:

```sh
void platform custom-domains verified-zones-set corp.example,example.com
```

Now when someone runs `void domain add wiki.corp.example`, Void creates nothing yet and prints a TXT record to publish, such as `_void-challenge.wiki.corp.example` with a value that starts with `void-challenge_`. Each project gets its own value for each hostname. Once the record is public, they run `void domain add` again and setup continues as usual. The zone itself and every hostname under it need the record. Other hostnames work as before.

If the record can't be published, a platform administrator can approve the hostname for that project instead. The project then runs `void domain add` again:

```sh
void platform custom-domains approve <project-id> wiki.corp.example
```

Add `--plan` to either command to preview it. Run `void platform custom-domains verified-zones` to see the list, and `verified-zones-set none` to clear it. No zones are listed until you set them, including after an upgrade. Domains added before a zone was listed keep working and are not checked again.

## Project Subdomains

With [`routing.subdomains`](../../edge/subdomains.md), a project also serves the subdomains of its hostname, such as `x7k2.previews.example.app`. DNS and the platform's routes already cover these subdomains, but the certificate doesn't. A certificate for `*.example.app` covers one level only.

Void never orders a certificate. Without one, browsers can't open the subdomains over HTTPS. HTTP requests are redirected to HTTPS, except under `/.well-known/acme-challenge/` and `/.well-known/pki-validation/`.

Before the project's first deploy with the setting:

1. In the application zone, open **SSL/TLS > Edge Certificates** and note who issued the certificate your apps use now. Open one of the apps to compare later.
2. Turn on [Advanced Certificate Manager](https://developers.cloudflare.com/ssl/edge-certificates/advanced-certificate-manager/), a paid add-on.
3. Order a certificate for `*.previews.example.app` **and nothing else**. If it also covers other hostnames, such as `*.example.app`, Cloudflare starts using it for every app. If a CAA record on the domain limits who may issue certificates, choose an issuer it allows.
4. When it is **Active**, open the same app again. If the app no longer opens, delete the new certificate.
5. Give the platform's runtime token **SSL and Certificates: Read**, so Void can check the certificate. Edit the token in Cloudflare and add the permission to its group for domains: **Specified Domains** with the zone of your application domain, or **All Domains**. Adding it for the entire account isn't enough. The token's value doesn't change. A token created for project custom domains has Edit already, which is enough.
6. Check the [plan](../administration/plans.md) of the project's owner. Anyone can send requests to the subdomains. On a plan with a monthly limit, these requests can use up the limit for all of that owner's projects. On a plan without a limit, your Cloudflare bill grows.

The permission in step 5 decides who can enable the setting:

| The runtime token       | A deploy or rollback that enables the setting                                                            |
| ----------------------- | -------------------------------------------------------------------------------------------------------- |
| Can read certificates   | Fails until the project's certificate is active. By ordering it, you allow the project to use subdomains |
| Can't read certificates | Succeeds for any project, with a warning. The subdomains work once you order a certificate               |

The subdomains have the same protection as the project. Cloudflare Access covers one level with `*.example.app`, so Void lists `*.previews.example.app` separately while the project's live deployment has the setting. For a public project, it is in the [public exception](../administration/zero-trust.md#access-applications-void-creates). For a protected project, it has your company policies.

For a public project, every subdomain is then outside Access and Default-Deny, including subdomains you create there yourself. While the token can't read certificates, any developer can cause this with a deploy. If you protect your apps with an Access application that Void doesn't manage, add `*.previews.example.app` to it yourself. Otherwise anyone can open the subdomains.

**When you delete the project, delete its certificate too.** Otherwise the next project with the same name can enable the setting and use the certificate without asking you. Then check one of the other apps, as in step 4.

Upgrade the platform before developers use the setting. On an older platform, `void deploy` fails. If you go back to a version without the setting, the subdomains return 404. After upgrading again, run `void platform zero-trust project-reconcile <project-id>` if they don't work.

## Separate Domain for a Project {#project-domain}

You can assign a separate domain to a project, such as `example-previews.dev`. The project is then served on this domain. If its deployment has [`routing.subdomains`](../../edge/subdomains.md), it is also served on every subdomain one level below, such as `x7k2.example-previews.dev`.

Browsers treat the separate domain as a different site from your other apps. Its pages can't set cookies for them. Use it for a project that shows untrusted pages, such as previews of generated code.

Cloudflare's free certificate covers the domain and its subdomains. You don't have to order one.

### Assign the Domain

**1. Add the domain to the platform's Cloudflare account.** Wait until it is active. Void shows an error if the domain already has one of these:

- Proxied DNS records
- `A`, `AAAA` or `CNAME` records for `example-previews.dev` or `*.example-previews.dev`
- Workers routes or Worker custom domains

Other DNS records, such as mail records, can stay. Void checks this again before it creates the DNS records. If someone added a conflicting record in the meantime, the setup stops and the error lists it. Delete the record, then continue the setup.

Void doesn't check for a Cloudflare Load Balancer, because it isn't a DNS record. If a load balancer serves a subdomain, such as `shop.example-previews.dev`, the project gets the requests for this subdomain after you assign the domain.

**2. Add permissions to the platform's runtime token.** It needs these permissions for the domain:

| Scope | Permission           | Access |
| ----- | -------------------- | ------ |
| Zone  | Zone                 | Read   |
| Zone  | DNS                  | Write  |
| Zone  | Workers Routes       | Edit   |
| Zone  | SSL and Certificates | Read   |

Add a separate policy to the token and limit it to this domain. Don't change the token's existing policy. The token then has no DNS Write permission for your application domain.

::: warning
Anyone who gains control of the running platform can change the DNS records of every domain in this policy. Only add domains that you assign to projects. Void can't read which domains its token has access to, so it doesn't warn you if there are more.
:::

If the app reads the subdomain from the hostname, first deploy a version that accepts both `.previews.example.app` and `.example-previews.dev`. The [subdomains guide](../../edge/subdomains.md#handle-requests-to-a-subdomain) has an example.

**3. Assign the domain to the project.** Sign in at `/admin/`, open the project and go to **Project Domain**. Enter the domain and choose **Review**. Void shows the changes. Choose **Assign domain** to apply them. If the project changed since you reviewed it, nothing is assigned and Void shows the current changes. Review them again.

You can also use the CLI with an [operator login](../../../reference/cli/platform.md#operator-commands):

```sh
void platform domain add example-previews.dev --project previews
```

Void configures Cloudflare Access and routing first. Then it creates the DNS records and Workers routes. If a step fails, the page or the command shows the error. Void also tries the step again every hour.

**4. Wait for the certificate.** Cloudflare can take up to 24 hours to issue it for a new domain. The setup is complete when the domain has passed an HTTPS check. Void requests the domain and one of its subdomains. Both must reach this platform directly, without a redirect. The admin page repeats the check while it is open. The command checks once.

**To continue the setup** after an error or later, open the page and choose **Continue** if it is shown. With the CLI, check the changes with `--plan` and run the command again. If another administrator starts the setup again while the page waits for the HTTPS check, the check changes nothing. The page then says that the setup started again, and shows the current step.

If the project is protected or has no deployment yet, the page and the command can't read the responses. Void then checks the domain's DNS records, Workers routes, certificates and SSL/TLS encryption mode in Cloudflare instead. It can't read the domain's rules. Make sure that no rule redirects the domain or its subdomains.

The domain is then **active**. Void doesn't repeat the check for an active domain. If someone changes or deletes its DNS records or Workers routes later, run `void platform domain add` again to restore them. It shows the changes and asks for confirmation.

If the live deployment doesn't have `routing.subdomains`, only the domain itself works. To enable the subdomains, set `routing.subdomains` and deploy the project.

### Redirects From the Old Subdomains

The old subdomains, such as `x7k2.previews.example.app`, keep working until the new domain is active. After that, requests to them are redirected to the same subdomain, path and query on the new domain:

```text
https://x7k2.previews.example.app/cart?step=2
https://x7k2.example-previews.dev/cart?step=2
```

The redirect has the status `307`. Browsers keep the method and body of the request and don't cache the redirect.

- The redirects need the certificate for `*.previews.example.app`. They stop working when it is deleted or expires.
- Cookies and saved browser data don't move to the new domain, so users have to sign in again. If the app has its own OAuth provider, register the new callback URLs.
- WebSockets don't follow redirects. A page that is open during the change loses its connection until it is reloaded.
- Some scripts and webhooks don't follow redirects. Change their URLs to the new domain.
- The project is still served on `previews.example.app`. To redirect it too, add a [redirect](../../edge/redirects.md#domain-level-redirects).

### Protection

The domain and its subdomains have the same protection as the project. For a protected project, visitors have to sign in on the new domain. They also have to sign in on an old subdomain before they are redirected.

For a public project on an account with [Default-Deny](./maintenance.md#default-deny), it depends on who configured Access:

- **The Void installer:** the domain and all its subdomains are outside Access. This includes subdomains you create yourself.
- **You, or nobody:** Void creates no Access application for the domain, so Default-Deny blocks it. The HTTPS check then fails and says that the response isn't from this Void platform. Create a self-hosted Access application for `example-previews.dev` and `*.example-previews.dev` with an **Action → Bypass**, **Include → Everyone** policy.

A protected project with a separate domain can have up to 97 custom domains if its deployment has `routing.subdomains`. Otherwise it can have up to 98. If the Void installer configured Access, a public project with a separate domain can also have up to 98.

### Remove the Domain

Choose **Remove domain** on the project's page, or run:

```sh
void platform domain remove example-previews.dev
```

If the command times out or loses its connection, the domain may already be removed. Before you repeat it, run it with `--plan` and check which project has the domain. With `--yes`, it could remove the domain from another project that got it in the meantime.

The project is no longer served on the domain. Void then deletes the DNS records and Workers routes that it created. This also deletes a DNS record that Void created and you changed. If the deletion fails, Void tries again automatically. The domain stays in your Cloudflare account.

Keep the token's permissions for the domain for 75 minutes after the removal. During that time, Void checks once more that nothing is left. If you remove the permissions before the deletion succeeds, delete the DNS records and Workers routes in Cloudflare yourself.

If the old subdomains were redirected, they return 404 after the removal. The next deploy or rollback with `routing.subdomains` enables them again, after checking their certificate.

If the domain was never active, the old subdomains keep working. There is one exception: they return 404 if a deployment enabled them after you assigned the domain.

**Delete the certificate for `*.previews.example.app`** if you no longer need the old subdomains. Also delete it when you delete the project. Void reserves the name of a deleted project for 30 days. After that, a new project with the same name could use the certificate.

Deleting the project also deletes the DNS records and Workers routes. Cookies and service workers stay in the visitors' browsers, so don't assign the same domain to a different project.

### Running Deployments

You can't assign, activate or remove a domain during a deploy, rollback or [D1 restore](../../../reference/cli/database.md#void-db-restore) of the project. A restore usually ends within 10 minutes. For a deploy or rollback, the error message contains the deployment ID. If it is stuck:

- **Building or uploading:** stop it with `void platform deployment cancel <deployment-id>`. If it still runs 10 minutes later, deploy the project again.
- **Going live:** you can't cancel it. Deploy the project again 90 minutes after it began. That completes it or restores the previous deployment.
- **Rollback:** start the same rollback again 30 minutes after it began.

### Upgrades and Rollbacks

Platform upgrades keep the domain.

You can go back to a platform version without this feature while projects have a separate domain. If you removed one shortly before, some of its DNS records or Workers routes can be left, and the older version doesn't delete them. The rollback and its `--plan` show a warning when that is possible.

On the older version, the subdomains of an active domain return 404. The old subdomains are no longer redirected. The domain itself keeps working, with the protection of the project.

If you deploy the project on the older version, its old subdomains work again as long as their certificate exists.

After you upgrade again, deploy each project that you deployed or rolled back on the older version. For every other project with a separate domain, Void restores the redirects, the subdomains and their protection within about an hour. To restore them immediately, deploy the project.

If you removed the domain or deleted the project on the older version, its DNS records and Workers routes stay in Cloudflare. Void deletes them after you upgrade again. Until then, `void platform uninstall --purge-resources` fails.

## Optional Dashboard

The API's `/admin/` pages are included in the core installation. You can deploy
the optional user dashboard separately and configure its HTTPS origin during
installation with `--dashboard-url https://dash.example.com`.

For an existing installation, preview and apply the configuration with:

```sh
void platform repair <installation-id> --dashboard-url https://dash.example.com --plan
void platform repair <installation-id> --dashboard-url https://dash.example.com --yes
```

The origin must contain no credentials, path, query, or fragment. Void saves it
for login callbacks and keeps it across upgrades and repairs. The command does
not create a dashboard Worker or DNS records. Follow the source app’s
[standalone dashboard preparation](https://github.com/voidzero-dev/void/tree/main/platform/packages/dashboard#standalone-deployment)
to deploy your own copy with an unused Worker name, your dashboard hostname,
and the installed API Worker’s service binding. Set its `API_URL` to the public
API origin, `DASHBOARD_URL` to the dashboard origin, and `SITE_DOMAIN` to the
installation’s application domain. Omit the option to keep the saved origin.
Team members can use the user dashboard to link login methods, view their projects,
inspect visit analytics, and review security findings when available. Use the CLI
to invite project members. Platform administrators can also manage project teams
at `/admin/` on the API.

If Access protects the platform, its application must cover this dashboard
origin too. Configure the origin when installing protection. To change it on an
already protected platform, deliberately remove protection through authentication
configuration, apply the origin, then enable protection again. Choose a separate
admission rule first if signup depends on the Access gate. Maintenance stops if
the configured origin is outside the active coverage.

## Cloudflare footprint

New platform resources use deterministic `void-<installation-name>-<role>` names where Cloudflare allows them, such as `void-team-api`. Choose an unused installation name in the account; Void stops on an unowned name conflict instead of replacing that resource. Existing installations keep their recorded names, including older names with suffixes.

| Resource                                  |                                 Count | Purpose                                                                                       |
| ----------------------------------------- | ------------------------------------: | --------------------------------------------------------------------------------------------- |
| Workers                                   | 5, plus one per app using workers.dev | API/control plane, proxy, tail ingestion, dispatch, email gateway, and test-origin forwarders |
| KV namespaces                             |                                     3 | Routing and serving manifests, plus storage retained for older deployments                    |
| R2 buckets                                |                                     1 | Static assets, deployment data, and cached ISR responses                                      |
| Queues                                    |                                     3 | Usage events, cron firing, and deployments                                                    |
| Workers for Platforms dispatch namespaces |                                     1 | User application Workers                                                                      |
| Hyperdrive configurations                 |                                     1 | External platform PostgreSQL                                                                  |
| AI Gateways                               |                                     1 | Installation-isolated AI routing and metering                                                 |
| Proxied wildcard DNS records              |                                0 or 1 | Created only when an application domain is configured                                         |
| Zones                                     |                                0 or 1 | Created only when the requested application zone is absent                                    |

The API Worker uses Durable Objects for usage, cron scheduling, error monitoring, and sandbox concurrency. Runtimes with security audit support also include the scan scheduler, which stays idle while audits are off. Worker bindings create the request and log datasets in Analytics Engine, which must be [enabled for the account](/guide/platform/installation/prerequisites#if-cloudflare-rejects-analytics-engine). The default installation leaves Container applications, a GitHub App, the separate user dashboard, and managed build Workers unprovisioned.
