import type { ESTree, Fix, Fixer, SourceCode } from 'vite-plus/lint/plugins';

export const TYPES_SOURCE = 'void/cloudflare';

type ImportPosition = { offset: number; before: string; after: string };

/** Comments that have to come before all code, or that apply to more than the next line. */
const FILE_COMMENT =
  /^[/!]|@(?:jsx|license|file|module|packageDocumentation)|(?:eslint|oxlint)-(?!disable-next-line)|biome-ignore-all|deno-lint-ignore-file|@(?:jest|vitest)-|\bcopyright\b|SPDX-|\bdo not (?:edit|modify)\b|@generated\b/i;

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
  };
}

/** The first part of `statement`. The range of an exported class starts after its decorators. */
function firstPart(statement: ESTree.Node): ESTree.Node {
  const declaration = 'declaration' in statement ? statement.declaration : undefined;
  const decorator =
    declaration?.type === 'ClassDeclaration' ? declaration.decorators[0] : undefined;
  return decorator && decorator.range[0] < statement.range[0] ? decorator : statement;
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
  };
}

/** Import Cloudflare's types `names`, in an existing import if there is one. */
export function addTypeImport(sourceCode: SourceCode, names: Array<string>): (fixer: Fixer) => Fix {
  const { text, ast } = sourceCode;
  const imports = ast.body.filter(
    (node) => node.type === 'ImportDeclaration' || node.type === 'TSImportEqualsDeclaration',
  );
  const declarations = imports.filter((node) => node.type === 'ImportDeclaration');
  const existing = declarations.find(
    (node) =>
      node.source.value === TYPES_SOURCE &&
      node.specifiers.some((specifier) => specifier.type === 'ImportSpecifier'),
  );
  const last = existing?.specifiers.at(-1);
  if (existing && last) {
    const prefix = existing.importKind === 'type' ? '' : 'type ';
    const added = names.map((name) => `, ${prefix}${name}`).join('');
    return (fixer) => fixer.insertTextAfter(last, added);
  }
  const quote = declarations[0]?.source.raw?.startsWith('"') ? '"' : "'";
  const statement = `import type { ${names.join(', ')} } from ${quote}${TYPES_SOURCE}${quote};`;
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  // 'use client' has to stay the first statement.
  const directives = ast.body.filter((node) => 'directive' in node && node.directive);
  const previous = imports.at(-1) ?? directives.at(-1);
  const { offset, before, after } = previous
    ? lineBelow(text, previous, newline)
    : lineAbove(sourceCode, firstPart(ast.body[0] ?? ast), newline);
  return (fixer) => fixer.insertTextAfterRange([offset, offset], `${before}${statement}${after}`);
}
