---
description: 'Install a shared deployment environment in your Cloudflare account so your team can deploy without account credentials.'
outline: deep
---

# Install a Void Platform

A Void platform lets your team deploy apps into a shared Cloudflare account. As an administrator, you install and maintain the platform. Developers connect the Void CLI to its URL, sign in through an enabled login method, and deploy their apps.

For an individual app, [deploy directly to Cloudflare](/integrations/cloudflare#deploy-to-your-own-cloudflare-account).

Choose GitHub, Google, OIDC, or Cloudflare Access for sign-in.

Configure a shared mail domain and zone to enable the email gateway.

## Deployment features

Both targets use the same application APIs. A core platform adds shared access and retained deployment history:

| Feature                                          | Direct Cloudflare                | Core self-hosted platform                                                                         |
| ------------------------------------------------ | -------------------------------- | ------------------------------------------------------------------------------------------------- |
| Static sites, SPAs, and native Pages SSR         | Supported                        | Supported                                                                                         |
| Routing rules, WebSockets, queues, cron, and ISR | Supported                        | Supported                                                                                         |
| D1, KV, R2, and external SQL through Hyperdrive  | Supported                        | Supported                                                                                         |
| Workers AI and provider requests                 | Your account and gateway         | Installation gateway and proxy                                                                    |
| Runtime logs                                     | Live Cloudflare tail             | Retained platform logs                                                                            |
| Application rollback                             | Worker versions                  | Retained platform deployments                                                                     |
| Typed Durable State and native Durable Objects   | Supported                        | Supported                                                                                         |
| Sandboxes                                        | Requires Workers Paid and Docker | Requires Workers Paid on the platform account                                                     |
| Security audits of each deploy                   | Not available                    | Enable with `--security-audits`; needs Workers Paid, Containers, and Workers AI access or credits |
| Custom application domains                       | Supported                        | Enable with `--custom-domains`                                                                    |
| Generated GitHub deployment workflow             | Supported                        | Use your CI with a scoped developer token                                                         |
| User dashboard and managed GitHub builds         | Not required                     | Requires a custom installation                                                                    |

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
