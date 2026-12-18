import { dirname, join } from 'pathslash';
import type { ProjectPaths } from '../project-paths.ts';
import { listDirectoryFiles } from '../project/source-tree.ts';
import { DIRECTORY_MIDDLEWARE_FILES } from '../shared/convention-files.ts';

export type DirectoryMiddlewareScan = {
  chains: Record<string, Array<string>>;
  diagnostic?: string;
};

export function scanDirectoryMiddleware(
  paths: ProjectPaths,
  routes: ReadonlyArray<{ filePath: string }>,
): DirectoryMiddlewareScan | undefined {
  const guards = new Map<string, string | undefined>();
  let diagnostic: string | undefined;
  const lookup = (dir: string) => {
    if (!guards.has(dir)) {
      // Compare the directory entries themselves so casing is identical on every filesystem.
      const files = listDirectoryFiles(join(paths.routesDir, dir))
        .filter((name) => DIRECTORY_MIDDLEWARE_FILES.has(name))
        .sort()
        .map((name) => join(dir, name));
      if (files.length > 1) {
        diagnostic ??= `routes: multiple directory middleware files: ${files
          .map((file) => paths.sourceRelative(`routes/${file}`))
          .join(', ')}. Keep one _middleware file per directory.`;
      }
      guards.set(dir, files[0]);
    }
    return guards.get(dir);
  };
  const chains: DirectoryMiddlewareScan['chains'] = {};
  for (const { filePath } of routes) {
    const chain: Array<string> = [];
    let dir = dirname(filePath.replaceAll('\\', '/'));
    while (true) {
      const guard = lookup(dir);
      if (guard) {
        chain.push(guard);
      }
      if (dir === '.') {
        break;
      }
      dir = dirname(dir);
    }
    if (chain.length) {
      chains[filePath] = chain.reverse();
    }
  }
  return Object.keys(chains).length ? { chains, ...(diagnostic && { diagnostic }) } : undefined;
}
