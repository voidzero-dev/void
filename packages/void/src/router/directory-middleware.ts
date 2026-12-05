import { statSync } from 'node:fs';
import { basename, dirname, join } from 'pathslash';
import type { ProjectPaths } from '../project-paths.ts';

const GUARD_NAMES = ['_middleware.ts', '_middleware.mts', '_middleware.js', '_middleware.mjs'];

export function isDirectoryMiddlewareFile(file: string): boolean {
  return GUARD_NAMES.includes(basename(file));
}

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
      const files = GUARD_NAMES.flatMap((name) => {
        const file = join(dir, name);
        return statSync(join(paths.routesDir, file), { throwIfNoEntry: false })?.isFile()
          ? [file]
          : [];
      });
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
