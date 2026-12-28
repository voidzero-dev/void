import { existsSync, globSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'pathslash';

type Module = typeof import('vite');
type Program = ReturnType<Module['parseSync']>['program'];
type SourceFile = { path: string; source: string; globals?: ReadonlySet<string> };

const packageRoots = new Map<string, string | undefined>();
const globalFiles = new Map<string, Array<SourceFile>>();

/** Loaded only for an app that uses the name of a Cloudflare type without an import. */
function parse(path: string, source: string): Program {
  const { parseSync } = createRequire(import.meta.url)('vite') as Module;
  return parseSync(path, source).program;
}

/** Whether the file is a module. The top-level types of any other file are global. */
export function isModule({
  body,
}: {
  body: ReadonlyArray<{ type: string; moduleReference?: { type: string } }>;
}): boolean {
  return body.some(
    (statement) =>
      /^(?:Import|Export)/.test(statement.type) ||
      statement.type === 'TSExportAssignment' ||
      (statement.type === 'TSImportEqualsDeclaration' &&
        statement.moduleReference?.type === 'TSExternalModuleReference'),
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

/** The files of a package that can declare global types. */
function readGlobalFiles(root: string): Array<SourceFile> {
  let files = globalFiles.get(root);
  if (!files) {
    // A pattern skips folders that start with a dot, and Nuxt declares its auto-imports in one.
    files = globSync(['**/*.{ts,tsx,mts,cts}', '.*/**/*.d.ts'], {
      cwd: root,
      exclude: (path) =>
        /(?:^|[/\\])(?:node_modules|dist|\.git|\.output|\.wrangler)$/.test(path) ||
        // Another package of the monorepo.
        existsSync(join(root, path, 'package.json')),
    })
      .map((path) => ({ path, source: readFileSync(join(root, path), 'utf8') }))
      .filter(
        ({ source }) =>
          /\bdeclare\s+global\b/.test(source) || !/^\s*(?:import|export)\b/m.test(source),
      );
    globalFiles.set(root, files);
  }
  return files;
}

/** The global names that a file adds: all of a script's, or those in `declare global`. */
function readGlobals(file: SourceFile): ReadonlySet<string> {
  if (file.globals) {
    return file.globals;
  }
  const program = parse(file.path, file.source);
  const declarations = isModule(program) ? [] : [...program.body];
  for (const statement of program.body) {
    if (statement.type === 'TSModuleDeclaration' && statement.kind === 'global') {
      declarations.push(...(statement.body?.body ?? []));
    }
  }
  const names = new Set<string>();
  for (const declaration of declarations) {
    if (declaration.type === 'ExportNamedDeclaration') {
      // Nuxt writes `export type { Name } from` for the types that it imports automatically.
      for (const { exported } of declaration.specifiers) {
        names.add(exported.type === 'Literal' ? exported.value : exported.name);
      }
    } else if ('id' in declaration && declaration.id?.type === 'Identifier') {
      names.add(declaration.id.name);
    }
  }
  file.globals = names;
  return names;
}

/** Whether the package around `filename` declares `name` as a global type. */
export function isGlobalInPackage(filename: string, name: string): boolean {
  const root = findPackageRoot(dirname(filename));
  return (
    root !== undefined &&
    readGlobalFiles(root).some((file) => file.source.includes(name) && readGlobals(file).has(name))
  );
}

function usesType(node: unknown, name: string): boolean {
  if (Array.isArray(node)) {
    return node.some((child) => usesType(child, name));
  }
  if (typeof node !== 'object' || node === null) {
    return false;
  }
  const { type, typeName } = node as { type?: string; typeName?: { name?: string } };
  return (
    (type === 'TSTypeReference' && typeName?.name === name) ||
    Object.values(node).some((child) => usesType(child, name))
  );
}

/**
 * Whether another script block of a Vue or Svelte component takes care of `name`: it declares or
 * imports it, or it comes first and uses it too. The blocks share their names, and oxlint checks
 * them one at a time.
 */
export function isHandledByOtherBlock(filename: string, block: string, name: string): boolean {
  if (!/\.(?:vue|svelte)$/.test(filename)) {
    return false;
  }
  const blocks = [
    ...readFileSync(filename, 'utf8').matchAll(/<script\b[^>]*>(?:\r?\n)?([\s\S]*?)<\/script>/g),
  ].map((match) => match[1] ?? '');
  const position = blocks.indexOf(block);
  const declaration = new RegExp(
    String.raw`\b(?:interface|type|class|enum|import|const|let|function)\s+${name}\b|[{,]\s*(?:type\s+)?(?:\w+\s+as\s+)?${name}\s*[,}]`,
  );
  return blocks.some(
    (other, index) =>
      index !== position &&
      (declaration.test(other) || (index < position && usesType(parse('block.tsx', other), name))),
  );
}
