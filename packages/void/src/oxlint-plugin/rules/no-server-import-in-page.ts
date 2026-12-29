import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { parse as parseJson } from 'jsonc-parser';
import { basename, dirname, join, toSlash } from 'pathslash';
import type { ESTree, Reference, Rule } from 'vite-plus/lint/plugins';
import { CLIENT_STUBS } from '../../client-stubs.ts';
import { hasDotSegment } from '../../project/source-tree.ts';
import { asAstProgram, isIdentifier } from '../../shared/ast.ts';
import type { AstNode } from '../../shared/ast.ts';
import {
  isTransparentExpression,
  staticLiteral,
  unwrapStaticExpression,
} from '../../shared/static-exports.ts';
import { findPackageRoot, readManifest } from './app-files.ts';

/** The placeholders of these work in the browser, so that a page can check for the error. */
const BROWSER_ERRORS = new Set(['SandboxLimitError', 'SandboxUnavailableError']);

/** The folder that `sourceDir` sets, or nothing if only running the config can tell. */
function readSourceFolder(root: string): string | undefined {
  const legacyConfig = join(root, 'void.json');
  if (existsSync(legacyConfig)) {
    const { sourceDir = '' } = parseJson(readFileSync(legacyConfig, 'utf8')) as {
      sourceDir?: string;
    };
    return sourceDir;
  }
  const config = join(root, 'void.config.ts');
  if (!existsSync(config)) {
    return '';
  }
  // Loaded only for a page that imports an entry for the server.
  const { parseSync } = createRequire(import.meta.url)('vite') as typeof import('vite');
  const { body } = asAstProgram(parseSync(config, readFileSync(config, 'utf8')).program);
  const exported = body?.find(({ type }) => type === 'ExportDefaultDeclaration');
  let value = unwrapStaticExpression(exported?.declaration as AstNode | undefined);
  if (value?.type === 'CallExpression') {
    value = unwrapStaticExpression((value.arguments as Array<AstNode>)[0]);
  }
  if (value?.type !== 'ObjectExpression') {
    return undefined;
  }
  let folder: ReturnType<typeof staticLiteral> = '';
  for (const property of value.properties as Array<AstNode>) {
    if (property.type !== 'Property' || property.computed) {
      return undefined;
    }
    const key = property.key as AstNode;
    if ((isIdentifier(key) ? key.name : staticLiteral(key)) === 'sourceDir') {
      folder = staticLiteral(property.value as AstNode);
    }
  }
  return typeof folder === 'string' ? folder : undefined;
}

/** Whether the app uses Void Pages. Another framework's pages/ has its own rules. */
function usesPages(root: string): boolean {
  const { dependencies, devDependencies } = readManifest(root);
  return Object.keys({ ...dependencies, ...devDependencies }).some((name) =>
    /^@void\/(?:react|vue|svelte|solid)$/.test(name),
  );
}

/**
 * Whether Void loads the file in the browser as a page. A layout, an error page and a `_Name`
 * component can be for island pages, which use them only on the server.
 */
function isBrowserPage(file: string): boolean {
  const root = findPackageRoot(dirname(file));
  if (root === undefined || !usesPages(root)) {
    return false;
  }
  const sourceFolder = readSourceFolder(root);
  const folder = sourceFolder === undefined ? undefined : `${join(root, sourceFolder, 'pages')}/`;
  return (
    folder !== undefined &&
    file.startsWith(folder) &&
    !hasDotSegment(file.slice(folder.length)) &&
    !/(?:^|\/)(?:_|layout\.\w+$)/.test(file.slice(folder.length))
  );
}

/** The name that `reference` uses from an import, or nothing if it uses a whole namespace. */
function usedName(
  specifier: ESTree.Node | undefined,
  { identifier }: Reference,
): string | undefined {
  if (specifier?.type === 'ImportSpecifier') {
    const { imported } = specifier;
    return imported.type === 'Identifier' ? imported.name : imported.value;
  }
  const { parent } = identifier;
  return parent?.type === 'MemberExpression' && !parent.computed ? parent.property.name : undefined;
}

/** Whether a page exports `node` as its component. */
function isPageComponent(node: ESTree.Node, { body }: ESTree.Program): boolean {
  const { parent } = node;
  if (parent?.type === 'ExportDefaultDeclaration') {
    return true;
  }
  const id =
    node.type === 'FunctionDeclaration'
      ? node.id
      : parent?.type === 'VariableDeclarator'
        ? parent.id
        : undefined;
  return (
    id?.type === 'Identifier' &&
    body.some(
      (statement) =>
        statement.type === 'ExportDefaultDeclaration' &&
        statement.declaration.type === 'Identifier' &&
        statement.declaration.name === id.name,
    )
  );
}

/** Whether `node` is an event handler of an HTML element, such as `<button onClick={…}>`. */
function isEventHandler({ parent }: ESTree.Node): boolean {
  const attribute = parent?.type === 'JSXExpressionContainer' ? parent.parent : undefined;
  return (
    attribute?.type === 'JSXAttribute' &&
    attribute.name.type === 'JSXIdentifier' &&
    /^on[A-Z]/.test(attribute.name.name)
  );
}

/** Whether something in `parent` can decide not to run `child`. */
function canSkip(parent: ESTree.Node, child: ESTree.Node, program: ESTree.Program): boolean {
  switch (parent.type) {
    case 'IfStatement':
    case 'ConditionalExpression':
      return parent.test !== child;
    case 'LogicalExpression':
      return parent.left !== child;
    case 'AssignmentExpression':
      return /^(?:&&|\|\||\?\?)=$/.test(parent.operator);
    case 'Program':
    case 'BlockStatement':
      // An earlier `if` can return or throw.
      return parent.body
        .slice(0, (parent.body as Array<ESTree.Node>).indexOf(child))
        .some(({ type }) => /Statement$/.test(type) && type !== 'ExpressionStatement');
    case 'ExpressionStatement':
    case 'ReturnStatement':
      return false;
    case 'JSXElement': {
      // A component decides if it renders its children.
      const { name } = parent.openingElement;
      return name.type !== 'JSXIdentifier' || !/^[a-z]/.test(name.name);
    }
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      return !isPageComponent(parent, program) && !isEventHandler(parent);
    default:
      return /Statement$|^(?:AssignmentPattern|ChainExpression|SwitchCase|CatchClause|Class)/.test(
        parent.type,
      );
  }
}

/** Whether the page calls `reference` each time it runs, so that it also does in the browser. */
function alwaysCalls({ identifier }: Reference, program: ESTree.Program): boolean {
  let node: ESTree.Node = identifier;
  while (
    node.parent &&
    ((node.parent.type === 'MemberExpression' && node.parent.object === node) ||
      isTransparentExpression(node.parent))
  ) {
    node = node.parent;
  }
  const call = node.parent;
  if (call?.type !== 'CallExpression' || call.callee !== node) {
    return false;
  }
  for (let child: ESTree.Node = call; child.parent; child = child.parent) {
    if (canSkip(child.parent, child, program)) {
      return false;
    }
  }
  return true;
}

/** Reports a page that imports an entry that the client build replaces with a placeholder. */
export const noServerImportInPageRule: Rule = {
  meta: { type: 'problem' },
  create(context) {
    const file = toSlash(context.filename);
    if (
      !/\.(?:tsx|jsx|vue|svelte)$/.test(file) ||
      /\.(?:server|island|test|spec|stories)\.\w+$/.test(file)
    ) {
      return {};
    }
    return {
      ImportDeclaration(node) {
        if (!CLIENT_STUBS.has(node.source.value)) {
          return;
        }
        const { sourceCode } = context;
        const calls = sourceCode.getDeclaredVariables(node).some(({ defs, references }) =>
          references.some((reference) => {
            const name = usedName(defs[0]?.node, reference);
            return (
              name !== undefined &&
              !BROWSER_ERRORS.has(name) &&
              alwaysCalls(reference, sourceCode.ast)
            );
          }),
        );
        if (calls && isBrowserPage(file)) {
          const page = basename(file).replace(/\.\w+$/, '');
          context.report({
            node: node.source,
            message: `This page also runs in the browser, where '${node.source.value}' doesn't work. Use it in ${page}.server.ts, and pass the result as a prop.`,
          });
        }
      },
    };
  },
};
