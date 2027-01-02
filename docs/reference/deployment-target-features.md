---
description: 'Compare the features available when deploying directly to Cloudflare or to a self-hosted Void platform.'
---

# Deployment Target Features

You can [deploy directly to Cloudflare](../guide/deployment.md#deploy-to-cloudflare) or [deploy to a team’s Void platform](../guide/deployment.md#deploy-to-a-team-platform). Both targets use the same application APIs. A Void platform adds shared access and deployment history.

The platform column applies whether you [install with the browser installer or the CLI](../guide/self-hosted-platform.md#two-ways-to-install). An administrator turns features on and off with [`void platform feature`](../guide/platform/administration/features.md).

| Feature                                          | Direct Cloudflare                | Void Platform                                                                                         |
| ------------------------------------------------ | -------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Static sites, SPAs, and native Pages SSR         | Supported                        | Supported                                                                                             |
| Routing rules, WebSockets, queues, cron, and ISR | Supported                        | Supported                                                                                             |
| D1, KV, R2, and external SQL through Hyperdrive  | Supported                        | Supported                                                                                             |
| Workers AI and provider requests                 | Your account and gateway         | Installation gateway and proxy                                                                        |
| [Feature flags](../guide/flags.md)               | Configure a Flagship app         | Disabled on installer-managed platforms                                                               |
| [Workflows](../guide/workflows.md)               | Supported                        | Supported, subject to project plan limits                                                             |
| Browser Run for `void/image`                     | Your account's binding           | Platform account through the proxy; Quick Actions only, metered by plan                               |
| [Image transformations](../guide/images.md)      | Your account's binding           | Enable with `void platform feature`; platform account through the proxy, metered by plan              |
| Runtime logs                                     | Live Cloudflare tail             | Retained platform logs                                                                                |
| Application rollback                             | Worker versions                  | Retained platform deployments                                                                         |
| Typed Durable State and native Durable Objects   | Supported                        | Supported                                                                                             |
| Sandboxes                                        | Workers Paid; Docker for deploys | Requires Workers Paid on the platform account                                                         |
| Security audits of each deploy                   | Not available                    | Enable with `void platform feature`; needs Workers Paid, Containers, and Workers AI access or credits |
| Custom application domains                       | Supported                        | Enable with `void platform feature`                                                                   |
| Generated GitHub deployment workflow             | Supported                        | Use your CI with a scoped developer token                                                             |
| User dashboard and managed GitHub builds         | Not required                     | Requires a custom installation                                                                        |

Open `/admin/` on your platform API to use the included administrator dashboard.

See [Cloudflare footprint](/guide/platform/installation/domains#cloudflare-footprint) for the resources the platform uses.
