import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { parse as parseJson } from 'jsonc-parser';
import { basename, dirname, join, toSlash } from 'pathslash';
import type { Context, ESTree, Reference, Rule } from 'vite-plus/lint/plugins';
import { CLIENT_STUBS } from '../../client-stubs.ts';
import { asAstProgram, isIdentifier } from '../../shared/ast.ts';
import type { AstNode } from '../../shared/ast.ts';
import { staticLiteral, unwrapStaticExpression } from '../../shared/static-exports.ts';
import { findPackageRoot } from './app-files.ts';
import { TEST_FILE } from './test-file.ts';
import { isTypeOnly } from './type-reference.ts';

/** What code can check to use the import only on the server. The build removes it for the browser. */
const RUNTIME_CHECK =
  /\btypeof\s+[\w.]+\s*[!=]==?\s*["'`]undefined|\b(?:globalThis|window|document|navigator|localStorage|process)\b/;
/** Also a part of a name, such as `onServer` or `inBrowser`, because an app can name its own check. */
const RUNTIME_NAME = /server|browser|client|ssr/i;
const QUOTED_TEXT = /(["'])(?:\\.|(?!\1)[^\\\n])*\1/g;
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
  const { dependencies, devDependencies } = JSON.parse(
    readFileSync(join(root, 'package.json'), 'utf8'),
  ) as Record<'dependencies' | 'devDependencies', Record<string, string> | undefined>;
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
    !/(?:^|\/)(?:_|layout\.\w+$)/.test(file.slice(folder.length))
  );
}

/** Whether the code can check where it runs. The path of an import, such as `./index.server`, doesn't. */
function checksRuntime(text: string): boolean {
  return RUNTIME_CHECK.test(text) || RUNTIME_NAME.test(text.replaceAll(QUOTED_TEXT, ''));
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

/** Whether the script uses an import as a value. The build removes one that it uses only as types. */
function usesValue({ sourceCode }: Context, node: ESTree.ImportDeclaration): boolean {
  return sourceCode.getDeclaredVariables(node).some(({ defs, references }) =>
    references.some((reference) => {
      const name = usedName(defs[0]?.node, reference);
      return name !== undefined && !BROWSER_ERRORS.has(name) && !isTypeOnly(reference);
    }),
  );
}

/** Reports a page that imports an entry that the client build replaces with a placeholder. */
export const noServerImportInPageRule: Rule = {
  meta: { type: 'problem' },
  create(context) {
    const file = toSlash(context.filename);
    if (
      !/\.(?:tsx|jsx|vue|svelte)$/.test(file) ||
      /\.(?:server|island)\.\w+$/.test(file) ||
      TEST_FILE.test(file)
    ) {
      return {};
    }
    return {
      ImportDeclaration(node) {
        const specifier = node.source.value;
        if (
          node.importKind !== 'type' &&
          CLIENT_STUBS.has(specifier) &&
          usesValue(context, node) &&
          !checksRuntime(context.sourceCode.text) &&
          isBrowserPage(file)
        ) {
          const page = basename(file).replace(/\.\w+$/, '');
          context.report({
            node: node.source,
            message: `This page also runs in the browser, where '${specifier}' doesn't work. Use it in ${page}.server.ts, and pass the result as a prop.`,
          });
        }
      },
    };
  },
};
