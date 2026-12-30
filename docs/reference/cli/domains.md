---
description: 'Add, remove, and check custom domains for a hosted project or a direct Cloudflare deploy.'
outline: deep
---

# Custom Domains {#custom-domains}

## `void domain add` {#void-domain-add}

```
void domain add <hostname> [--project <name>]
```

To serve your app at `shop.example.com`, run:

```sh
void domain add shop.example.com
```

For a hosted project, add the DNS records printed by the CLI. If the platform requires a [TXT record for the hostname's zone](../../guide/platform/installation/domains.md#verified-zones), the CLI prints that record first; publish it and run `void domain add` again. For a direct Cloudflare deployment, Void adds the domain route immediately and Cloudflare manages DNS and TLS in the selected account’s zone. If your config has a legacy `route` field, convert it to a `routes` array first. Register each subdomain individually.

## `void domain delete` {#void-domain-delete}

```
void domain delete <hostname> [--project <name>]
```

Direct Cloudflare projects apply the change immediately. Deleting the final custom domain uses your browser session from `void cloudflare login` or an API token with **Workers Editor** and **Workers Routes Write** for the affected zone. If Cloudflare rejects the change, Void attempts to restore the previous domain configuration and reports whether recovery succeeded.

## `void domain list` {#void-domain-list}

```
void domain list [--project <name>]
```

List all custom domains. Hosted projects show active/pending state from the platform; direct Cloudflare projects list the custom-domain routes currently configured in `void.config.ts`.

The list also contains [the separate domain of the project](../../guide/platform/installation/domains.md#project-domain), if it has one. Only a platform administrator can change it. It is pending until it has passed the HTTPS check. The list shows its subdomains if the live deployment has [`routing.subdomains`](../../guide/edge/subdomains.md).

## `void domain status` {#void-domain-status}

```
void domain status <hostname> [--project <name>] [--verbose]
```

Show domain verification and TLS certificate status, including DNS records to configure and any required action. Domains activate automatically once verification and certificate issuance finish. `awaiting_platform` means that the platform [couldn't create the domain's Workers route](../../guide/platform/installation/domains.md#add-a-project-domain). Send the message to a platform administrator. For an `active` domain that has lost its route, the reason is on a second line, after `Workers route:`. `Certificate error` shows why Cloudflare can't issue or renew the certificate. A domain that already works keeps working while its current certificate is valid.

On direct Cloudflare, status shows whether the route is configured in `void.config.ts`. Check certificate issuance in the Cloudflare dashboard. The `--project` option applies to hosted projects.
