import { existsSync, globSync, readFileSync } from 'node:fs';
import { dirname, join } from 'pathslash';

const DECLARATION =
  /(?:^|[;{}])\s*(?:(?:export|declare|default|abstract|const|as)\s+)*(?:(?:interface|class|enum|namespace)\s+|type\s+(?=\w+\s*[<=]))(\w+)/gm;
const GLOBAL_TYPES_PACKAGE = /["']@cloudflare\/workers-types["'/]/;
/** A lint run reads a package once or a few times, and an editor sees a change after this time. */
const MAX_AGE_MS = 1000;

type PackageTypes = { readAt: number; declared: ReadonlySet<string> | undefined };
const packages = new Map<string, PackageTypes>();

export function findPackageRoot(directory: string): string | undefined {
  if (existsSync(join(directory, 'package.json'))) {
    return directory;
  }
  const parent = dirname(directory);
  return parent === directory ? undefined : findPackageRoot(parent);
}

/** Whether a `package.json` between `directory` and the root of the repository names the package. */
function dependsOnGlobalTypes(directory: string): boolean {
  const manifest = join(directory, 'package.json');
  if (existsSync(manifest) && GLOBAL_TYPES_PACKAGE.test(readFileSync(manifest, 'utf8'))) {
    return true;
  }
  const parent = dirname(directory);
  return (
    parent !== directory && !existsSync(join(directory, '.git')) && dependsOnGlobalTypes(parent)
  );
}

function readDeclaredTypes(root: string): ReadonlySet<string> | undefined {
  if (dependsOnGlobalTypes(root)) {
    return undefined;
  }
  const declared = new Set<string>();
  // A pattern skips folders that start with a dot, and frameworks write declarations to one.
  const files = globSync(
    ['**/*.{ts,tsx,mts,cts,vue,svelte,astro}', '**/.*/**/*.ts', '**/tsconfig*.json'],
    {
      cwd: root,
      exclude: ({ name }) => name === 'node_modules' || name === '.git',
      withFileTypes: true,
    },
  );
  for (const file of files) {
    // The folder of a route can have a name such as `feed.ts`.
    if (!file.isFile()) {
      continue;
    }
    const source = readFileSync(join(file.parentPath, file.name), 'utf8');
    if (GLOBAL_TYPES_PACKAGE.test(source)) {
      return undefined;
    }
    for (const [, name = ''] of source.matchAll(DECLARATION)) {
      declared.add(name);
    }
  }
  return declared;
}

/**
 * The names of all types that the package in `root` declares. It's `undefined` if the app uses
 * `@cloudflare/workers-types`, which can make Cloudflare's types global.
 */
export function findDeclaredTypes(root: string): ReadonlySet<string> | undefined {
  let types = packages.get(root);
  if (!types || Date.now() - types.readAt > MAX_AGE_MS) {
    const declared = readDeclaredTypes(root);
    types = { declared, readAt: Date.now() };
    packages.set(root, types);
  }
  return types.declared;
}

/**
 * A Vue or Svelte component without `block`. Its script blocks share their names, and an attribute
 * can declare type parameters for them. oxlint checks one block at a time.
 */
export function readOtherParts(filename: string, block: string): string {
  return /\.(?:vue|svelte)$/.test(filename)
    ? readFileSync(filename, 'utf8').replace(block, () => '')
    : '';
}
