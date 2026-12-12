import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative } from 'pathslash';

/** The original text a Worker's source maps listed, for security scans on managed deploys. */
export type WorkerScanSources = {
  version: 1;
  /** Keyed by the map's path under the Worker directory. */
  maps: Record<string, WorkerScanSourceMap>;
};

export type WorkerScanSourceMap = {
  sources: Array<string>;
  sourcesContent: Array<string | null>;
  sourceRoot?: string;
};

/**
 * Where a Worker build keeps the text its maps no longer carry: beside the Worker directory,
 * so neither a native nor a managed deploy uploads it as a module.
 */
export function workerScanSourcesPath(workerDir: string): string {
  return `${workerDir.replace(/\/+$/, '')}.scan-sources.json`;
}

/** Where each Worker environment's build leaves its maps' text for the Worker's artifact. */
export function pendingScanSourcesDir(root: string): string {
  return join(root, '.void', 'scan-sources');
}

/**
 * Merge what each environment left in `pendingScanSourcesDir` for the maps inside `bundleDir`,
 * which holds the child environments' output too, and remove the pending files.
 */
export function collectScanSources(root: string, bundleDir: string): WorkerScanSources {
  const pending = pendingScanSourcesDir(root);
  const maps: WorkerScanSources['maps'] = {};
  let names: Array<string> = [];
  try {
    names = readdirSync(pending);
  } catch {
    // No environment emitted source maps.
  }
  for (const name of names) {
    const { outDir, maps: environmentMaps } = JSON.parse(
      readFileSync(join(pending, name), 'utf8'),
    ) as { outDir: string; maps: WorkerScanSources['maps'] };
    for (const [fileName, map] of Object.entries(environmentMaps)) {
      const path = relative(bundleDir, join(outDir, fileName));
      if (!path.startsWith('../') && !isAbsolute(path)) {
        maps[path] = map;
      }
    }
  }
  rmSync(pending, { recursive: true, force: true });
  return { version: 1, maps };
}
