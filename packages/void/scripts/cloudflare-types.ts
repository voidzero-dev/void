import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'pathslash';
import { parseSync } from 'vite';

// `@cloudflare/workers-types` offers its types as globals, which change the browser's own types, or
// as a module, whose `Request` and `ReadableStream` are unrelated to the app's. `void/cloudflare` is
// that module with the classes that browsers also have taken from the app's globals, so that an R2
// body still fits in a `new Response()`. An app without the browser's types gets Cloudflare's own.

const TYPES_FILE = 'cloudflare.d.mts';
/**
 * The `default` types of `void/cloudflare` in `package.json`. TypeScript never loads those, but it
 * finds the name `void/cloudflare` there for a type in this file, which it has to write into the
 * declarations of an app. In another app, that name can stand for Cloudflare's global types.
 */
const OWN_TYPES_FILE = 'cloudflare-own.d.mts';
const OWN_TYPES_MODULE = './cloudflare-own.mjs';
/** Only Void's own declarations can import it: `cloudflare:workers` exports values, and this file has none. */
const OWN_TYPES_IMPORT = '#self/cloudflare-own';
const MODULES_FILE = 'cloudflare-modules.d.ts';
/** The names that `void/import-cloudflare-types` reports: those that aren't global in an app. */
const NAMES_FILE = 'cloudflare-type-names.json';
/** Node's types declare these as well, and no TypeScript library does. */
const NODE_NAMES = new Set(['QuotaExceededError', 'QuotaExceededErrorOptions']);
/** `void/cloudflare` declares this namespace globally, so that an app can add to its `Env`. */
const GLOBAL_NAMESPACE = 'Cloudflare';
/** Cloudflare declares it empty, to merge with TypeScript's. In a module it would hide TypeScript's. */
const MERGED_INTERFACE = 'Disposable';
const MODULES_NAMESPACE = 'CloudflareWorkersModule';
const OWN_CLASS_PREFIX = 'Cloudflare_';
/**
 * What these are in an app that has the browser's types: the browser's, so that a value of the app
 * fits, with what only Cloudflare has.
 */
const BROWSER_FORMS = new Map([
  ['Request', 'globalThis.Request & { readonly cf?: Cf | undefined }'],
  [
    'RequestInit',
    `Omit<globalThis.RequestInit, 'cf'> & Omit<${OWN_CLASS_PREFIX}RequestInit<Cf>, keyof globalThis.RequestInit> & { cf?: Cf | undefined }`,
  ],
]);
/** What `drizzle-orm/d1` uses as globals. Without them, `run()` returns `any`. */
const DRIZZLE_GLOBALS = ['D1Database', 'D1PreparedStatement', 'D1Response', 'D1Result'];
const IGNORED_GLOBALS =
  "// The app may have no global with the name in a line below @ts-ignore. The line then takes Void's type.";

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

/** Calls `enter` with every node. It returns `false` to skip what is in the node. */
function visit(node: SyntaxNode, enter: (node: SyntaxNode) => false | void): void {
  if (enter(node) === false) {
    return;
  }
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

/** The type parameters of a declaration, with their defaults, on one line. */
function typeParameterText(node: SyntaxNode | undefined, source: string): string {
  const parameters = node?.typeParameters;
  return isSyntaxNode(parameters)
    ? source.slice(parameters.start, parameters.end).replaceAll(/\/\/[^\n]*|\s+/g, ' ')
    : '';
}

function typeParameterNames(node: SyntaxNode | undefined): Array<string> {
  const parameters = node?.typeParameters;
  return isSyntaxNode(parameters)
    ? (parameters.params as Array<SyntaxNode>).map(({ name }) => identifierName(name) ?? '')
    : [];
}

/** The declaration of each name. One that is a class and an interface takes the same parameters. */
function declarationsByName(declarations: Array<Declared>): Map<string, SyntaxNode> {
  const byName = new Map<string, SyntaxNode>();
  for (const { name, node } of declarations) {
    const known = byName.get(name);
    if (!known || typeParameterNames(node).length > typeParameterNames(known).length) {
      byName.set(name, node);
    }
  }
  return byName;
}

/** The names a declaration uses as types without declaring them itself. */
function usedTypeNames(nodes: Array<SyntaxNode>): Set<string> {
  const used = new Set<string | undefined>();
  const declared = new Set<string | undefined>();
  for (const root of nodes) {
    visit(root, (node) => {
      // What `declare module 'name'` declares belongs to that module, not to this file.
      if (node.type === 'TSModuleDeclaration' && (node.id as SyntaxNode).type === 'Literal') {
        for (const name of usedTypeNames((node.body as SyntaxNode).body as Array<SyntaxNode>)) {
          used.add(name);
        }
        return false;
      }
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
      arity.set(name, typeParameterNames(node).length);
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
  /** `cloudflare-own.d.mts`, Void's copy for an app without Cloudflare's global types. */
  own: string;
  /** `cloudflare-modules.d.ts`, which declares `cloudflare:workers` and the other modules. */
  modules: string;
  /** The names to import: what only Cloudflare has. */
  names: ReadonlySet<string>;
  /** The names of functions, and of objects with a method. */
  callable: ReadonlySet<string>;
};

function isReference(node: SyntaxNode, names: ReadonlySet<string>): boolean {
  return names.has(leftmostName(node.typeName ?? node.expression) ?? '');
}

function callableNames(declarations: Array<Declared>): ReadonlySet<string> {
  const callable = new Set<string>();
  for (const { name, node } of declarations) {
    if (isSyntaxNode(node.typeAnnotation) && node.typeAnnotation.type === 'TSFunctionType') {
      callable.add(name);
    }
  }
  const functions = new Set(callable);
  const isMethod = (member: SyntaxNode): boolean => {
    if (member.type === 'TSPropertySignature' && isSyntaxNode(member.typeAnnotation)) {
      const type = member.typeAnnotation.typeAnnotation as SyntaxNode;
      return type.type === 'TSFunctionType' || isReference(type, functions);
    }
    return member.type === 'TSMethodSignature' || member.kind === 'method';
  };
  const isCallable = (type: SyntaxNode): boolean =>
    type.type === 'TSIntersectionType'
      ? (type.types as Array<SyntaxNode>).some(isCallable)
      : type.type === 'TSTypeLiteral'
        ? (type.members as Array<SyntaxNode>).some(isMethod)
        : isReference(type, callable);
  // Again until nothing changes, because a type can extend one that comes later.
  for (let size = -1; size !== callable.size;) {
    size = callable.size;
    for (const { name, node } of declarations) {
      const { typeAnnotation, body, superClass } = node;
      const parents = (node.extends ?? []) as Array<SyntaxNode>;
      if (
        (isSyntaxNode(typeAnnotation) && isCallable(typeAnnotation)) ||
        (isSyntaxNode(body) && (body.body as Array<SyntaxNode>).some(isMethod)) ||
        parents.some(isCallable) ||
        callable.has(leftmostName(superClass) ?? '')
      ) {
        callable.add(name);
      }
    }
  }
  return callable;
}

export function generateCloudflareTypes(
  importable: string,
  globals: string,
  browser: string,
): CloudflareTypes {
  const { all, arity, classes } = readBrowserTypes(browser);
  const statements = parseDeclarations('index.ts', importable);
  const declarations = statements.flatMap(declaredNames);
  const values = new Set(declarations.filter(({ value }) => value).map(({ name }) => name));
  const types = declarationsByName(
    declarations.filter(({ name, type }) => type && name !== MERGED_INTERFACE),
  );
  const shared = new Set(
    [...types.keys()].filter(
      (name) =>
        BROWSER_FORMS.has(name) || (values.has(name) && classes.has(name) && arity.has(name)),
    ),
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
    if (
      first.name === MERGED_INTERFACE ||
      (first.node.type === 'TSDeclareFunction' && !queried.has(first.name))
    ) {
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
        const identifier = identifierName(name) ?? '';
        if (isSyntaxNode(name) && shared.has(identifier)) {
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
    const form = BROWSER_FORMS.get(name);
    if (form) {
      const node = types.get(name);
      return [
        '// @ts-ignore',
        `type ${name}${typeParameterText(node, importable)} = typeof globalThis extends { Request: unknown } ? ${form} : ${OWN_CLASS_PREFIX}${name}${typeArguments(typeParameterNames(node))};`,
      ].join('\n');
    }
    const taken = arity.get(name) ?? 0;
    const own = typeParameterNames(types.get(name)).length;
    const parameters = Array.from({ length: Math.max(taken, own) }, (_, index) => `T${index}`);
    return [
      '// @ts-ignore',
      `type ${name}${typeArguments(parameters.map((parameter) => `${parameter} = any`))} = typeof globalThis extends { ${name}: unknown } ? globalThis.${name}${typeArguments(parameters.slice(0, taken))} : ${OWN_CLASS_PREFIX}${name}${typeArguments(parameters.slice(0, own))};`,
    ].join('\n');
  });
  const exported = [...types.keys()].filter((name) => name !== MODULES_NAMESPACE);

  const aliased = declarations.filter(({ name }) => exported.includes(name));

  return {
    own: [
      IGNORED_GLOBALS,
      source.trimEnd(),
      '// @ts-ignore',
      `type ${MERGED_INTERFACE} = SymbolConstructor extends { readonly dispose: unknown } ? globalThis.${MERGED_INTERFACE} : {};`,
      '// The classes that browsers have too.',
      ...aliases,
      `export type { ${exported.join(', ')} };`,
      '',
    ].join('\n'),
    types: [
      IGNORED_GLOBALS,
      `/// <reference path="./${MODULES_FILE}" />`,
      // Types only: a class such as HTMLRewriter exists in the Workers runtime, not in this module.
      `import type * as Own from '${OWN_TYPES_MODULE}';`,
      `export type { ${MODULES_NAMESPACE} } from '${OWN_TYPES_MODULE}';`,
      // A type that isn't there is `any`. Only Cloudflare has this one. Without the brackets, the
      // missing name would make the whole condition `any`.
      '// @ts-ignore',
      'type HasGlobals = [0] extends [1 & globalThis.FixedLengthStream] ? false : true;',
      ...globalAliases(aliased, importable),
      'declare global {',
      '  namespace Cloudflare { interface Env {} interface GlobalProps {} }',
      // Browsers have none of these names, so declaring them doesn't change the browser's types.
      '  interface Request { readonly cf?: IncomingRequestCfProperties | undefined }',
      // A request is also a valid init, so this takes the `cf` of a request too.
      '  interface RequestInit { cf?: CfProperties | undefined }',
      ...DRIZZLE_GLOBALS.map((name) => {
        const node = types.get(name);
        return `  type ${name}${typeParameterText(node, importable)} = import('${OWN_TYPES_MODULE}').${name}${typeArguments(typeParameterNames(node))};`;
      }),
      '}',
      '',
    ].join('\n'),
    modules: moduleDeclarations(globals, new Set(types.keys()), namespaceMembers(statements)),
    names: new Set(exported.filter((name) => !all.has(name))),
    callable: callableNames(declarations),
  };
}

/**
 * Aliases that are the app's own global types if it has Cloudflare's, from `@cloudflare/workers-types`
 * or `wrangler types`, and Void's copy if not. With two copies of a type such as
 * `DurableObjectNamespace`, TypeScript would compare them member by member, which it can't finish.
 */
function globalAliases(
  declarations: Array<Declared>,
  source: string,
  namespace = '',
): Array<string> {
  const output: Array<string> = [];
  for (const { name, node } of declarations) {
    // `Cloudflare` is an interface and a namespace.
    if (node.type === 'TSModuleDeclaration') {
      const members = ((node.body as SyntaxNode).body as Array<SyntaxNode>)
        .flatMap(declaredNames)
        .filter(({ type }) => type);
      output.push(
        `export declare namespace ${name} {`,
        ...globalAliases(members, source, `${namespace}${name}.`),
        '}',
      );
    }
  }
  const types = declarations.filter(({ node }) => node.type !== 'TSModuleDeclaration');
  for (const [name, node] of declarationsByName(types)) {
    const path = `${namespace}${name}`;
    const names = typeParameterNames(node);
    const global = `globalThis.${path}`;
    const own = `Own.${path}${typeArguments(names)}`;
    // An older version of Cloudflare's package may not have the name, which makes it `any`.
    const missing = `[0] extends [1 & ${global}${typeArguments(names.map(() => 'never'))}]`;
    output.push(
      `export type ${name}${typeParameterText(node, source)} = HasGlobals extends false ? ${own}`,
      // Only for this line, so that a mistake in the line above is still an error.
      '// @ts-ignore',
      `: ${missing} ? ${own} : ${global}${typeArguments(names)};`,
    );
  }
  return output;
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
  const assignment = `export = ${MODULES_NAMESPACE};`;
  if (!globals.includes(assignment)) {
    // Without it, everything that `cloudflare:workers` exports would be `any`.
    throw new Error(`@cloudflare/workers-types no longer has "${assignment}".`);
  }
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
    if (text.includes(assignment)) {
      // An ES module can't have an export assignment.
      text = text.replace(
        assignment,
        members.map((name) => `export import ${name} = ${MODULES_NAMESPACE}.${name};`).join('\n  '),
      );
    }
    output.push(
      `declare module ${JSON.stringify(statement.id.value)} {`,
      ...(text.includes(` = ${MODULES_NAMESPACE}.`)
        ? [`  import { ${MODULES_NAMESPACE} } from '${OWN_TYPES_IMPORT}';`]
        : []),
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

/**
 * The names for `void/import-cloudflare-types`. Apps often have types of their own with a name of one
 * word, such as `Message`, or for plain data, such as `UserMessage`. The rule doesn't import those
 * unless you ask for it.
 */
type ReportedNames = { distinct: Array<string>; ambiguous: Array<string> };
type CloudflareTypeFiles = CloudflareTypes & { reported: ReportedNames };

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
    parseDeclarations('lib.webworker.d.ts', readLibrary('webworker'))
      .flatMap(declaredNames)
      .map(({ name }) => name),
  );
  const reported = [...generated.names].filter(
    (name) =>
      name !== GLOBAL_NAMESPACE &&
      !standard.has(name) &&
      !NODE_NAMES.has(name) &&
      !DRIZZLE_GLOBALS.includes(name),
  );
  const isDistinct = (name: string) => generated.callable.has(name) && !/^[A-Z][a-z]+$/.test(name);
  return {
    ...generated,
    reported: {
      distinct: reported.filter(isDistinct),
      ambiguous: reported.filter((name) => !isDistinct(name)),
    },
  };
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
      const { types, own, modules, names, reported } = readCloudflareTypes();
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
      this.emitFile({ type: 'asset', fileName: OWN_TYPES_FILE, source: own });
      this.emitFile({ type: 'asset', fileName: MODULES_FILE, source: modules });
      this.emitFile({ type: 'asset', fileName: NAMES_FILE, source: JSON.stringify(reported) });
    },
  };
}
