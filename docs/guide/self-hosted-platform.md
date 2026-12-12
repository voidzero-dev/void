---
description: 'Install a shared deployment environment in your Cloudflare account so your team can deploy without account credentials.'
outline: deep
---

# Install a Void Platform

On a Void platform, your team can run `void deploy` against the same Cloudflare account. You install the platform once, choose a sign-in method (GitHub, Google, OIDC, or Cloudflare Access), and share its URL. Each developer connects to that URL and deploys with their own login.

If your apps need email, configure a shared mail domain and zone. If you’re deploying a single app to your own account, you can [deploy directly to Cloudflare](/integrations/cloudflare#deploy-to-your-own-cloudflare-account).

## Deployment features

Both targets use the same application APIs. A core platform adds shared access and retained deployment history:

| Feature                                          | Direct Cloudflare                | Core self-hosted platform                                                                         |
| ------------------------------------------------ | -------------------------------- | ------------------------------------------------------------------------------------------------- |
| Static sites, SPAs, and native Pages SSR         | Supported                        | Supported                                                                                         |
| Routing rules, WebSockets, queues, cron, and ISR | Supported                        | Supported                                                                                         |
| D1, KV, R2, and external SQL through Hyperdrive  | Supported                        | Supported                                                                                         |
| Workers AI and provider requests                 | Your account and gateway         | Installation gateway and proxy                                                                    |
| [Feature flags](./flags.md)                      | Configure a Flagship app         | Disabled on installer-managed platforms                                                           |
| [Workflows](./workflows.md)                      | Supported                        | Supported, subject to project plan limits                                                         |
| Browser Run for `void/image`                     | Your account's binding           | Platform account through the proxy; Quick Actions only, metered by plan                           |
| [Image transformations](./images.md)             | Your account's binding           | Enable with `--images`; platform account through the proxy, metered by plan                       |
| Runtime logs                                     | Live Cloudflare tail             | Retained platform logs                                                                            |
| Application rollback                             | Worker versions                  | Retained platform deployments                                                                     |
| Typed Durable State and native Durable Objects   | Supported                        | Supported                                                                                         |
| Sandboxes                                        | Requires Workers Paid and Docker | Requires Workers Paid on the platform account                                                     |
| Security audits of each deploy                   | Not available                    | Enable with `--security-audits`; needs Workers Paid, Containers, and Workers AI access or credits |
| Custom application domains                       | Supported                        | Enable with `--custom-domains`                                                                    |
| Generated GitHub deployment workflow             | Supported                        | Use your CI with a scoped developer token                                                         |
| User dashboard and managed GitHub builds         | Not required                     | Requires a custom installation                                                                    |

Open `/admin/` on your platform API to use the included administrator dashboard.

A team platform requires Workers for Platforms and the [documented infrastructure](/guide/platform/installation/domains#cloudflare-footprint). Features depend on the installation's configuration.

## Installation Guides

- [Prerequisites](/guide/platform/installation/prerequisites)
- [Credentials](/guide/platform/installation/credentials)
- [Install and Configure Login](/guide/platform/installation/setup)
- [First Deployment](/guide/platform/installation/first-deployment)
- [Domains and Resources](/guide/platform/installation/domains)
- [Maintenance and Recovery](/guide/platform/installation/maintenance)
- [Install from CI](/guide/platform/installation/ci)
- [Disable and Uninstall](/guide/platform/installation/uninstall)
