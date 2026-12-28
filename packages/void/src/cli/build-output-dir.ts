import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'pathslash';
import { writeFileAtomic } from '../shared/atomic-write.ts';
import type { FrameworkPreset } from './preset.ts';

/**
 * Where a build put its files. Vite writes them below its own root, which can be a folder inside the
 * app, and only the build knows the resolved Vite config.
 */
export type BuildOutputDirs = {
  /** The Worker or Node.js server. */
  serverDir: string;
  /** The files for the browser. */
  clientDir: string;
  /** Vite's root, which has the `.cloudflare/output` of a Cloudflare build. */
  viteRoot: string;
};

function recordPath(root: string): string {
  return join(root, '.void', 'build-output.json');
}

/** Saves where a build put its files, for commands that don't load the Vite config. */
export function recordBuildOutputDirs(root: string, dirs: BuildOutputDirs): void {
  const path = recordPath(root);
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(
    path,
    JSON.stringify({
      serverDir: relative(root, dirs.serverDir),
      clientDir: relative(root, dirs.clientDir),
      viteRoot: relative(root, dirs.viteRoot),
    }),
  );
}

/** Where the last build put its files, or Vite's defaults when it left no record. */
export function readBuildOutputDirs(root: string): BuildOutputDirs {
  const path = recordPath(root);
  if (existsSync(path)) {
    const dirs = JSON.parse(readFileSync(path, 'utf8')) as BuildOutputDirs;
    return {
      serverDir: join(root, dirs.serverDir),
      clientDir: join(root, dirs.clientDir),
      viteRoot: join(root, dirs.viteRoot),
    };
  }
  const distDir = join(root, 'dist');
  const serverDirs = ['ssr', 'rsc', 'server'].map((name) => join(distDir, name));
  return {
    serverDir: serverDirs.find((dir) => existsSync(dir)) ?? serverDirs[0],
    clientDir: join(distDir, 'client'),
    viteRoot: root,
  };
}

/**
 * The folders that a deploy reads: the ones of a framework's preset, or where the build of a Void app
 * put its files. Throws when they don't exist.
 */
export function resolveBuildOutputDirs(
  root: string,
  fwPreset?: FrameworkPreset,
  buildCommand?: string,
): BuildOutputDirs {
  const dirs = readBuildOutputDirs(root);
  if (!fwPreset) {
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
    ...dirs,
    serverDir: join(root, fwPreset.workerDir),
    clientDir: join(root, topDir, 'client'),
  };
}
