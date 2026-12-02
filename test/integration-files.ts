import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { integrationTimings } from './integration-timings.ts';

/** The directories whose test files form the `parallel-integration` project. */
export const integrationTestDirs: ReadonlyArray<string> = [
  'packages/void/test/integration',
  // Gated live-account e2e. Collected so it is skipped cleanly without credentials rather than
  // silently undiscovered; it runs only when its env vars are set.
  'packages/void/test/e2e',
  'packages/md/test/integration',
  'packages/react/test/integration',
  'packages/vue/test/integration',
  'packages/svelte/test/integration',
  'packages/solid/test/integration',
];

/** Every integration test file, relative to the workspace root, longest first. */
export function listIntegrationTestFiles(workspaceRoot: string): Array<string> {
  const duration = (file: string) => integrationTimings[file] ?? 5000;
  return integrationTestDirs
    .flatMap((dir) => listTestFiles(workspaceRoot, dir))
    .sort((a, b) => duration(b) - duration(a) || a.localeCompare(b));
}

// A cached task's inputs include the files it touches while loading the root config, which
// calls this. A recursive `readdirSync` stats every entry, so each integration test file became
// an input of every cached test task and one edited file reran them all. Typed directory
// entries come from the listings alone. Only a symbolic link needs a stat, to follow a linked
// directory as Vitest does.
function listTestFiles(workspaceRoot: string, dir: string): Array<string> {
  return readdirSync(join(workspaceRoot, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory() || (entry.isSymbolicLink() && isDirectory(join(workspaceRoot, path)))) {
      return listTestFiles(workspaceRoot, path);
    }
    return entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
