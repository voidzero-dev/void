import type { ESTree, Fix, Fixer, SourceCode } from 'vite-plus/lint/plugins';

type Position = { offset: number; before: string; after: string };

/** Comments that have to come before all code, or that apply to more than the next line. */
const FILE_COMMENT =
  /^[/!]|@(?:ts-(?:no)?check|jsx|license|file)|(?:eslint|oxlint)-(?!disable-next-line)/;

/** A new line below `node`. A comment at the end of the line stays there. */
function lineBelow(text: string, node: ESTree.Node, newline: string): Position {
  const lineStart = text.lastIndexOf('\n', node.range[0] - 1) + 1;
  const indentation = /^[^\S\r\n]*/.exec(text.slice(lineStart))?.[0] ?? '';
  const rest = /^[^\S\r\n]*(?:\/\/[^\r\n]*|\/\*[^\r\n]*?\*\/[^\S\r\n]*)?(?=\r?\n|$)/.exec(
    text.slice(node.range[1]),
  );
  return {
    offset: node.range[1] + (rest?.[0].length ?? 0),
    before: `${newline}${indentation}`,
    after: '',
  };
}

/** A new line above `node` and the comments that belong to it. */
function lineAbove(sourceCode: SourceCode, node: ESTree.Node, newline: string): Position {
  const { text } = sourceCode;
  let [offset] = node.range;
  for (const comment of [...sourceCode.getCommentsBefore(node)].reverse()) {
    const gap = text.slice(comment.range[1], offset);
    if (
      comment.type === 'Shebang' ||
      FILE_COMMENT.test(comment.value.trim()) ||
      /\n\s*\n/.test(gap)
    ) {
      break;
    }
    [offset] = comment.range;
  }
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  const indentation = text.slice(lineStart, offset);
  return { offset, before: '', after: `${newline}${indentation.trim() ? '' : indentation}` };
}

/** Where a new import can't separate a comment from the line that the comment is for. */
function newImportPosition(
  sourceCode: SourceCode,
  imports: Array<ESTree.Node>,
  newline: string,
): Position {
  const { text, ast } = sourceCode;
  // 'use client' has to stay the first statement.
  const directives = ast.body.filter((node) => 'directive' in node && node.directive);
  const previous = imports.at(-1) ?? directives.at(-1);
  return previous
    ? lineBelow(text, previous, newline)
    : lineAbove(sourceCode, ast.body[0] ?? ast, newline);
}

/** Import `names` from `source`, in an existing import if there is one. */
export function addTypeImport(
  sourceCode: SourceCode,
  source: string,
  names: Array<string>,
): (fixer: Fixer) => Fix {
  return (fixer) => {
    const imports = sourceCode.ast.body.filter(
      (node) => node.type === 'ImportDeclaration' || node.type === 'TSImportEqualsDeclaration',
    );
    const declarations = imports.filter((node) => node.type === 'ImportDeclaration');
    const existing = declarations.find(
      (node) =>
        node.source.value === source &&
        node.specifiers.some((specifier) => specifier.type === 'ImportSpecifier'),
    );
    const last = existing?.specifiers.at(-1);
    if (existing && last) {
      const prefix = existing.importKind === 'type' ? '' : 'type ';
      return fixer.insertTextAfter(last, names.map((name) => `, ${prefix}${name}`).join(''));
    }
    const quote = declarations[0]?.source.raw?.startsWith('"') ? '"' : "'";
    const statement = `import type { ${names.join(', ')} } from ${quote}${source}${quote};`;
    const newline = sourceCode.text.includes('\r\n') ? '\r\n' : '\n';
    const { offset, before, after } = newImportPosition(sourceCode, imports, newline);
    return fixer.insertTextAfterRange([offset, offset], `${before}${statement}${after}`);
  };
}
