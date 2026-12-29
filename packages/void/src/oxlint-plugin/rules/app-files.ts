import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'pathslash';

/** It also matches a comment such as `the interface R2Bucket`. The rule then misses a type. */
const DECLARATION = /\b(?:(?:interface|class|enum|namespace|import)\s+(\w+)|type\s+(\w+)\s*[<=])/g;
/** `declare global { export type { Bucket as R2Bucket } }`, as `unplugin-auto-import` writes it. */
const EXPORT_LIST = /\bexport\s+(?:type\s+)?\{[^}]*\}/g;
/** What makes Cloudflare's types global. `wrangler types` writes the second one, often not to Git. */
const GLOBAL_TYPES_SOURCE = /["']@cloudflare\/workers-types["'/]|worker-configuration/;
const SOURCE_FILE = /\.(?:[cm]?ts|tsx|vue|svelte|astro)$/;
const CONFIG_FILE = /^(?:package|tsconfig.*)\.json$/;

type WorkspaceTypes = { expiresAt: number; declared: ReadonlySet<string> | undefined };
const workspaces = new Map<string, WorkspaceTypes>();

export function findPackageRoot(directory: string): string | undefined {
  if (existsSync(join(directory, 'package.json'))) {
    return directory;
  }
  const parent = dirname(directory);
  return parent === directory ? undefined : findPackageRoot(parent);
}

/** A pnpm workspace doesn't need a `package.json` at its root. */
function isWorkspaceRoot(folder: string): boolean {
  const manifest = join(folder, 'package.json');
  return (
    existsSync(join(folder, 'pnpm-workspace.yaml')) ||
    (existsSync(manifest) && /"workspaces"\s*:/.test(readFileSync(manifest, 'utf8')))
  );
}

/**
 * The highest package or workspace in the repository, because an app can use the types of
 * the packages next to it. The repository itself can be a home folder with unrelated apps.
 * Without Git, only the workspace setting shows which packages belong together.
 */
function findWorkspaceRoot(packageRoot: string): string {
  let highest = packageRoot;
  let workspace = packageRoot;
  for (let folder = packageRoot; ; folder = dirname(folder)) {
    if (isWorkspaceRoot(folder)) {
      highest = folder;
      workspace = folder;
    } else if (existsSync(join(folder, 'package.json'))) {
      highest = folder;
    }
    if (existsSync(join(folder, '.git'))) {
      return highest;
    }
    if (dirname(folder) === folder) {
      return workspace;
    }
  }
}

/** What `read` returns, or nothing if a build has just removed the file, or it isn't readable. */
function readIfPossible<Content>(read: () => Content): Content | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

function findFiles(folder: string, configs: Array<string>, sources: Array<string>): void {
  for (const entry of readIfPossible(() => readdirSync(folder, { withFileTypes: true })) ?? []) {
    const { name } = entry;
    const path = join(folder, name);
    if (!entry.isDirectory()) {
      if (CONFIG_FILE.test(name)) {
        configs.push(path);
      } else if (SOURCE_FILE.test(name)) {
        sources.push(path);
      }
      // A folder with its own `.git` is another repository, or a worktree with another branch.
    } else if (name !== 'node_modules' && name !== '.git' && !existsSync(join(path, '.git'))) {
      findFiles(path, configs, sources);
    }
  }
}

function readDeclaredTypes(root: string): ReadonlySet<string> | undefined {
  const declared = new Set<string>();
  const configs: Array<string> = [];
  const sources: Array<string> = [];
  findFiles(root, configs, sources);
  // A config file often ends the search, before all sources are read.
  for (const file of [...configs, ...sources]) {
    const source = readIfPossible(() => readFileSync(file, 'utf8')) ?? '';
    if (GLOBAL_TYPES_SOURCE.test(source)) {
      return undefined;
    }
    for (const [, name, alias = ''] of source.matchAll(DECLARATION)) {
      declared.add(name ?? alias);
    }
    if (/\bdeclare\s+global\b/.test(source)) {
      for (const [list] of source.matchAll(EXPORT_LIST)) {
        for (const name of list.match(/\w+/g) ?? []) {
          declared.add(name);
        }
      }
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
  const start = Date.now();
  if (!types || start > types.expiresAt) {
    const declared = readDeclaredTypes(root);
    const end = Date.now();
    // An editor sees a change after a second. A large repository takes seconds to read, so a lint run
    // reads it once.
    types = { declared, expiresAt: end + Math.max(1000, 20 * (end - start)) };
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
