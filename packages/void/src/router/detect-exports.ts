import { readFileSync } from 'node:fs';
import { basename } from 'pathslash';
import { parseSync } from 'vite';
import { bindingNames } from '../shared/ast-bindings.ts';
import { asAstProgram, isIdentifier, isLiteral, moduleExportName } from '../shared/ast.ts';
import type {
  AstExportNamedDeclaration,
  AstFunctionDeclaration,
  AstLiteral,
  AstNode,
  AstVariableDeclaration,
} from '../shared/ast.ts';
import { staticExports } from '../shared/static-exports.ts';

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']);

const TRANSPARENT_EXPRESSION_TYPES = new Set([
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
]);

function readBooleanLiteral(node: AstNode | null | undefined): AstLiteral['value'] | undefined {
  while (node && TRANSPARENT_EXPRESSION_TYPES.has(node.type)) {
    node = node.expression as AstNode | undefined;
  }
  return isLiteral(node) ? node.value : undefined;
}

export interface RouteExportsMetadata {
  methods: Array<string>;
  prerender: boolean | undefined;
  /** Set to true when `prerender` was declared in source but ignored (non-literal or re-exported). */
  prerenderIgnored?: true;
  hasGetPrerenderPaths: boolean;
  warnings: Array<string>;
}

/**
 * Inspect top-level named exports of a route file for HTTP methods,
 * `export const prerender = true | false`, and `getPrerenderPaths`.
 */
export function detectRouteExports(absPath: string, displayPath?: string): RouteExportsMetadata {
  const code = readFileSync(absPath, 'utf8');
  const filename = basename(absPath);
  const label = displayPath ?? filename;
  const result: RouteExportsMetadata = {
    methods: [],
    prerender: undefined,
    hasGetPrerenderPaths: false,
    warnings: [],
  };

  let parsed: ReturnType<typeof parseSync>;
  try {
    parsed = parseSync(filename, code);
  } catch {
    return result;
  }

  const program = asAstProgram(parsed.program);

  for (const node of program.body ?? []) {
    if (node.type === 'ExportNamedDeclaration') {
      const declarationNode = node as AstExportNamedDeclaration;
      // `export type { GET }` exports no runtime value — skip the whole statement.
      if (declarationNode.exportKind === 'type') {
        continue;
      }
      // export const GET = ...; export const { GET, POST } = ...; export function POST() { ... }
      const decl = declarationNode.declaration;
      if (decl) {
        if (decl.type === 'VariableDeclaration') {
          for (const declarator of (decl as AstVariableDeclaration).declarations ?? []) {
            for (const name of bindingNames(declarator.id)) {
              if (HTTP_METHODS.has(name)) {
                result.methods.push(name);
              } else if (name === 'getPrerenderPaths') {
                result.hasGetPrerenderPaths = true;
              }
            }
          }
        } else if (decl.type === 'FunctionDeclaration') {
          const fn = decl as AstFunctionDeclaration;
          if (isIdentifier(fn.id)) {
            if (HTTP_METHODS.has(fn.id.name)) {
              result.methods.push(fn.id.name);
            } else if (fn.id.name === 'getPrerenderPaths') {
              result.hasGetPrerenderPaths = true;
            }
          }
        }
      }
      // export { GET, POST } (specifiers)
      if (declarationNode.specifiers) {
        for (const spec of declarationNode.specifiers) {
          // `export { type GET }` re-exports a type, not a runtime handler.
          if (spec.exportKind === 'type') {
            continue;
          }
          const exported = moduleExportName(spec.exported);
          if (exported) {
            if (HTTP_METHODS.has(exported)) {
              result.methods.push(exported);
            } else if (exported === 'getPrerenderPaths') {
              result.hasGetPrerenderPaths = true;
            }
          }
        }
      }
    }
  }

  const settings = staticExports(program, new Set(['prerender']));
  if (settings.unreadable.has('prerender')) {
    result.prerenderIgnored = true;
    result.warnings.push(
      `routes: prerender in '${label}' is ignored. Declare it in that file as \`export const prerender = <boolean>\`; re-exported settings and other export forms are not read.`,
    );
  } else {
    const initializer = settings.initializers.get('prerender');
    if (initializer) {
      const value = readBooleanLiteral(initializer);
      if (typeof value === 'boolean') {
        result.prerender = value;
      } else {
        result.prerenderIgnored = true;
        result.warnings.push(
          `routes: prerender in '${label}' is ignored. It must be \`true\` or \`false\`.`,
        );
      }
    }
  }
  if (settings.exportsAll) {
    result.warnings.push(
      `routes: '${label}' uses \`export * from\`. Void does not see route exports through it, so export handlers by name (for example \`export { GET } from '...'\` or \`getPrerenderPaths\`) and declare \`prerender\` in that file with \`export const\`.`,
    );
  }

  return result;
}
