import { isCallExpression, isIdentifier, moduleExportName } from './ast.ts';
import type {
  AstImportDeclaration,
  AstImportSpecifier,
  AstNode,
  AstVariableDeclaration,
} from './ast.ts';
import type { ModuleExports } from './module-exports.ts';
import { unwrapStaticExpression } from './static-exports.ts';

/** The names a module gives `defineHandler`, whatever it imports it as. */
function defineHandlerNames(body: ReadonlyArray<AstNode>): Set<string> {
  const names = new Set<string>();
  for (const statement of body) {
    if (statement.type !== 'ImportDeclaration') {
      continue;
    }
    const { source, specifiers } = statement as AstImportDeclaration;
    if (source.value !== 'void' && source.value !== 'void/handler') {
      continue;
    }
    for (const specifier of specifiers ?? []) {
      if (
        specifier.type === 'ImportSpecifier' &&
        moduleExportName((specifier as AstImportSpecifier).imported) === 'defineHandler'
      ) {
        names.add((specifier as AstImportSpecifier).local.name);
      }
    }
  }
  return names;
}

/** The value of a top-level `const`, `let` or `var`, exported or not. */
function topLevelValue(body: ReadonlyArray<AstNode>, name: string): AstNode | undefined {
  for (const statement of body) {
    const declaration =
      statement.type === 'ExportNamedDeclaration'
        ? (statement.declaration as AstNode | null | undefined)
        : statement;
    if (declaration?.type !== 'VariableDeclaration') {
      continue;
    }
    for (const variable of (declaration as AstVariableDeclaration).declarations ?? []) {
      if (isIdentifier(variable.id) && variable.id.name === name) {
        return variable.init;
      }
    }
  }
  return undefined;
}

/**
 * Whether an export is `defineHandler(middleware, handler)`, as far as the source shows. A check
 * inside the handler, or in a helper that calls `defineHandler()`, can't be seen.
 */
export function exportsHandlerMiddleware(module: ModuleExports, name: string): boolean {
  const body = module.program.body ?? [];
  const handlers = defineHandlerNames(body);
  return module.exports.some(({ name: exported, typeOnly, form }) => {
    if (typeOnly || exported !== name || handlers.size === 0) {
      return false;
    }
    let value: AstNode | undefined;
    if (form.type === 'variable') {
      value = form.init;
    } else if (form.type === 'default') {
      value = form.declaration;
    } else if (form.type === 'specifier' && form.source === undefined) {
      value = form.local;
    }
    value = unwrapStaticExpression(value);
    if (isIdentifier(value)) {
      value = unwrapStaticExpression(topLevelValue(body, value.name));
    }
    if (
      !isCallExpression(value) ||
      !isIdentifier(value.callee) ||
      !handlers.has(value.callee.name)
    ) {
      return false;
    }
    const parameters = value.arguments ?? [];
    return parameters.length > 1 || parameters[0]?.type === 'SpreadElement';
  });
}
