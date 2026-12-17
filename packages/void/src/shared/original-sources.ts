import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative } from 'pathslash';

/**
 * A Worker build's original sources: the files its source maps list, with their text. A managed
 * deploy stores them with the deployment, where security scans read them, and later checks
 * such as build verification can too.
 */
export type WorkerOriginalSources = {
  version: 1;
  /** Keyed by the map's path under the Worker directory. */
  maps: Record<string, WorkerOriginalSourceMap>;
};

export type WorkerOriginalSourceMap = {
  sources: Array<string>;
  sourcesContent: Array<string | null>;
  sourceRoot?: string;
};

/**
 * Where a Worker build keeps its original sources: beside the Worker directory, so neither a
 * native nor a managed deploy uploads them as a module.
 */
export function workerOriginalSourcesPath(workerDir: string): string {
  return `${workerDir.replace(/\/+$/, '')}.original-sources.json`;
}

/** Where each Worker environment's build leaves its original sources for the Worker's artifact. */
export function pendingOriginalSourcesDir(root: string): string {
  return join(root, '.void', 'original-sources');
}

/**
 * Merge what each environment left in `pendingOriginalSourcesDir` for the maps inside `bundleDir`,
 * which holds the child environments' output too, and remove the pending files.
 */
export function collectOriginalSources(root: string, bundleDir: string): WorkerOriginalSources {
  const pending = pendingOriginalSourcesDir(root);
  const maps: WorkerOriginalSources['maps'] = {};
  let names: Array<string> = [];
  try {
    // Sorted, so the file and its hash are the same on every machine.
    names = readdirSync(pending).sort();
  } catch {
    // No environment emitted source maps.
  }
  for (const name of names) {
    const { outDir, maps: environmentMaps } = JSON.parse(
      readFileSync(join(pending, name), 'utf8'),
    ) as { outDir: string; maps: WorkerOriginalSources['maps'] };
    for (const [fileName, map] of Object.entries(environmentMaps)) {
      const path = relative(bundleDir, join(outDir, fileName));
      // A file left by an earlier build names a map this build may not have.
      if (!path.startsWith('../') && !isAbsolute(path) && existsSync(join(bundleDir, path))) {
        maps[path] = map;
      }
    }
  }
  rmSync(pending, { recursive: true, force: true });
  return { version: 1, maps };
}
