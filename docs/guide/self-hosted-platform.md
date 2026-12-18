---
description: 'Set up a team platform in your Cloudflare account with the Void browser installer or the Void CLI.'
outline: deep
---

<script setup>
import { deployMotion } from '../.vitepress/theme/deploy-motion';
import LegacyDocRedirect from '../.vitepress/theme/LegacyDocRedirect.vue';
</script>

<LegacyDocRedirect
  page="guide/self-hosted-platform.md"
  :links="{ 'deployment-features': '/reference/deployment-target-features#deployment-target-features' }"
/>

# Install a Void Platform

Install Void once in your Cloudflare account and share the platform URL with your team. Each developer signs in and runs `void deploy` without needing your Cloudflare credentials.

For a single app, you can [**deploy directly to Cloudflare**](/integrations/cloudflare#deploy-to-your-own-cloudflare-account). See [**Deployment Target Features**](../reference/deployment-target-features.md) to compare the two targets.

## Two ways to install

1. **Void browser installer** — Follow the guided setup with Cloudflare Access for team sign-in.

   [Deploy to Cloudflare](https://void.cloudflare.app/){.cloudflare-deploy .no-icon v-on="deployMotion"}

2. **[Void CLI](./platform/installation/cli.md)** — Install from your terminal or [from CI](./platform/installation/ci.md) and choose GitHub, Google, OIDC, or Cloudflare Access for sign-in.

Check the [prerequisites](./platform/installation/prerequisites.md) and [credentials](./platform/installation/credentials.md) for your installation method. Both require a paid Workers for Platforms plan and an empty PostgreSQL database.

## After installation {#installation-guides}

- [First Deployment](/guide/platform/installation/first-deployment)
- [Domains and Resources](/guide/platform/installation/domains)
- [Maintenance and Recovery](/guide/platform/installation/maintenance)
- [Disable and Uninstall](/guide/platform/installation/uninstall)
