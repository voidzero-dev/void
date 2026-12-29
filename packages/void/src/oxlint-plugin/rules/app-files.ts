import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'pathslash';
import { readDeclaredTypes } from './declared-types.ts';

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

/**
 * The files that mention one of `names`, which few do. It's `undefined` if a file can make Cloudflare's
 * types global.
 */
function findMentions(
  root: string,
  names: ReadonlySet<string>,
): Array<{ file: string; source: string; mentioned: Array<string> }> | undefined {
  const anyName = new RegExp(String.raw`\b(?:${[...names].join('|')})\b`, 'g');
  const mentions: Array<{ file: string; source: string; mentioned: Array<string> }> = [];
  const configs: Array<string> = [];
  const sources: Array<string> = [];
  findFiles(root, configs, sources);
  // A config file often ends the search, before all sources are read.
  for (const file of [...configs, ...sources]) {
    const source = readIfPossible(() => readFileSync(file, 'utf8')) ?? '';
    if (GLOBAL_TYPES_SOURCE.test(source)) {
      return undefined;
    }
    const mentioned = SOURCE_FILE.test(file) ? source.match(anyName) : null;
    if (mentioned) {
      mentions.push({ file, source, mentioned });
    }
  }
  return mentions;
}

/**
 * Which of `names` the package in `packageRoot` and the other packages of its repository
 * declare. It's `undefined` if one of them can make Cloudflare's types global.
 */
export function findDeclaredTypes(
  packageRoot: string,
  names: ReadonlySet<string>,
): ReadonlySet<string> | undefined {
  const root = findWorkspaceRoot(packageRoot);
  let types = workspaces.get(root);
  const start = Date.now();
  if (!types || start > types.expiresAt) {
    const mentions = findMentions(root, names);
    // An editor sees a change after a second. A large repository takes seconds to read, so a lint run
    // reads it once.
    const validFor = Math.max(1000, 20 * (Date.now() - start));
    // A file with a syntax error can declare any name that it mentions.
    const declared = mentions?.flatMap(({ file, source, mentioned }) => [
      ...(readDeclaredTypes(file, source) ?? mentioned),
    ]);
    types = { declared: declared && new Set(declared), expiresAt: Date.now() + validFor };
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
