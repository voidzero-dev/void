import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { parse } from 'jsonc-parser';
import { dirname, join, relative, resolve } from 'pathslash';
import { findDeclaredNames, GAP } from './declared-types.ts';

/** What makes Cloudflare's types global. `wrangler types` writes the second one, often not to Git. */
const GLOBAL_TYPES_SOURCE = /["'/]@cloudflare\/workers-types["'/]|worker-configuration/;
/** Packages that declare no global type with a name that the rule reports. */
const KNOWN_PACKAGE =
  /^(?:void|@void\/[^/]+|vite|vite-plus|node|astro|@astrojs\/cloudflare|@angular\/[^/]+|react-router|\$app)(?:[/:]|$)/;
const STYLESHEET = /\.(?:css|less|pcss|s[ac]ss|styl|stylus)(?:\?|$)/;
const SOURCE_FILE = /\.(?:[cm]?ts|tsx|vue|svelte|astro)$/;
const CONFIG_FILE = /^(?:package|tsconfig.*)\.json$/;
const TSCONFIG_FILE = /\/tsconfig[^/]*\.json$/;
/** Void writes `.void`. Its older versions wrote a reference to all of Cloudflare's types there. */
const SKIPPED_FOLDER = /^(?:node_modules|\.git|\.void)$/;

/** A string with a relative path, or the path of a reference, which can start without a dot. */
const RELATIVE_PATH =
  /["'`](?:[a-z]+:)?(\.\.?(?:[\\/][^"'`\n]*)?)["'`]|<reference\s[^>]*?\bpath\s*=\s*["']([^"'\n]*)["']/g;
/** A reference, or an import without names. An app uses these for a package's global types. */
const PACKAGE_GLOBALS = new RegExp(
  String.raw`(?:<reference\s[^>]*?\btypes\s*=\s*|\bimport${GAP}*)["']([^"'.][^"'\n]*)["']`,
  'g',
);

type AppTypes = { expiresAt: number; declared: ReadonlySet<string> | undefined };
const apps = new Map<string, AppTypes>();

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

/** Another branch of the repository, which isn't part of the app. */
function isWorktree(folder: string): boolean {
  const git = join(folder, '.git');
  return (
    existsSync(git) && statSync(git).isFile() && readFileSync(git, 'utf8').includes('/worktrees/')
  );
}

type AppFiles = { configs: Array<string>; sources: Array<string>; links: Array<string> };

function findFiles(folder: string, files: AppFiles): void {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const { name } = entry;
    const path = join(folder, name);
    if (SKIPPED_FOLDER.test(name)) {
      continue;
    }
    if (entry.isSymbolicLink()) {
      files.links.push(path);
    } else if (entry.isDirectory()) {
      if (!isWorktree(path)) {
        findFiles(path, files);
      }
    } else if (CONFIG_FILE.test(name)) {
      files.configs.push(path);
    } else if (SOURCE_FILE.test(name)) {
      files.sources.push(path);
    }
  }
}

function isOutside(root: string, path: string): boolean {
  return /^\.\.(?:\/|$)|^[a-z]:|(?:^|\/)node_modules\/[\w@]/i.test(relative(root, path));
}

type TypeScriptConfig = {
  extends?: string | Array<string>;
  compilerOptions?: { types?: Array<string> };
};

/** Whether `file` can bring in global types that the app's own files don't declare. */
function usesOtherTypes(root: string, file: string, source: string): boolean {
  if (GLOBAL_TYPES_SOURCE.test(source)) {
    return true;
  }
  const isPathOutside = (path: string) => isOutside(root, resolve(dirname(file), path));
  if (TSCONFIG_FILE.test(file)) {
    const config = (parse(source) ?? {}) as TypeScriptConfig;
    // The rule doesn't read a config with another name.
    const bases = [config.extends ?? []].flat();
    const types = [config.compilerOptions?.types ?? []].flat();
    const values = JSON.stringify(config).matchAll(/"(?:\$\{configDir\}\/)?([^"]*)"/g);
    return (
      bases.some((base) => !KNOWN_PACKAGE.test(base) && !/^\..*\/tsconfig[^/]*$/.test(base)) ||
      types.some((name) => !KNOWN_PACKAGE.test(name) && !name.startsWith('.')) ||
      [...values].some(([, value = '']) => isPathOutside(value))
    );
  }
  return (
    [...source.matchAll(RELATIVE_PATH)].some(([, path, reference]) =>
      isPathOutside(path ?? reference ?? ''),
    ) ||
    [...source.matchAll(PACKAGE_GLOBALS)].some(
      ([, name = '']) => !KNOWN_PACKAGE.test(name) && !STYLESHEET.test(name),
    )
  );
}

function readTypes(root: string): ReadonlySet<string> | undefined {
  const files: AppFiles = { configs: [], sources: [], links: [] };
  const declared = new Set<string>();
  try {
    findFiles(root, files);
    const target = realpathSync(root);
    if (files.links.some((link) => isOutside(target, realpathSync(link)))) {
      return undefined;
    }
    // A config file often ends the search, before all sources are read.
    for (const file of [...files.configs, ...files.sources]) {
      const source = readFileSync(file, 'utf8');
      if (usesOtherTypes(root, file, source)) {
        return undefined;
      }
      for (const name of findDeclaredNames(source)) {
        declared.add(name);
      }
    }
  } catch {
    // A file that the rule can't read could declare any type.
    return undefined;
  }
  return declared;
}

/**
 * The names of the types that the app and the other packages of its repository declare. It's `undefined`
 * if the app can have other global types, so that a missing name may not be Cloudflare's.
 */
export function findAppTypes(packageRoot: string): ReadonlySet<string> | undefined {
  const root = findWorkspaceRoot(packageRoot);
  let types = apps.get(root);
  const start = Date.now();
  if (!types || start > types.expiresAt) {
    const declared = readTypes(root);
    // An editor sees a change after a second. A large repository takes seconds to read, so a lint run
    // reads it once.
    types = { declared, expiresAt: Date.now() + Math.max(1000, 20 * (Date.now() - start)) };
    apps.set(root, types);
  }
  return types.declared;
}
