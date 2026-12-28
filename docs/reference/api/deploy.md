---
description: 'Prepare a built app, SPA, or static site for a managed platform deployment without platform credentials.'
---

# Deployment artifacts

Use `void/deploy` from Node.js to prepare a built Void app, SPA, or static site for a managed platform deployment without platform credentials.

Build the app in managed mode inside its isolated environment:

```sh
VOID_DEPLOY_BUILD=1 VOID_DEPLOY_PROJECT_ID=artifact npm run build
```

These values select a platform-compatible build. The target project is selected during publish approval.

```ts
import { prepareDeployArtifact } from 'void/deploy';

const { artifact, assets, warnings } = await prepareDeployArtifact('/path/to/app');
for (const warning of warnings) console.warn(warning);
```

Pass `{ filesFirst: true }` as the second argument when the platform's `GET /capabilities` answers with `filesFirst: true`. That platform sends the app's files without starting the app. Without the option, the artifact works on every platform, and each file starts the app. An SPA with `routing.fallbacks` then also sends `index.html` as a file for every other missing URL, with the header rules of `/`.

`artifact` contains the deployment manifest, asset metadata, and any Worker modules. `assets` maps asset URL paths to base64 bytes. `warnings` lists notices to show the app's developer, such as `cloudflare` keys a Void platform skips. It is empty when there is nothing to report. When the app sets [`cloudflare` keys](/reference/cloudflare-platform-support) a Void platform can't honor, `prepareDeployArtifact` throws an error naming them. SPAs and static sites use the same output directory and routing configuration as `void deploy`. Keep the prepared result unchanged while requesting [publish approval](/guide/platform/administration/connected-apps).

Preparation can't check what the platform supports. If the platform is too old for a setting in the build, it can reject the build when you request approval or when you deploy. Your live app stays as it is.

| Platform        | When                              | Error                                                                         |
| --------------- | --------------------------------- | ----------------------------------------------------------------------------- |
| 1.13.0 or later | When you request publish approval | `This Void platform does not support deploy manifest version <version>.`      |
| Before 1.13.0   | When you deploy after approval    | `Unsupported deploy manifest version. Please update void.`                    |
| Before 1.13.0   | When you request publish approval | `Provide a project name, checkpoint, and valid prepared deployment artifact.` |

For the last error, check the project name and checkpoint and make sure you sent the artifact unchanged. Older platforms can also reject valid combinations of settings, such as a Durable Object with `routing.alwaysUseHttps`.

If the platform is too old, ask its administrator to run `void platform upgrade`, then publish the same build again.

Builds prepared with Void 1.21.1 or earlier don't have this protection for four settings, which a platform that doesn't know them ignores: `routing.subdomains`, `routing.alwaysUseHttps`, `database.readReplication` and a queue's `maxConcurrency`. Upgrade Void and prepare those builds again.

Use this API for built Cloudflare Worker apps, SPAs, and static sites, including apps with [live streams](/guide/live) or a [Sandbox](/guide/sandboxes). For Node targets, Pages `output: 'static'`, remote data, or deploy-time prerendering, use `void deploy`.

A Sandbox must reference an image you already pushed: set `sandbox.platformImage` to its digest-pinned reference in the platform's registry. Preparation doesn't build or push images, so a `sandbox.image` Dockerfile without `platformImage` throws the same error as `void deploy`. Private previews don't run Sandboxes; publish the app instead.

Run preparation inside the same isolated environment as the app build. App configuration and build plugins execute project code; keep platform credentials on the publishing server.

## Cloudflare Build Output

::: warning Experimental
`prepareCfBuildOutput` follows Cloudflare's draft Build Output format. Its options and the prepared directory can change between Void releases.
:::

Use `prepareCfBuildOutput` to prepare an existing Worker build for Cloudflare publication:

```ts
import { prepareCfBuildOutput } from 'void/deploy';

const prepared = await prepareCfBuildOutput('/path/to/app/dist/server', {
  projectRoot: '/path/to/app',
  mode: 'staging',
});
if (!prepared) {
  throw new Error('The Worker build could not be prepared.');
}

try {
  // Inspect or pass prepared.directory to your Cloudflare publication workflow.
} finally {
  await prepared.dispose();
}
```

Pass a Worker output directory containing a generated `wrangler.json`, such as `dist/ssr` or `dist/server`. For native Cloudflare Build Output, pass the project root containing `.cloudflare/output/v1`. Rebuild artifacts made with an older Void version before preparing them with the updated toolchain. The result is a temporary copy for your publication workflow. For Containers built from a local Dockerfile, publish from the same Docker environment used to build the image.

| Option        | Description                                                                                                                                          |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accountId`   | Cloudflare account the build must target. A different account in the build returns `null`. When omitted, the build's account is kept or left unset.  |
| `mode`        | Vite build mode. Native output keeps the mode it was built with, and a different value returns `null`. For other output it defaults to `production`. |
| `projectRoot` | App directory containing `package.json` and its installed dependencies. Defaults to the input directory.                                             |

The result provides `directory`, an optional `assetsDirectory` pointing to the input assets, and an async `dispose()` method. Dispose the result after publication. Unsupported configurations return `null`; missing or invalid build files throw an error.
