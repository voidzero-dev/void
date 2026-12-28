import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'pathslash';
import { parseSync } from 'vite';

// `@cloudflare/workers-types` offers its types as globals, which change the browser's own types, or
// as a module, whose `Request` and `ReadableStream` are unrelated to the app's. `void/cloudflare` is
// that module with the classes that browsers also have taken from the app's globals, so that an R2
// body still fits in a `new Response()`. An app without the browser's types gets Cloudflare's own.

const TYPES_FILE = 'cloudflare.d.mts';
const TYPES_MODULE = 'cloudflare.mjs';
const MODULES_FILE = 'cloudflare-modules.d.ts';
/** The names that `void/import-cloudflare-types` reports: those that aren't global in an app. */
const NAMES_FILE = 'cloudflare-type-names.json';
/** Node's types declare these as well, and no TypeScript library does. */
const NODE_NAMES = new Set(['QuotaExceededError', 'QuotaExceededErrorOptions']);
/** `drizzle-orm/d1` uses these as globals. Without them, `db.run()` returns `any`. */
const DRIZZLE_GLOBALS = { D1Database: '', D1Result: '<T = unknown>' };
/** `void/cloudflare` declares this namespace globally, so that an app can add to its `Env`. */
const GLOBAL_NAMESPACE = 'Cloudflare';
const MODULES_NAMESPACE = 'CloudflareWorkersModule';
const OWN_CLASS_PREFIX = 'Cloudflare_';

type SyntaxNode = { type: string; start: number; end: number; [key: string]: unknown };
type Declared = { node: SyntaxNode; name: string; value: boolean; type: boolean };
type DeclarationOutput =
  | { fileName: string; type: 'asset'; source?: string | Uint8Array }
  | { fileName: string; type: 'chunk'; code?: string };

function isSyntaxNode(value: unknown): value is SyntaxNode {
  return typeof value === 'object' && value !== null && 'type' in value && 'start' in value;
}

function parseDeclarations(fileName: string, source: string): Array<SyntaxNode> {
  const { program, errors } = parseSync(fileName, source);
  if (errors.length > 0) {
    throw new Error(`Failed to parse ${fileName}: ${errors[0]?.message}`);
  }
  const statements: Array<unknown> = program.body;
  return statements.filter(isSyntaxNode);
}

function visit(node: SyntaxNode, enter: (node: SyntaxNode) => void): void {
  enter(node);
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isSyntaxNode(item)) {
          visit(item, enter);
        }
      }
    } else if (isSyntaxNode(child)) {
      visit(child, enter);
    }
  }
}

function identifierName(node: unknown): string | undefined {
  return isSyntaxNode(node) && node.type === 'Identifier' ? (node.name as string) : undefined;
}

/** The first name of `Rpc.Stub`, which is the one that needs an import. */
function leftmostName(node: unknown): string | undefined {
  let current = node;
  while (isSyntaxNode(current) && 'left' in current) {
    current = current.left;
  }
  while (isSyntaxNode(current) && current.type === 'MemberExpression') {
    current = current.object;
  }
  return identifierName(current);
}

function declaredNames(statement: SyntaxNode): Array<Declared> {
  const node =
    statement.type === 'ExportNamedDeclaration' && isSyntaxNode(statement.declaration)
      ? statement.declaration
      : statement;
  if (node.type === 'VariableDeclaration') {
    return (node.declarations as Array<SyntaxNode>).map(({ id }) => ({
      node,
      name: identifierName(id) ?? '',
      value: true,
      type: false,
    }));
  }
  const name = identifierName(node.id);
  if (name === undefined) {
    return [];
  }
  const isClass = node.type === 'ClassDeclaration';
  const isFunction = node.type === 'TSDeclareFunction' || node.type === 'FunctionDeclaration';
  return [{ node, name, value: isClass || isFunction, type: !isFunction }];
}

function typeParameterCount(node: SyntaxNode): number {
  return isSyntaxNode(node.typeParameters)
    ? (node.typeParameters.params as Array<unknown>).length
    : 0;
}

/** The names a declaration uses as types without declaring them itself. */
function usedTypeNames(nodes: Array<SyntaxNode>): Set<string> {
  const used = new Set<string | undefined>();
  const declared = new Set<string | undefined>();
  for (const root of nodes) {
    visit(root, (node) => {
      switch (node.type) {
        case 'TSTypeReference':
          used.add(leftmostName(node.typeName));
          break;
        case 'TSTypeQuery':
          used.add(leftmostName(node.exprName));
          break;
        case 'TSInterfaceHeritage':
        case 'TSClassImplements':
          used.add(leftmostName(node.expression));
          break;
        case 'TSTypeParameter':
          declared.add(identifierName(node.name));
          break;
        case 'ImportSpecifier':
        case 'ImportDefaultSpecifier':
        case 'ImportNamespaceSpecifier':
          declared.add(identifierName(node.local));
          break;
        default:
          for (const { name } of declaredNames(node)) {
            declared.add(name);
          }
      }
      if (node.type === 'ClassDeclaration') {
        used.add(leftmostName(node.superClass));
      }
    });
  }
  return new Set(
    [...used].filter((name) => name !== undefined && !declared.has(name)) as Array<string>,
  );
}

type BrowserTypes = {
  all: ReadonlySet<string>;
  classes: ReadonlySet<string>;
  /** How many type parameters each interface takes. */
  arity: ReadonlyMap<string, number>;
};

function readBrowserTypes(source: string): BrowserTypes {
  const all = new Set<string>();
  const arity = new Map<string, number>();
  const classes = new Set<string>();
  for (const { node, name, value } of parseDeclarations('lib.dom.d.ts', source).flatMap(
    declaredNames,
  )) {
    all.add(name);
    if (value) {
      classes.add(name);
    } else if (node.type === 'TSInterfaceDeclaration') {
      arity.set(name, typeParameterCount(node));
    }
  }
  return { all, arity, classes };
}

function typeArguments(names: Array<string>): string {
  return names.length > 0 ? `<${names.join(', ')}>` : '';
}

type CloudflareTypes = {
  /** `cloudflare.d.mts`, the types behind `void/cloudflare`. */
  types: string;
  /** `cloudflare-modules.d.ts`, which declares `cloudflare:workers` and the other modules. */
  modules: string;
  /** The names to import: what only Cloudflare has. */
  names: ReadonlySet<string>;
};

export function generateCloudflareTypes(
  importable: string,
  globals: string,
  browser: string,
): CloudflareTypes {
  const { all, arity, classes } = readBrowserTypes(browser);
  const statements = parseDeclarations('index.ts', importable);
  const declarations = statements.flatMap(declaredNames);
  const types = new Map<string, number>();
  const values = new Set<string>();
  for (const { node, name, value, type } of declarations) {
    if (value) {
      values.add(name);
    }
    if (type) {
      types.set(name, Math.max(types.get(name) ?? 0, typeParameterCount(node)));
    }
  }
  const shared = new Set(
    [...types.keys()].filter((name) => values.has(name) && classes.has(name) && arity.has(name)),
  );

  const queried = new Set<string | undefined>();
  for (const statement of statements) {
    visit(statement, (node) => {
      if (node.type === 'TSTypeQuery') {
        queried.add(leftmostName(node.exprName));
      }
    });
  }

  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const statement of statements) {
    const [first] = declaredNames(statement);
    if (!first) {
      continue;
    }
    if (first.node.type === 'TSDeclareFunction' && !queried.has(first.name)) {
      edits.push({ start: statement.start, end: statement.end, text: '' });
      continue;
    }
    if (first.name !== MODULES_NAMESPACE) {
      edits.push({ start: statement.start, end: first.node.start, text: '' });
    }
    // A class can't extend an alias, and only Cloudflare's own declaration is a value here.
    visit(first.node, (node) => {
      const names =
        node.type === 'TSTypeQuery'
          ? [node.exprName]
          : node.type === 'ClassDeclaration'
            ? [node.id, node.superClass]
            : node.type === 'TSInterfaceDeclaration' || node.type === 'VariableDeclarator'
              ? [node.id]
              : [];
      for (const name of names) {
        if (isSyntaxNode(name) && shared.has(identifierName(name) ?? '')) {
          edits.push({ start: name.start, end: name.start, text: OWN_CLASS_PREFIX });
        }
      }
      // An event map names the app's `Event`, which isn't what Cloudflare's own class takes.
      if (
        isSyntaxNode(node.superTypeArguments) &&
        shared.has(leftmostName(node.superClass) ?? '')
      ) {
        edits.push({
          start: node.superTypeArguments.start,
          end: node.superTypeArguments.end,
          text: '',
        });
      }
    });
    if (first.name === 'Cloudflare' && first.node.type === 'TSModuleDeclaration') {
      // An app and `wrangler types` add to the global interfaces.
      for (const member of (first.node.body as SyntaxNode).body as Array<SyntaxNode>) {
        const [inner] = declaredNames(member);
        if (inner?.node.type === 'TSInterfaceDeclaration') {
          edits.push({
            start: member.start,
            end: member.end,
            text: `type ${inner.name} = globalThis.Cloudflare.${inner.name};`,
          });
        }
      }
    }
  }
  let source = importable;
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
    source = source.slice(0, start) + text + source.slice(end);
  }

  const aliases = [...shared].map((name) => {
    const taken = arity.get(name) ?? 0;
    const own = types.get(name) ?? 0;
    const parameters = Array.from({ length: Math.max(taken, own) }, (_, index) => `T${index}`);
    return [
      '// @ts-ignore An app may have no such global.',
      `type ${name}${typeArguments(parameters.map((parameter) => `${parameter} = any`))} = typeof globalThis extends { ${name}: unknown } ? globalThis.${name}${typeArguments(parameters.slice(0, taken))} : ${OWN_CLASS_PREFIX}${name}${typeArguments(parameters.slice(0, own))};`,
    ].join('\n');
  });
  const exported = [...types.keys()].filter((name) => name !== MODULES_NAMESPACE);

  return {
    types: [
      `/// <reference path="./${MODULES_FILE}" />`,
      source.trimEnd(),
      '// The classes that browsers have too.',
      ...aliases,
      'declare global {',
      '  namespace Cloudflare { interface Env {} interface GlobalProps {} }',
      // Browsers have none of these names, so declaring them doesn't change the browser's types.
      '  interface Request { readonly cf?: IncomingRequestCfProperties | undefined }',
      '  interface RequestInit { cf?: RequestInitCfProperties | undefined }',
      ...Object.entries(DRIZZLE_GLOBALS).map(
        ([name, parameters]) =>
          `  type ${name}${parameters} = import('./${TYPES_MODULE}').${name}${parameters && '<T>'};`,
      ),
      '}',
      // Types only: a class such as HTMLRewriter exists in the Workers runtime, not in this module.
      `export type { ${exported.join(', ')} };`,
      '',
    ].join('\n'),
    modules: moduleDeclarations(globals, new Set(types.keys()), namespaceMembers(statements)),
    names: new Set(exported.filter((name) => !all.has(name))),
  };
}

/** What `cloudflare:workers` exports. */
function namespaceMembers(statements: Array<SyntaxNode>): Array<string> {
  const namespace = statements
    .flatMap(declaredNames)
    .find(({ name }) => name === MODULES_NAMESPACE)?.node;
  const body = (namespace?.body as SyntaxNode | undefined)?.body as Array<SyntaxNode> | undefined;
  return [...new Set((body ?? []).flatMap(declaredNames).map(({ name }) => name))];
}

/** The `cloudflare:*` modules, which the package declares only next to its globals. */
function moduleDeclarations(
  globals: string,
  types: ReadonlySet<string>,
  members: Array<string>,
): string {
  const output = ['// Types of the modules that the Workers runtime provides.'];
  for (const statement of parseDeclarations('index.d.ts', globals)) {
    if (statement.type !== 'TSModuleDeclaration' || !isSyntaxNode(statement.id)) {
      continue;
    }
    if (statement.id.type !== 'Literal' || !isSyntaxNode(statement.body)) {
      continue;
    }
    const names = [...usedTypeNames(statement.body.body as Array<SyntaxNode>)].filter((name) =>
      types.has(name),
    );
    let text = globals.slice(statement.body.start + 1, statement.body.end);
    const assignment = `export = ${MODULES_NAMESPACE};`;
    if (text.includes(assignment)) {
      // An ES module can't have an export assignment.
      names.push(MODULES_NAMESPACE);
      text = text.replace(
        assignment,
        members.map((name) => `export import ${name} = ${MODULES_NAMESPACE}.${name};`).join('\n  '),
      );
    }
    output.push(
      `declare module ${JSON.stringify(statement.id.value)} {`,
      ...(names.length > 0 ? [`  import { ${names.join(', ')} } from 'void/cloudflare';`] : []),
      text.replace(/^\n/, ''),
    );
  }
  return `${output.join('\n')}\n`;
}

/** Add the import that `source` needs for the Cloudflare types it names as globals. */
export function importCloudflareTypes(
  fileName: string,
  source: string,
  names: ReadonlySet<string>,
): string {
  const used = [...usedTypeNames(parseDeclarations(fileName, source))]
    .filter((name) => names.has(name))
    .sort();
  if (used.length === 0) {
    return source;
  }
  const path = relative(dirname(fileName), TYPES_FILE).replace('.d.mts', '.mjs');
  return `import type { ${used.join(', ')} } from '${path.startsWith('.') ? path : `./${path}`}';\n${source}`;
}

type CloudflareTypeFiles = CloudflareTypes & { reported: Array<string> };

function readCloudflareTypes(): CloudflareTypeFiles {
  const { resolve } = createRequire(import.meta.url);
  const typesPackage = dirname(resolve('@cloudflare/workers-types/package.json'));
  const compiler = createRequire(resolve('typescript/package.json'));
  const library = dirname(
    compiler.resolve(`@typescript/typescript-${process.platform}-${process.arch}/package.json`),
  );
  const readLibrary = (name: string) => readFileSync(join(library, `lib/lib.${name}.d.ts`), 'utf8');
  const generated = generateCloudflareTypes(
    readFileSync(join(typesPackage, 'index.ts'), 'utf8'),
    readFileSync(join(typesPackage, 'index.d.ts'), 'utf8'),
    readLibrary('dom'),
  );
  const standard = new Set(
    ['webworker', 'esnext.disposable'].flatMap((name) =>
      parseDeclarations(`lib.${name}.d.ts`, readLibrary(name))
        .flatMap(declaredNames)
        .map((declared) => declared.name),
    ),
  );
  const reported = [...generated.names].filter(
    (name) =>
      name !== GLOBAL_NAMESPACE &&
      !standard.has(name) &&
      !NODE_NAMES.has(name) &&
      !(name in DRIZZLE_GLOBALS),
  );
  return { ...generated, reported };
}

type CloudflareTypesPlugin = {
  name: string;
  generateBundle(
    this: { emitFile(file: { type: 'asset'; fileName: string; source: string }): string },
    options: unknown,
    bundle: Record<string, DeclarationOutput>,
  ): void;
};

/**
 * Void's sources name Cloudflare's types as globals. Import them in every declaration that ships,
 * so that no Void entry changes the types that an app gets from the browser.
 */
export function cloudflareTypesPlugin(): CloudflareTypesPlugin {
  return {
    name: 'void:cloudflare-types',
    generateBundle(_options, bundle) {
      const outputs = Object.values(bundle).filter(({ fileName }) => fileName.endsWith('.d.mts'));
      if (outputs.length === 0) {
        return;
      }
      const { types, modules, names, reported } = readCloudflareTypes();
      for (const output of outputs) {
        if (output.type === 'asset') {
          output.source = importCloudflareTypes(
            output.fileName,
            String(output.source ?? ''),
            names,
          );
        } else {
          output.code = importCloudflareTypes(output.fileName, String(output.code ?? ''), names);
        }
      }
      this.emitFile({ type: 'asset', fileName: TYPES_FILE, source: types });
      this.emitFile({ type: 'asset', fileName: MODULES_FILE, source: modules });
      this.emitFile({ type: 'asset', fileName: NAMES_FILE, source: JSON.stringify(reported) });
    },
  };
}
