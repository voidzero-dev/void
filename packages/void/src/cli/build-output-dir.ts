import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'pathslash';
import { cloudflarePointerFiles } from '../cloudflare-config.ts';
import { isNodeTarget, readConfig } from '../config.ts';
import { isPathInside, realPathThroughMissing } from '../path-inside.ts';
import { workerOriginalSourcesPath } from '../shared/original-sources.ts';
import { readGeneratedWranglerConfigFile } from './generated-wrangler-config.ts';
import type { FrameworkPreset } from './preset.ts';

/** Where a build put its files. The Vite config can move them. */
export type BuildOutputDirs = {
  /** The Worker or Node.js server. */
  serverDir: string;
  /** The files for the browser. */
  clientDir: string;
};

/**
 * Throws when the server and the browser files share a folder. A deploy publishes everything in the
 * client folder, and a build can empty either one.
 */
export function assertSeparateOutputDirs(
  root: string,
  { serverDir, clientDir }: BuildOutputDirs,
): void {
  const client = realPathThroughMissing(clientDir);
  for (const path of [serverDir, workerOriginalSourcesPath(serverDir)]) {
    const server = realPathThroughMissing(path);
    if (isPathInside(client, server) || isPathInside(server, client)) {
      const [clientName, serverName] = [clientDir, serverDir].map(
        (dir) => `${relative(root, dir) || '.'}/`,
      );
      throw new Error(
        `The Vite config puts the browser files in ${clientName} and the server code in ${serverName}, so a deploy could publish the server code. Set environments.client.build.outDir to a folder that isn't inside ${serverName} and doesn't contain it, then build the app again.`,
      );
    }
  }
}

/**
 * The `wrangler.json` of the last Worker build. Every version of Void writes its path to one of two
 * files. A later step can copy that file to the other one, so the newer of the two counts.
 */
function findBuiltWorkerConfig(root: string): string | undefined {
  const [pointer] = cloudflarePointerFiles(root)
    .filter((path) => existsSync(path))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (!pointer) {
    return undefined;
  }
  let configPath: unknown;
  try {
    ({ configPath } = JSON.parse(readFileSync(pointer, 'utf8')) as { configPath?: unknown });
  } catch {
    // Reported below, with the file's name.
  }
  if (typeof configPath !== 'string') {
    throw new Error(
      `deploy: ${relative(root, pointer)} doesn't say where the last build is. Build the app again.`,
    );
  }
  // Both have the path from the folder that Wrangler reads it in.
  return resolve(root, '.wrangler/deploy', configPath);
}

/**
 * Where the last build of a Void app put its files, or Void's defaults without one. Throws when a folder
 * of that build is gone: another build's files don't belong to it. Only for after a build.
 */
export function readBuildOutputDirs(root: string): BuildOutputDirs {
  const defaults = {
    serverDir:
      ['ssr', 'rsc', 'server'].map((name) => join(root, 'dist', name)).find(existsSync) ??
      join(root, 'dist/ssr'),
    clientDir: join(root, 'dist/client'),
  };
  // A Node.js build always uses these. The files below can be from before the app changed its target.
  if (isNodeTarget(readConfig(root).target)) {
    return defaults;
  }
  const lastConfig = findBuiltWorkerConfig(root);
  // A build that came from another machine can be without the hidden folders that name its config.
  const config = lastConfig ?? join(defaults.serverDir, 'wrangler.json');
  if (!existsSync(config)) {
    if (lastConfig) {
      throw missingOutput(root, 'server', dirname(config));
    }
    return defaults;
  }
  const { assets } = readGeneratedWranglerConfigFile(config) as {
    assets?: { directory?: string };
  };
  const serverDir = dirname(config);
  const dirs = {
    serverDir,
    clientDir:
      assets?.directory === undefined ? defaults.clientDir : resolve(serverDir, assets.directory),
  };
  assertSeparateOutputDirs(root, dirs);
  // Without `lastConfig`, the build was copied, which can lose the empty folder of an app without
  // browser files.
  if (lastConfig && assets?.directory !== undefined && !existsSync(dirs.clientDir)) {
    throw missingOutput(root, 'browser', dirs.clientDir);
  }
  return dirs;
}

const missingOutput = (root: string, name: 'browser' | 'server', dir: string): Error =>
  new Error(
    `deploy: The last build put its ${name} files in ${relative(root, dir)}/, and they are gone. Build the app again.`,
  );

/**
 * The folders that a deploy reads: the ones of a framework's preset, or where the build of a Void app
 * put its files. Throws when they don't exist.
 */
export function resolveBuildOutputDirs(
  root: string,
  fwPreset?: FrameworkPreset,
  buildCommand?: string,
): BuildOutputDirs {
  if (!fwPreset) {
    const dirs = readBuildOutputDirs(root);
    if (!existsSync(dirs.serverDir)) {
      throw new Error(
        `deploy: Worker output not found. Expected ${relative(root, dirs.serverDir)}/. Build the app first.`,
      );
    }
    return dirs;
  }
  const [topDir] = fwPreset.workerDir.split('/');
  for (const [name, dir] of [
    ['Build output directory', topDir],
    ['Worker output', fwPreset.workerDir],
  ]) {
    if (!existsSync(join(root, dir))) {
      throw new Error(
        `deploy: ${name} '${dir}' not found. Run '${buildCommand ?? fwPreset.buildCommand}' first.`,
      );
    }
  }
  return {
    serverDir: join(root, fwPreset.workerDir),
    clientDir: join(root, topDir, 'client'),
  };
}
