import type { Context, ESTree, Visitor } from 'vite-plus/lint/plugins';
import { readOtherParts } from './app-types.ts';

type ImportNode =
  | ESTree.ImportDeclaration
  | ESTree.ExportNamedDeclaration
  | ESTree.ExportAllDeclaration
  | ESTree.ImportExpression;

export type ImportSource = { node: ESTree.StringLiteral; specifier: string; typeOnly: boolean };

/** What the scope manager adds to a reference in TypeScript code. */
type TypeReference = { identifier: ESTree.Node; isTypeReference?: boolean };

/** Whether the code uses the import only as types, or not at all. The build removes it then. */
function isUsedAsType(context: Context, node: ESTree.ImportDeclaration): boolean {
  const { sourceCode, filename } = context;
  const other = readOtherParts(filename, sourceCode.text);
  return (
    node.specifiers.length > 0 &&
    sourceCode.getDeclaredVariables(node).every(
      ({ name, references }) =>
        // The template of a component can use an import that its script doesn't use.
        (references.length > 0 || !new RegExp(String.raw`\b${name}\b`).test(other?.text ?? '')) &&
        (references as Array<TypeReference>).every(
          ({ identifier, isTypeReference }) =>
            isTypeReference || identifier.parent?.type === 'TSTypeQuery',
        ),
    )
  );
}

function isTypeOnly(context: Context, node: ImportNode): boolean {
  switch (node.type) {
    case 'ImportExpression':
      return false;
    case 'ImportDeclaration':
      return node.importKind === 'type' || isUsedAsType(context, node);
    case 'ExportNamedDeclaration':
      return (
        node.exportKind === 'type' ||
        (node.specifiers.length > 0 &&
          node.specifiers.every((specifier) => specifier.exportKind === 'type'))
      );
    default:
      return node.exportKind === 'type';
  }
}

/** Visit every module a file imports or re-exports, `import()` included. */
export function visitImports(
  context: Context,
  check: (context: Context, source: ImportSource) => void,
): Visitor {
  const visit = (node: ImportNode) => {
    const { source } = node;
    if (source?.type === 'Literal' && typeof source.value === 'string') {
      check(context, {
        node: source,
        specifier: source.value,
        typeOnly: isTypeOnly(context, node),
      });
    }
  };
  return {
    ImportDeclaration: visit,
    ExportNamedDeclaration: visit,
    ExportAllDeclaration: visit,
    ImportExpression: visit,
  };
}
