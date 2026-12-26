import { join, resolve } from 'pathslash';
import type { Plugin } from 'vite';
import { resolveDistDir, resolveWorkerDirName } from './cli/build-output-dir.ts';
import { isNodeTarget } from './config.ts';
import type { VoidConfig } from './config.ts';
import { voidLog, setShowTimestamp } from './log.ts';
import { CLOUDFLARE_OUTPUT_PLUGIN } from './plugin-cloudflare.ts';
import type { CloudflareOutputApi } from './plugin-cloudflare.ts';
import type { RoutingPluginApi } from './plugin-routing.ts';
import { assertNoPrerenderFailures } from './prerender-render.ts';
import { prerenderPages, prerenderPagesNode } from './prerender.ts';
import { resolveRemoteMode } from './shared/env.ts';

/**
 * Vite plugin that prerenders pages at build time when `output: "static"`.
 *
 * Cloudflare prerender runs after Build Output and the compatible dist artifacts
 * are complete. Other targets run once when the client bundle closes.
 */
export function prerenderPlugin(root: string, config: VoidConfig): Plugin {
  const run = async () => {
    if (config.output !== 'static') {
      return;
    }
    // A managed deploy runs prerender in the trusted parent CLI after the
    // build. This keeps every platform credential out of arbitrary Vite
    // plugins while preserving the same built-worker execution path.
    if (process.env.VOID_DEPLOY_BUILD === '1') {
      return;
    }
    setShowTimestamp(false);

    // Prerender only applies to void apps (not meta-frameworks), so no preset needed
    const distDir = resolveDistDir(root);
    const clientDir = join(distDir, 'client');

    let result;

    if (isNodeTarget(config.target)) {
      result = await prerenderPagesNode({
        root,
        ssrDir: join(distDir, 'ssr'),
        clientDir,
      });
    } else {
      const persistDir = join(root, '.void');
      const workerDirName = resolveWorkerDirName(distDir);
      const workerDir = join(distDir, workerDirName);
      const remoteMode = resolveRemoteMode(config.remote);

      result = await prerenderPages({
        root,
        workerDir,
        clientDir,
        persistDir,
        remoteMode,
      });
    }

    if (result.paths.length === 0) {
      voidLog('No pages to prerender');
      return;
    }

    assertNoPrerenderFailures(result.failed);
  };
  return {
    name: 'void:prerender',
    enforce: 'post',
    apply: 'build',
    async closeBundle() {
      if (isNodeTarget(config.target) && this.environment?.name === 'client') {
        // The app finds its scripts in the build's list, which is written again with the pages.
        const { environments, plugins } = this.environment.getTopLevelConfig();
        const routes = plugins.find(
          (plugin): plugin is Plugin<RoutingPluginApi> => plugin.name === 'void:routing',
        );
        routes?.api?.finalizeFileList(resolve(root, environments.client.build.outDir), [
          resolve(root, environments.ssr.build.outDir),
        ]);
        await run();
      }
    },
    buildApp: {
      order: 'post',
      async handler(builder) {
        if (isNodeTarget(config.target)) {
          return;
        }
        await run();
        if (config.output === 'static' && process.env.VOID_DEPLOY_BUILD !== '1') {
          const output = builder.config.plugins.find(
            (plugin): plugin is Plugin<CloudflareOutputApi> =>
              plugin.name === CLOUDFLARE_OUTPUT_PLUGIN,
          );
          output?.api?.finalizeAssets();
        }
      },
    },
  };
}
