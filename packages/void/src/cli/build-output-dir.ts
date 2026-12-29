import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'pathslash';
import { writeFileAtomic } from '../shared/atomic-write.ts';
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
  // An older version of Void, or another tool, builds without writing a record.
  const recordedAt = statSync(path).mtimeMs;
  // `build.outDir: 'dist/client'` puts the recorded folders in `dist/client/`, where a default build
  // puts its files.
  const recordedDirs = [dirs.serverDir, dirs.clientDir];
  const defaults = [
    ...serverDirs.map((dir) => [dirs.serverDir, dir]),
    [dirs.clientDir, defaultClientDir(root)],
  ];
  for (const pair of defaults) {
    if (hasFileNewerThan(pair[1], recordedAt, recordedDirs)) {
      const [recorded, newer] = pair.map((dir) => relative(root, dir));
      throw new Error(
        `Two folders have a build of this app: ${recorded}/, where ${relative(root, path)} says the last one is, and ${newer}/, which is newer. Build the app again. To use ${newer}/ without a build, delete ${relative(root, path)}.`,
      );
    }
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
