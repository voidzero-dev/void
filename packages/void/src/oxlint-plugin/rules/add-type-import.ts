import type { ESTree, Fix, Fixer, SourceCode } from 'vite-plus/lint/plugins';

/** `certain` is false if the import could separate a comment from the code that it's for. */
type ImportPosition = { offset: number; before: string; after: string; certain: boolean };

type ImportFix = { fix: (fixer: Fixer) => Fix; certain: boolean };

/** Comments that have to come before all code, or that apply to more than the next line. */
const FILE_COMMENT =
  /^[/!]|@(?:ts-(?:no)?check|jsx|license|file)|(?:eslint|oxlint)-(?!disable-next-line)/;

/** A new line below `node`. A comment at the end of the line stays there. */
function lineBelow(text: string, node: ESTree.Node, newline: string): ImportPosition {
  const lineStart = text.lastIndexOf('\n', node.range[0] - 1) + 1;
  const indentation = /^[^\S\r\n]*/.exec(text.slice(lineStart))?.[0] ?? '';
  const rest = /^[^\S\r\n]*(?:\/\/[^\r\n]*|\/\*[^\r\n]*?\*\/[^\S\r\n]*)?(?=\r?\n|$)/.exec(
    text.slice(node.range[1]),
  );
  return {
    offset: node.range[1] + (rest?.[0].length ?? 0),
    before: `${newline}${indentation}`,
    after: '',
    certain: rest !== null && !rest[0].includes('@ts-'),
  };
}

/** A new line above `node` and the comments that belong to it. */
function lineAbove(sourceCode: SourceCode, node: ESTree.Node, newline: string): ImportPosition {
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
  return {
    offset,
    before: '',
    after: `${newline}${indentation.trim() ? '' : indentation}`,
    certain: !text.slice(0, node.range[0]).includes('@ts-'),
  };
}

/** Import `names` from `source`, in an existing import if there is one. */
export function addTypeImport(
  sourceCode: SourceCode,
  source: string,
  names: Array<string>,
): ImportFix {
  const { text, ast } = sourceCode;
  const imports = ast.body.filter(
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
    const added = names.map((name) => `, ${prefix}${name}`).join('');
    return { fix: (fixer) => fixer.insertTextAfter(last, added), certain: true };
  }
  const quote = declarations[0]?.source.raw?.startsWith('"') ? '"' : "'";
  const statement = `import type { ${names.join(', ')} } from ${quote}${source}${quote};`;
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  // 'use client' has to stay the first statement.
  const directives = ast.body.filter((node) => 'directive' in node && node.directive);
  const previous = imports.at(-1) ?? directives.at(-1);
  const { offset, before, after, certain } = previous
    ? lineBelow(text, previous, newline)
    : lineAbove(sourceCode, ast.body[0] ?? ast, newline);
  return {
    fix: (fixer: Fixer) =>
      fixer.insertTextAfterRange([offset, offset], `${before}${statement}${after}`),
    certain,
  };
}
