import { isLiteral } from './ast.ts';
import type { AstLiteral, AstNode } from './ast.ts';
import type { ModuleExports } from './module-exports.ts';

/** How a module exports some names, as far as its source shows without running it. */
export type StaticExports = {
  /** Initializers of `export const name = value` declarations. */
  initializers: Map<string, AstNode>;
  /**
   * Names exported in a form whose value only running the module reveals: export
   * lists and re-exports, `let` and `var`, destructuring, functions, classes and enums.
   */
  unreadable: Set<string>;
  /** `export * from` may export any of the names. */
  exportsAll: boolean;
};

const LINE_TERMINATORS = new Set(['\n', '\r', '\u2028', '\u2029']);

/**
 * Whether `export` is followed by `*` once whitespace and comments are skipped,
 * so a comment between the two still counts. True only means the source needs
 * parsing: the text may sit in a string or comment. This is a scan because a
 * regular expression that skips repeated comments can backtrack exponentially.
 */
export function mayExportAll(source: string): boolean {
  for (
    let index = source.indexOf('export');
    index !== -1;
    index = source.indexOf('export', index + 1)
  ) {
    let cursor = index + 'export'.length;
    while (cursor < source.length) {
      if (/\s/.test(source[cursor])) {
        cursor += 1;
      } else if (source.startsWith('/*', cursor)) {
        const end = source.indexOf('*/', cursor + 2);
        cursor = end === -1 ? source.length : end + 2;
      } else if (source.startsWith('//', cursor)) {
        cursor += 2;
        while (cursor < source.length && !LINE_TERMINATORS.has(source[cursor])) {
          cursor += 1;
        }
      } else {
        break;
      }
    }
    if (source[cursor] === '*') {
      return true;
    }
  }
  return false;
}

/** Read how a module exports `names` without evaluating user code. Type-only exports are skipped. */
export function staticExports(
  moduleExports: ModuleExports,
  names: ReadonlySet<string>,
): StaticExports {
  const result: StaticExports = {
    initializers: new Map(),
    unreadable: new Set(),
    exportsAll: moduleExports.starSources.length > 0,
  };
  for (const { name, typeOnly, form } of moduleExports.exports) {
    if (typeOnly || !names.has(name) || form.type === 'default') {
      continue;
    }
    if (form.type === 'variable' && form.kind === 'const' && form.identifier && form.init) {
      result.initializers.set(name, form.init);
    } else {
      result.unreadable.add(name);
    }
  }
  return result;
}

/** Whether an expression has the same value as the one inside it, such as `(value as string)!`. */
export function isTransparentExpression({ type }: { type: string }): boolean {
  return [
    'ParenthesizedExpression',
    'TSAsExpression',
    'TSInstantiationExpression',
    'TSNonNullExpression',
    'TSSatisfiesExpression',
    'TSTypeAssertion',
  ].includes(type);
}

export function unwrapStaticExpression<Node extends { type: string; expression?: unknown }>(
  node: Node | undefined,
): Node | undefined {
  while (node && isTransparentExpression(node)) {
    node = node.expression as Node | undefined;
  }
  return node;
}

export function staticLiteral(
  expression: { type: string } | undefined,
): AstLiteral['value'] | undefined {
  const node = unwrapStaticExpression(expression as AstNode | undefined);
  if (isLiteral(node)) {
    return node.value;
  }
  if (node?.type === 'TemplateLiteral') {
    const expressions = node.expressions as Array<AstNode> | undefined;
    const quasis = node.quasis as Array<{ value?: { cooked?: string } }> | undefined;
    if (expressions?.length === 0 && quasis?.length === 1) {
      return quasis[0]?.value?.cooked;
    }
  }
  return undefined;
}
