import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { getWorkerAssetsDir } from '@cloudflare/build-output-utils';
import { join } from 'pathslash';
import type { Plugin, ViteBuilder } from 'vite';
import { resolveDistDir, resolveWorkerDirName } from './cli/build-output-dir.ts';
import { isNodeTarget } from './config.ts';
import type { VoidConfig } from './config.ts';
import { voidLog, setShowTimestamp } from './log.ts';
import { assertNoPrerenderFailures, cleanPrerenderedRoutes } from './prerender-render.ts';
import { prerenderPages, prerenderPagesNode } from './prerender.ts';
import { CLOUDFLARE_DEPLOY_BUILD_ENV, resolveRemoteMode } from './shared/env.ts';
import { PRERENDER_ROUTES_DIR } from './shared/prerender-routes.ts';

/**
 * Renders opted-in GET routes and static Pages after the app build.
 *
 * On Cloudflare this hook follows the Build Output bridge.
 */
export function prerenderPlugin(root: string, config: VoidConfig): Plugin {
  const run = async (builder: ViteBuilder) => {
    // A managed deploy runs prerender in the trusted parent CLI after the
    // build. This keeps every platform credential out of arbitrary Vite
    // plugins while preserving the same built-worker execution path.
    if (process.env.VOID_DEPLOY_BUILD === '1') {
      return;
    }

    const distDir = resolveDistDir(root);
    const clientDir = join(distDir, 'client');
    const renderPages = config.output === 'static';
    // The routing scan belongs to the environment that built the Worker or SSR bundle.
    const renderRoutes = Object.values(builder.environments).some((environment) => {
      const routing = environment.config.plugins.find((plugin) => plugin.name === 'void:routing');
      const api = routing?.api as { hasPrerenderedRoutes(): boolean } | undefined;
      return api?.hasPrerenderedRoutes();
    });
    if (!renderRoutes) {
      cleanPrerenderedRoutes(clientDir);
    }
    if (!renderPages && !renderRoutes) {
      return;
    }
    setShowTimestamp(false);

    if (renderRoutes) {
      mkdirSync(clientDir, { recursive: true });
    }
    let result;

    if (isNodeTarget(config.target)) {
      result = await prerenderPagesNode({
        root,
        ssrDir: join(distDir, 'ssr'),
        clientDir,
        renderPages,
        renderRoutes,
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
        renderPages,
        renderRoutes,
        browserPhase: process.env[CLOUDFLARE_DEPLOY_BUILD_ENV] === '1' ? 'deploy' : 'build',
      });
    }

    assertNoPrerenderFailures(result.failed, renderRoutes ? 'path' : 'page');
    if (renderPages && result.paths.length === 0 && result.rendered.length === 0) {
      voidLog('No pages to prerender');
    }

    if (!isNodeTarget(config.target)) {
      const assets = getWorkerAssetsDir(root);
      const subdir = renderPages ? '' : PRERENDER_ROUTES_DIR;
      const from = join(clientDir, subdir);
      if (existsSync(from)) {
        const to = join(assets, subdir);
        mkdirSync(to, { recursive: true });
        cpSync(from, to, { recursive: true });
      }
    }
  };
  return {
    name: 'void:prerender',
    enforce: 'post',
    apply: 'build',
    buildApp: {
      order: 'post',
      handler: run,
    },
  };
}
