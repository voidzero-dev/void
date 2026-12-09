import { readFileSync } from 'node:fs';
import { basename } from 'pathslash';
import { parseSync } from 'vite';
import { bindingNames } from '../shared/ast-bindings.ts';
import { asAstProgram, isIdentifier, moduleExportName } from '../shared/ast.ts';
import type {
  AstExportNamedDeclaration,
  AstFunctionDeclaration,
  AstVariableDeclaration,
} from '../shared/ast.ts';
import { staticExports, staticLiteral } from '../shared/static-exports.ts';

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']);
const ROUTE_SETTINGS = new Set(['prerender', 'getPrerenderPaths']);

type RouteExports = {
  methods: Array<string>;
  prerender?: true;
  hasGetPrerenderPaths?: true;
};

/**
 * Detect which HTTP method names are exported from a route file.
 * Scans top-level named exports for identifiers matching HTTP methods.
 */
export function detectRouteExports(absPath: string): RouteExports {
  const code = readFileSync(absPath, 'utf8');
  const filename = basename(absPath);
  let parsed: ReturnType<typeof parseSync>;
  try {
    parsed = parseSync(filename, code);
  } catch {
    return { methods: [] };
  }

  const methods: Array<string> = [];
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
            methods.push(...bindingNames(declarator.id).filter((name) => HTTP_METHODS.has(name)));
          }
        } else if (decl.type === 'FunctionDeclaration') {
          const fn = decl as AstFunctionDeclaration;
          if (isIdentifier(fn.id) && HTTP_METHODS.has(fn.id.name)) {
            methods.push(fn.id.name);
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
          if (exported && HTTP_METHODS.has(exported)) {
            methods.push(exported);
          }
        }
      }
    }
  }

  const { initializers, unreadable } = staticExports(program, ROUTE_SETTINGS);
  return {
    methods,
    ...(staticLiteral(initializers.get('prerender')) === true && { prerender: true }),
    ...((initializers.has('getPrerenderPaths') || unreadable.has('getPrerenderPaths')) && {
      hasGetPrerenderPaths: true,
    }),
  };
}
