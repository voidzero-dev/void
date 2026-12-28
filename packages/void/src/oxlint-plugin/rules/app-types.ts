import { existsSync, globSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'pathslash';
import { knowsImports, knowsProgram, SKIPPED_FOLDER } from './program-files.ts';

type Module = typeof import('vite');
type Statement = ReturnType<Module['parseSync']>['program']['body'][number];
/** The names of the types that a file declares, by where the app can use them. */
type DeclaredTypes = { global: Set<string>; local: Set<string> };
type SourceFile = {
  path: string;
  modified: number;
  source: string;
  types?: DeclaredTypes | 'unknown';
};

const COMPONENT = /\.(?:vue|svelte|astro)$/;
const BUILT_SCRIPT = /(?:^|[/\\])dist[/\\].*\.[cm]?jsx?$/;
/** By path. An editor keeps the plugin running, so a file is read again after a change. */
const sourceFiles = new Map<string, SourceFile>();

/** Loads Vite, so a rule only calls it for a file that it could report. */
export function parse(path: string, source: string): ReturnType<Module['parseSync']> {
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

export function findPackageRoot(directory: string): string | undefined {
  if (existsSync(join(directory, 'package.json'))) {
    return directory;
  }
  const parent = dirname(directory);
  return parent === directory ? undefined : findPackageRoot(parent);
}

function readSourceFile(path: string): Array<SourceFile> {
  const stats = statSync(path, { throwIfNoEntry: false });
  // The folder of a route can have a name such as `feed.ts`.
  if (!stats?.isFile()) {
    return [];
  }
  let file = sourceFiles.get(path);
  if (file?.modified !== stats.mtimeMs) {
    file = { path, modified: stats.mtimeMs, source: readFileSync(path, 'utf8') };
    sourceFiles.set(path, file);
  }
  return [file];
}

function readPackageFiles(root: string): Array<SourceFile> {
  // A pattern skips folders that start with a dot, and Nuxt declares its auto-imports in one.
  return globSync(['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,vue,svelte,astro}', '.*/**/*.d.ts'], {
    cwd: root,
    exclude: (path) => SKIPPED_FOLDER.test(path),
  }).flatMap((path) => (BUILT_SCRIPT.test(path) ? [] : readSourceFile(join(root, path))));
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
    } else if (declaration.type === 'TSNamespaceExportDeclaration') {
      types.global.add(declaration.id.name);
    } else if ('id' in declaration && declaration.id?.type === 'Identifier') {
      types[scope].add(declaration.id.name);
    }
  }
}

function readTypes(file: SourceFile): DeclaredTypes | 'unknown' {
  if (!file.types) {
    const { path, source } = file;
    const isComponent = COMPONENT.test(path);
    file.types = { global: new Set(), local: new Set() };
    // The parser can't read a component, and doesn't return the types in a JavaScript comment.
    if (
      /@(?:typedef|callback|enum)\b/.test(source) ||
      (isComponent && /\bdeclare\s+global\b/.test(source))
    ) {
      file.types = 'unknown';
    } else if (!isComponent) {
      const parsed = parse(path, source);
      const scope = isModule(path, source, parsed) ? 'local' : 'global';
      collectTypes(parsed.program.body, scope, file.types);
      if (parsed.errors.length > 0) {
        file.types = 'unknown';
      }
    }
  }
  return file.types;
}

/**
 * Where the package around `filename` declares each of the types `names`, if it does. It's
 * `undefined` if the app could have a global type that the rule can't see.
 */
export function findInPackage(
  filename: string,
  names: Array<string>,
): Map<string, keyof DeclaredTypes> | undefined {
  const root = findPackageRoot(dirname(filename));
  if (root === undefined || !knowsProgram(root, filename)) {
    return undefined;
  }
  const found = new Map<string, keyof DeclaredTypes>();
  for (const file of readPackageFiles(root)) {
    if (!knowsImports(root, file.path, file.source)) {
      return undefined;
    }
    for (const name of names) {
      if (!file.source.includes(name)) {
        continue;
      }
      const types = readTypes(file);
      if (types === 'unknown' || types.global.has(name)) {
        found.set(name, 'global');
      } else if (types.local.has(name) && !found.has(name)) {
        found.set(name, 'local');
      }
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
