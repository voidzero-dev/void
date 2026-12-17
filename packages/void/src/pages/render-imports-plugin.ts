import { existsSync, readFileSync } from 'node:fs';
import MagicString from 'magic-string';
import { dirname, isAbsolute, relative } from 'pathslash';
import { normalizePath, parseSync } from 'vite';
import type { Plugin, Rollup } from 'vite';
import { asAstProgram, isIdentifier, isMemberExpression, moduleExportName } from '../shared/ast.ts';
import type { AstNode } from '../shared/ast.ts';

const RECORD_IMPORT = '__voidRecordRenderImport';
const RECORD_LAZY = '__voidRecordLazy';
const TRANSFORMED_FILE_RE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;
const SERVER_ONLY_RE = /\.server\.[^/]+$/;

type ParsedModule = ReturnType<typeof parseSync>;
type DynamicImport = ParsedModule['module']['dynamicImports'][number];

function stringLiteralValue(source: string): string | undefined {
  const quote = source[0];
  if ((quote !== '"' && quote !== "'" && quote !== '`') || source.at(-1) !== quote) {
    return undefined;
  }
  const value = source.slice(1, -1);
  return /[\\'"`]|\$\{/.test(value) ? undefined : value;
}

const owningPackageNames = new Map<string, string | undefined>();

/** The `name` in the nearest `package.json` above `directory`. */
function owningPackageName(directory: string): string | undefined {
  if (owningPackageNames.has(directory)) {
    return owningPackageNames.get(directory);
  }
  let name: string | undefined;
  const manifest = `${directory}/package.json`;
  if (existsSync(manifest)) {
    try {
      name = (JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string }).name;
    } catch {
      name = undefined;
    }
  } else if (dirname(directory) !== directory) {
    name = owningPackageName(dirname(directory));
  }
  owningPackageNames.set(directory, name);
  return name;
}

/**
 * App code only: not packages, virtual modules or server-only files. Code outside the app root
 * counts too, such as a linked workspace package, except Void's own packages, which link that
 * way in Void's repository.
 */
function parseAppModule(code: string, id: string, root: string): ParsedModule | undefined {
  const file = normalizePath(id.split('?', 1)[0]);
  if (
    !isAbsolute(file) ||
    file.includes('/node_modules/') ||
    !TRANSFORMED_FILE_RE.test(file) ||
    SERVER_ONLY_RE.test(file)
  ) {
    return undefined;
  }
  if (!file.startsWith(normalizePath(root) + '/')) {
    const name = owningPackageName(dirname(file));
    if (name === 'void' || name?.startsWith('@void/')) {
      return undefined;
    }
  }
  try {
    const parsed = parseSync(file, code, { lang: 'js' });
    return parsed.errors.length > 0 ? undefined : parsed;
  } catch {
    return undefined;
  }
}

/**
 * What a rewritten module imports the recording from. A module outside the app root, such as a
 * linked workspace package, may not depend on Void, so it imports what the app root resolves.
 */
async function recordingSource(
  context: Rollup.PluginContext,
  specifier: string,
  importer: string,
  root: string,
): Promise<string> {
  const appRoot = normalizePath(root);
  if (normalizePath(importer.split('?', 1)[0]).startsWith(`${appRoot}/`)) {
    return specifier;
  }
  const resolved = await context.resolve(specifier, `${appRoot}/package.json`);
  return resolved?.id ?? specifier;
}

/**
 * The app module an `import()` loads, as its path from the app root, which is also its client
 * manifest key. Undefined for computed specifiers, packages, virtual and server-only modules.
 */
async function importedAppModule(
  context: Rollup.PluginContext,
  code: string,
  { moduleRequest }: DynamicImport,
  importer: string,
  root: string,
): Promise<string | undefined> {
  const specifier = stringLiteralValue(code.slice(moduleRequest.start, moduleRequest.end));
  if (specifier === undefined) {
    return undefined;
  }
  const resolved = await context.resolve(specifier, importer);
  if (!resolved || resolved.external || resolved.id.startsWith('\0')) {
    return undefined;
  }
  const target = normalizePath(resolved.id.split('?', 1)[0]);
  return target.includes('/node_modules/') || SERVER_ONLY_RE.test(target)
    ? undefined
    : relative(root, target);
}

/**
 * Records the app modules a page render loads with `import()`, so the page's HTML can link the
 * CSS of the lazy components it rendered. Rewrites the server environment's app modules only:
 * `import('./Chart')` becomes a call that notes `src/Chart.tsx` and returns the same promise.
 */
export function pagesRenderImportsPlugin(root: string, pagesDir: string): Plugin {
  return {
    name: 'void:pages-render-imports',
    // After framework compilers, glob imports and variable dynamic imports become `import('…')`.
    enforce: 'post',
    // An app without Pages renders no pages, so its imports stay as they are.
    applyToEnvironment: (environment) =>
      environment.config.consumer === 'server' && existsSync(pagesDir),
    transform: {
      filter: { code: 'import(' },
      async handler(code, id) {
        const parsed = parseAppModule(code, id, root);
        if (!parsed) {
          return;
        }
        const output = new MagicString(code);
        for (const dynamicImport of parsed.module.dynamicImports) {
          const module = await importedAppModule(this, code, dynamicImport, id, root);
          if (module !== undefined) {
            output.prependLeft(dynamicImport.start, `${RECORD_IMPORT}(${JSON.stringify(module)}, `);
            output.appendRight(dynamicImport.end, ')');
          }
        }
        if (!output.hasChanged()) {
          return;
        }
        const source = await recordingSource(this, 'void/_pages-render', id, root);
        output.prepend(
          `import { recordRenderImport as ${RECORD_IMPORT} } from ${JSON.stringify(source)};\n`,
        );
        return { code: output.toString(), map: output.generateMap({ hires: 'boundary' }) };
      },
    },
  };
}

/** The local names that refer to `lazy` from `source`: bare calls, and `<namespace>.lazy`. */
function lazyBindings(parsed: ParsedModule, source: string) {
  const calls = new Set<string>();
  const namespaces = new Set<string>();
  for (const item of parsed.module.staticImports) {
    if (item.moduleRequest.value !== source) {
      continue;
    }
    for (const entry of item.entries) {
      if (entry.isType) {
        continue;
      }
      if (entry.importName.kind === 'Name' && entry.importName.name === 'lazy') {
        calls.add(entry.localName.value);
      } else if (entry.importName.kind !== 'Name') {
        namespaces.add(entry.localName.value);
      }
    }
  }
  return { calls, namespaces };
}

function isLazyCallee(callee: AstNode | undefined, bindings: ReturnType<typeof lazyBindings>) {
  if (isIdentifier(callee)) {
    return bindings.calls.has(callee.name);
  }
  return (
    isMemberExpression(callee) &&
    !callee.computed &&
    isIdentifier(callee.object) &&
    bindings.namespaces.has(callee.object.name) &&
    moduleExportName(callee.property) === 'lazy'
  );
}

/** Every name the module declares other than by import, in any scope. */
function declaredNames(node: unknown, names: Set<string>): void {
  if (Array.isArray(node)) {
    for (const child of node) {
      declaredNames(child, names);
    }
    return;
  }
  if (!node || typeof node !== 'object' || typeof (node as AstNode).type !== 'string') {
    return;
  }
  const ast = node as AstNode;
  const bindings: Array<unknown> = [];
  if (ast.type === 'VariableDeclarator') {
    bindings.push(ast.id);
  } else if (ast.type === 'CatchClause') {
    bindings.push(ast.param);
  } else if (/^(?:Function|Class)/.test(ast.type) || ast.type === 'ArrowFunctionExpression') {
    bindings.push(ast.id, ast.params);
  }
  for (const binding of bindings) {
    bindingNames(binding, names);
  }
  for (const [key, value] of Object.entries(ast)) {
    if (key !== 'type' && value && typeof value === 'object') {
      declaredNames(value, names);
    }
  }
}

/** The names a binding pattern such as `{ a, b: [c] = [] }` declares. */
function bindingNames(node: unknown, names: Set<string>): void {
  if (Array.isArray(node)) {
    for (const child of node) {
      bindingNames(child, names);
    }
    return;
  }
  if (!node || typeof node !== 'object') {
    return;
  }
  const ast = node as AstNode;
  if (isIdentifier(ast)) {
    names.add(ast.name);
  } else if (ast.type === 'ObjectPattern') {
    bindingNames(ast.properties, names);
  } else if (ast.type === 'Property') {
    bindingNames(ast.value, names);
  } else if (ast.type === 'ArrayPattern') {
    bindingNames(ast.elements, names);
  } else if (ast.type === 'AssignmentPattern') {
    bindingNames(ast.left, names);
  } else if (ast.type === 'RestElement') {
    bindingNames(ast.argument, names);
  }
}

/** Every `lazy(…)` call node in the program. */
function lazyCalls(
  node: unknown,
  bindings: ReturnType<typeof lazyBindings>,
  found: Array<AstNode>,
) {
  if (Array.isArray(node)) {
    for (const child of node) {
      lazyCalls(child, bindings, found);
    }
    return;
  }
  if (!node || typeof node !== 'object' || typeof (node as AstNode).type !== 'string') {
    return;
  }
  const ast = node as AstNode;
  if (ast.type === 'CallExpression' && isLazyCallee(ast.callee as AstNode | undefined, bindings)) {
    found.push(ast);
  }
  for (const [key, value] of Object.entries(ast)) {
    if (key !== 'type' && value && typeof value === 'object') {
      lazyCalls(value, bindings, found);
    }
  }
}

export type LazyRenderPluginOptions = Readonly<{
  /** The adapter's plugin name. */
  name: string;
  /** The app's pages directory. Without one, nothing renders pages. */
  pagesDir: string;
  /** The framework module whose `lazy` the app imports, such as `react`. */
  source: string;
  /**
   * The module that exports the adapter's server `recordLazy(lazy, factory, modules)`, which
   * returns the component `lazy(factory)` would.
   */
  recordFrom: string;
}>;

/**
 * @internal For adapters whose framework keeps a lazy component after its first load, so later
 * renders never call `import()` again. Turns each `lazy(() => import('./Chart'))` in the server
 * environment into `recordLazy(lazy, () => import('./Chart'), ['src/Chart.tsx'])`, so that every
 * render of the component notes `src/Chart.tsx`. Client builds and
 * `lazy` from any other module stay as they are.
 */
export function createLazyRenderPlugin(options: LazyRenderPluginOptions): Plugin {
  let root = '';
  return {
    name: options.name,
    enforce: 'post',
    applyToEnvironment: (environment) =>
      environment.config.consumer === 'server' && existsSync(options.pagesDir),
    configResolved(config) {
      root = config.root;
    },
    transform: {
      filter: { code: 'lazy' },
      async handler(code, id) {
        const parsed = parseAppModule(code, id, root);
        if (!parsed) {
          return;
        }
        const bindings = lazyBindings(parsed, options.source);
        if (bindings.calls.size === 0 && bindings.namespaces.size === 0) {
          return;
        }
        const program = asAstProgram(parsed.program);
        // A module that declares its own binding with an imported name may call that instead.
        const declared = new Set<string>();
        declaredNames(program.body, declared);
        if ([...bindings.calls, ...bindings.namespaces].some((name) => declared.has(name))) {
          return;
        }
        const calls: Array<AstNode> = [];
        lazyCalls(program.body, bindings, calls);
        const output = new MagicString(code);
        for (const call of calls) {
          const factory = (call.arguments as Array<AstNode> | undefined)?.[0];
          if (
            factory?.start === undefined ||
            factory.end === undefined ||
            call.start === undefined
          ) {
            continue;
          }
          const { start: factoryStart, end: factoryEnd } = factory;
          const imports = parsed.module.dynamicImports.filter(
            ({ start, end }) => start >= factoryStart && end <= factoryEnd,
          );
          // A factory that hides its import() behind a helper has nothing to record. One that can
          // import several modules, such as a computed specifier Vite expands into one import()
          // per match, can't say which it rendered. Its first load still records the one it loaded.
          if (imports.length !== 1) {
            continue;
          }
          const module = await importedAppModule(this, code, imports[0], id, root);
          if (module !== undefined) {
            const callee = call.callee as AstNode;
            output.overwrite(
              call.start,
              factoryStart,
              `${RECORD_LAZY}(${code.slice(callee.start, callee.end)}, `,
            );
            output.overwrite(factoryEnd, call.end as number, `, ${JSON.stringify([module])})`);
          }
        }
        if (!output.hasChanged()) {
          return;
        }
        const source = await recordingSource(this, options.recordFrom, id, root);
        output.prepend(`import { recordLazy as ${RECORD_LAZY} } from ${JSON.stringify(source)};\n`);
        return { code: output.toString(), map: output.generateMap({ hires: 'boundary' }) };
      },
    },
  };
}
