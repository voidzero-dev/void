import { existsSync, globSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'pathslash';

type Module = typeof import('vite');
type Statement = ReturnType<Module['parseSync']>['program']['body'][number];
/** The names of the types that a file declares, by where the app can use them. */
type DeclaredTypes = { global: Set<string>; local: Set<string> };
type SourceFile = { path: string; source: string; types?: DeclaredTypes | 'unknown' };

const COMPONENT = /\.(?:vue|svelte|astro)$/;
const packageRoots = new Map<string, string | undefined>();
const packageFiles = new Map<string, Array<SourceFile>>();
const configuredFolders = new Map<string, boolean>();

/** Loaded only for an app that uses the name of a Cloudflare type without an import. */
function parse(path: string, source: string): ReturnType<Module['parseSync']> {
  const { parseSync } = createRequire(import.meta.url)('vite') as Module;
  return parseSync(path, source);
}

/** Whether the types in a file are local to it. The types of any other file are global. */
export function isModule(
  path: string,
  source: string,
  parsed: ReturnType<typeof parse> = parse(path, source),
): boolean {
  return (
    COMPONENT.test(path) ||
    // TypeScript treats these as modules even if they have no import or export.
    (/\.[cm]ts$/.test(path) && !/\.d\.[cm]ts$/.test(path)) ||
    parsed.module.hasModuleSyntax
  );
}

function findPackageRoot(directory: string): string | undefined {
  if (!packageRoots.has(directory)) {
    const parent = dirname(directory);
    const root = existsSync(join(directory, 'package.json'))
      ? directory
      : parent === directory
        ? undefined
        : findPackageRoot(parent);
    packageRoots.set(directory, root);
  }
  return packageRoots.get(directory);
}

function readPackageFiles(root: string): Array<SourceFile> {
  let files = packageFiles.get(root);
  if (!files) {
    // A pattern skips folders that start with a dot, and Nuxt declares its auto-imports in one.
    files = globSync(['**/*.{ts,tsx,mts,cts,vue,svelte,astro}', '.*/**/*.d.ts'], {
      cwd: root,
      exclude: (path) =>
        /(?:^|[/\\])(?:node_modules|dist|\.git|\.output|\.wrangler)$/.test(path) ||
        // Another package of the monorepo.
        existsSync(join(root, path, 'package.json')),
    }).flatMap((path) =>
      // The folder of a route can have a name such as `feed.ts`.
      statSync(join(root, path), { throwIfNoEntry: false })?.isFile()
        ? [{ path, source: readFileSync(join(root, path), 'utf8') }]
        : [],
    );
    packageFiles.set(root, files);
  }
  return files;
}

/** Whether a `tsconfig.json` for the folder makes all of Cloudflare's types global. */
export function hasCloudflareGlobals(folder: string): boolean {
  let hasGlobals = configuredFolders.get(folder);
  if (hasGlobals === undefined) {
    const parent = dirname(folder);
    hasGlobals =
      globSync('tsconfig*.json', { cwd: folder }).some((name) =>
        readFileSync(join(folder, name), 'utf8').includes('@cloudflare/workers-types'),
      ) ||
      (parent !== folder && hasCloudflareGlobals(parent));
    configuredFolders.set(folder, hasGlobals);
  }
  return hasGlobals;
}

/** Collects the types that `statements` declare, also in the `declare global` blocks inside. */
function collectTypes(
  statements: ReadonlyArray<Statement>,
  scope: keyof DeclaredTypes,
  types: DeclaredTypes,
): void {
  for (const statement of statements) {
    if (
      statement.type === 'TSModuleDeclaration' &&
      (statement.kind === 'global' || statement.id.type === 'Literal')
    ) {
      const inner = statement.kind === 'global' ? 'global' : 'local';
      collectTypes(statement.body?.body ?? [], inner, types);
      continue;
    }
    const declaration =
      statement.type === 'ExportNamedDeclaration' && statement.declaration
        ? statement.declaration
        : statement;
    if (declaration.type === 'ExportNamedDeclaration') {
      // Nuxt writes `export type { Name } from` for the types that it imports automatically.
      // In a module, an export with the same name comes from an import or from a type in the file.
      for (const { local, exported } of declaration.specifiers) {
        const name = exported.type === 'Literal' ? exported.value : exported.name;
        if (scope === 'global' || local.type === 'Literal' || local.name !== name) {
          types[scope].add(name);
        }
      }
    } else if ('id' in declaration && declaration.id?.type === 'Identifier') {
      types[scope].add(declaration.id.name);
    }
  }
}

function readTypes(file: SourceFile): DeclaredTypes | 'unknown' {
  if (!file.types) {
    const { path, source } = file;
    const parsed = parse(path, source);
    const types = { global: new Set<string>(), local: new Set<string>() };
    collectTypes(parsed.program.body, isModule(path, source, parsed) ? 'local' : 'global', types);
    file.types = parsed.errors.length > 0 ? 'unknown' : types;
  }
  return file.types;
}

/**
 * How the package around `filename` declares a type with this name, if it does. It's `global` too
 * if a file can't be read and could declare it.
 */
export function findInPackage(filename: string, name: string): keyof DeclaredTypes | undefined {
  const root = findPackageRoot(dirname(filename));
  const files = root === undefined ? [] : readPackageFiles(root);
  let found: keyof DeclaredTypes | undefined;
  for (const file of files) {
    if (/<reference\s+types=["']@cloudflare\/workers-types/.test(file.source)) {
      return 'global';
    }
    if (!file.source.includes(name)) {
      continue;
    }
    if (COMPONENT.test(file.path)) {
      // The parser can't read a component. Its `declare global` could have the name.
      if (/\bdeclare\s+global\b/.test(file.source)) {
        return 'global';
      }
      continue;
    }
    const types = readTypes(file);
    if (types === 'unknown' || types.global.has(name)) {
      return 'global';
    }
    if (types.local.has(name)) {
      found = 'local';
    }
  }
  return found;
}

/**
 * A Vue or Svelte component without `block`. Its script blocks share their names, and an attribute
 * can declare type parameters for them. oxlint checks one block at a time.
 */
export function readOtherParts(
  filename: string,
  block: string,
): { text: string; hasScript: boolean } | undefined {
  if (!/\.(?:vue|svelte)$/.test(filename)) {
    return undefined;
  }
  const component = readFileSync(filename, 'utf8');
  return {
    text: component.replace(block, () => ''),
    hasScript: component.split('<script').length > 2,
  };
}
