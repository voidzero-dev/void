import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { getWorkerAssetsDir } from '@cloudflare/build-output-utils';
import { join } from 'pathslash';
import type { Plugin } from 'vite';
import { resolveDistDir, resolveWorkerDirName } from './cli/build-output-dir.ts';
import { isNodeTarget } from './config.ts';
import type { VoidConfig } from './config.ts';
import { voidLog, setShowTimestamp } from './log.ts';
import { assertNoPrerenderFailures } from './prerender-render.ts';
import { prerenderPages, prerenderPagesNode } from './prerender.ts';
import { resolveProjectPaths } from './project-paths.ts';
import { hasPrerenderedRoutesSync } from './router/scan.ts';
import { CLOUDFLARE_DEPLOY_BUILD_ENV, resolveRemoteMode } from './shared/env.ts';

function isDeployManagedBuild(): boolean {
  return process.env.VOID_DEPLOY_BUILD === '1' || process.env[CLOUDFLARE_DEPLOY_BUILD_ENV] === '1';
}

/**
 * Vite plugin that prerenders static pages (`output: "static"`) and flagged `GET`
 * routes (`export const prerender = true`) at build time.
 *
 * Cloudflare prerender runs after Build Output and the compatible dist artifacts
 * are complete. Other targets run once when the build finishes.
 */
export function prerenderPlugin(root: string, config: VoidConfig): Plugin {
  let ran = false;

  const run = async (): Promise<boolean> => {
    // Managed Void deploys and direct Cloudflare deploys run prerender in the
    // trusted parent CLI after the build. This keeps every platform/Cloudflare
    // credential out of arbitrary Vite plugins while preserving the same
    // built-worker execution path.
    if (isDeployManagedBuild()) {
      return false;
    }
    const isStatic = config.output === 'static';
    const hasRoutes = hasPrerenderedRoutesSync(root, resolveProjectPaths(root, config), 'prod');
    if (!isStatic && !hasRoutes) {
      return false;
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
        prerenderStaticPages: isStatic,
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
        voidConfig: config,
        remoteMode,
        phase: 'build',
        prerenderStaticPages: isStatic,
      });
    }

    if (isStatic && result.paths.length === 0 && result.routes.length === 0) {
      voidLog('No pages to prerender');
      return true;
    }

    assertNoPrerenderFailures(result.failed, isStatic ? 'page' : 'route');
    return isStatic || result.routes.length > 0;
  };

  return {
    name: 'void:prerender',
    enforce: 'post',
    apply: 'build',
    buildStart() {
      ran = false;
    },
    async closeBundle() {
      if (isNodeTarget(config.target) && this.environment?.name === 'client' && !ran) {
        ran = true;
        await run();
      }
    },
    buildApp: {
      order: 'post',
      async handler() {
        if (ran) {
          return;
        }
        ran = true;
        if (isNodeTarget(config.target)) {
          await run();
          return;
        }
        const wroteAssets = await run();
        if (wroteAssets && !isDeployManagedBuild()) {
          const clientDir = join(resolveDistDir(root), 'client');
          if (existsSync(clientDir)) {
            const assets = getWorkerAssetsDir(root);
            mkdirSync(assets, { recursive: true });
            cpSync(clientDir, assets, { recursive: true });
          }
        }
      },
    },
  };
}
