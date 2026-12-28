import type { Context, ESTree, Visitor } from 'vite-plus/lint/plugins';

type ImportNode =
  | ESTree.ImportDeclaration
  | ESTree.ExportNamedDeclaration
  | ESTree.ExportAllDeclaration
  | ESTree.ImportExpression;

export type ImportSource = { node: ESTree.StringLiteral; specifier: string; typeOnly: boolean };

function isTypeOnly(node: ImportNode): boolean {
  if (node.type === 'ImportExpression') {
    return false;
  }
  if (node.type === 'ImportDeclaration') {
    return (
      node.importKind === 'type' ||
      (node.specifiers.length > 0 &&
        node.specifiers.every(
          (specifier) => specifier.type === 'ImportSpecifier' && specifier.importKind === 'type',
        ))
    );
  }
  return node.exportKind === 'type';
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
        typeOnly: isTypeOnly(node),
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
