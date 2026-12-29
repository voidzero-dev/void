import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'pathslash';
import { isPathInside, realPathThroughMissing } from '../path-inside.ts';
import { writeFileAtomic } from '../shared/atomic-write.ts';
import { workerOriginalSourcesPath } from '../shared/original-sources.ts';
import type { FrameworkPreset } from './preset.ts';

/** Where a build put its files. Only the build knows, because the Vite config can move them. */
export type BuildOutputDirs = {
  /** The Worker or Node.js server. */
  serverDir: string;
  /** The files for the browser. */
  clientDir: string;
};

function recordPath(root: string): string {
  return join(root, '.void', 'build-output.json');
}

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

/** Saves where a build put its files, for commands that don't load the Vite config. */
export function recordBuildOutputDirs(root: string, dirs: BuildOutputDirs): void {
  const path = recordPath(root);
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(
    path,
    JSON.stringify({
      serverDir: relative(root, dirs.serverDir),
      clientDir: relative(root, dirs.clientDir),
    }),
  );
}

/** Where a build puts its files when the Vite config doesn't move them. */
const defaultServerDirs = (root: string): Array<string> =>
  ['ssr', 'rsc', 'server'].map((name) => join(root, 'dist', name));

const defaultClientDir = (root: string): string => join(root, 'dist/client');

/** Whether a folder has a file newer than `time`, apart from the folders in `skipped`. */
function hasFileNewerThan(
  directory: string,
  time: number,
  skipped: ReadonlyArray<string>,
): boolean {
  return (
    !skipped.includes(directory) &&
    existsSync(directory) &&
    readdirSync(directory, { withFileTypes: true }).some((entry) => {
      const path = join(directory, entry.name);
      return entry.isDirectory()
        ? hasFileNewerThan(path, time, skipped)
        : entry.isFile() && statSync(path).mtimeMs > time;
    })
  );
}

/**
 * Where the last build put its files, or Vite's defaults when it left no record. Read it after the
 * build: a build replaces a record that is out of date or damaged.
 */
export function readBuildOutputDirs(root: string): BuildOutputDirs {
  const path = recordPath(root);
  const serverDirs = defaultServerDirs(root);
  if (!existsSync(path)) {
    return {
      serverDir: serverDirs.find((dir) => existsSync(dir)) ?? serverDirs[0],
      clientDir: defaultClientDir(root),
    };
  }
  let dirs: BuildOutputDirs;
  try {
    const { serverDir, clientDir } = JSON.parse(readFileSync(path, 'utf8')) as BuildOutputDirs;
    dirs = { serverDir: join(root, serverDir), clientDir: join(root, clientDir) };
  } catch (error) {
    throw new Error(
      `Can't read ${relative(root, path)}, which says where the last build is. Build the app again. ${(error as Error).message}`,
      { cause: error },
    );
  }
  assertSeparateOutputDirs(root, dirs);
  // An older version of Void, or a framework, builds without writing a record.
  const recordedAt = statSync(path).mtimeMs;
  // Other tools can also use these folders, but only a Worker build writes `wrangler.json`.
  const pairs = serverDirs
    .filter((dir) => {
      const worker = statSync(join(dir, 'wrangler.json'), { throwIfNoEntry: false });
      return dir !== dirs.serverDir && worker !== undefined && worker.mtimeMs > recordedAt;
    })
    .map((dir) => [dirs.serverDir, dir]);
  // `build.outDir: 'dist/client'` puts the recorded folders in `dist/client/`, where a default build
  // puts its files.
  const clientDir = defaultClientDir(root);
  if (hasFileNewerThan(clientDir, recordedAt, [dirs.serverDir, dirs.clientDir])) {
    pairs.push([dirs.clientDir, clientDir]);
  }
  if (pairs.length > 0) {
    const [recorded, newer] = pairs[0].map((dir) => `${relative(root, dir)}/`);
    throw new Error(
      `Two folders have a build of this app: ${recorded}, where ${relative(root, path)} says the last one is, and ${newer}, which is newer. Delete ${recorded} and ${newer}, then build the app again.`,
    );
  }
  return dirs;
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
