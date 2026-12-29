import { existsSync, globSync, readFileSync } from 'node:fs';
import { dirname, join } from 'pathslash';

/** It also matches a comment such as `the interface R2Bucket`. The rule then misses a type. */
const DECLARATION = /\b(?:(?:interface|class|enum|namespace|import)\s+(\w+)|type\s+(\w+)\s*[<=])/g;
/** What makes Cloudflare's types global. `wrangler types` writes the second one, often not to Git. */
const GLOBAL_TYPES_SOURCE = /["']@cloudflare\/workers-types["'/]|worker-configuration/;
/** The file types whose declarations count. */
const SOURCE_FILES = '*.{ts,tsx,mts,cts,vue,svelte,astro}';
/** A lint run reads the files once or a few times, and an editor sees a change after this time. */
const MAX_AGE_MS = 1000;

type WorkspaceTypes = { readAt: number; declared: ReadonlySet<string> | undefined };
const workspaces = new Map<string, WorkspaceTypes>();

export function findPackageRoot(directory: string): string | undefined {
  if (existsSync(join(directory, 'package.json'))) {
    return directory;
  }
  const parent = dirname(directory);
  return parent === directory ? undefined : findPackageRoot(parent);
}

function isWorkspaceRoot(packageRoot: string): boolean {
  return (
    existsSync(join(packageRoot, 'pnpm-workspace.yaml')) ||
    /"workspaces"\s*:/.test(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
  );
}

/**
 * The highest folder with a `package.json` in the repository, because an app can use the types of
 * the packages next to it. The repository itself can be a home folder with unrelated apps.
 * Without Git, only the workspace setting shows which packages belong together.
 */
function findWorkspaceRoot(packageRoot: string): string {
  let highest = packageRoot;
  let workspace = packageRoot;
  for (let folder = packageRoot; ; folder = dirname(folder)) {
    if (existsSync(join(folder, 'package.json'))) {
      highest = folder;
      workspace = isWorkspaceRoot(folder) ? folder : workspace;
    }
    if (existsSync(join(folder, '.git'))) {
      return highest;
    }
    if (dirname(folder) === folder) {
      return workspace;
    }
  }
}

function readDeclaredTypes(root: string): ReadonlySet<string> | undefined {
  const declared = new Set<string>();
  // `*` skips names that start with a dot, and frameworks write declarations to such a folder.
  const files = globSync(
    [
      `**/${SOURCE_FILES}`,
      `**/.${SOURCE_FILES}`,
      `**/.*/**/${SOURCE_FILES}`,
      '**/{package,tsconfig*}.json',
    ],
    {
      cwd: root,
      // A folder with its own `.git` is another repository, or a worktree with another branch.
      exclude: ({ name, parentPath }) =>
        name === 'node_modules' || name === '.git' || existsSync(join(parentPath, name, '.git')),
      withFileTypes: true,
    },
  );
  for (const file of files) {
    // The folder of a route can have a name such as `feed.ts`.
    if (!file.isFile()) {
      continue;
    }
    const source = readFileSync(join(file.parentPath, file.name), 'utf8');
    if (GLOBAL_TYPES_SOURCE.test(source)) {
      return undefined;
    }
    for (const [, name, alias = ''] of source.matchAll(DECLARATION)) {
      declared.add(name ?? alias);
    }
  }
  return declared;
}

/**
 * The names of all types that the package in `packageRoot` and the other packages of its repository
 * declare. It's `undefined` if one of them can make Cloudflare's types global.
 */
export function findDeclaredTypes(packageRoot: string): ReadonlySet<string> | undefined {
  const root = findWorkspaceRoot(packageRoot);
  let types = workspaces.get(root);
  if (!types || Date.now() - types.readAt > MAX_AGE_MS) {
    const declared = readDeclaredTypes(root);
    types = { declared, readAt: Date.now() };
    workspaces.set(root, types);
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
