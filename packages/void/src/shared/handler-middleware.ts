import { isCallExpression, isIdentifier, moduleExportName } from './ast.ts';
import type {
  AstFunctionDeclaration,
  AstImportDeclaration,
  AstImportNamespaceSpecifier,
  AstImportSpecifier,
  AstMemberExpression,
  AstNode,
  AstVariableDeclaration,
} from './ast.ts';
import type { ModuleExports } from './module-exports.ts';
import { unwrapStaticExpression } from './static-exports.ts';

/** What a module calls `defineHandler`, and the namespaces it can be in. */
function defineHandlerNames(body: ReadonlyArray<AstNode>) {
  const names = new Set<string>();
  const namespaces = new Set<string>();
  for (const statement of body) {
    if (statement.type !== 'ImportDeclaration') {
      continue;
    }
    const { source, specifiers } = statement as AstImportDeclaration;
    if (source.value !== 'void' && source.value !== 'void/handler') {
      continue;
    }
    for (const specifier of specifiers ?? []) {
      if (specifier.type === 'ImportNamespaceSpecifier') {
        namespaces.add((specifier as AstImportNamespaceSpecifier).local.name);
      } else if (
        specifier.type === 'ImportSpecifier' &&
        moduleExportName((specifier as AstImportSpecifier).imported) === 'defineHandler'
      ) {
        names.add((specifier as AstImportSpecifier).local.name);
      }
    }
  }
  /** Whether a call is to `defineHandler()`, or to what `defineHandler.withValidator()` returns. */
  return function isDefineHandler(callee: AstNode | undefined): boolean {
    if (isIdentifier(callee)) {
      return names.has(callee.name);
    }
    if (isCallExpression(callee)) {
      return isDefineHandler(callee.callee);
    }
    if (callee?.type !== 'MemberExpression') {
      return false;
    }
    const { object, property } = callee as AstMemberExpression;
    return (
      isDefineHandler(object) ||
      (isIdentifier(object) &&
        namespaces.has(object.name) &&
        isIdentifier(property) &&
        property.name === 'defineHandler')
    );
  };
}

/** The value of a top-level variable or function, exported or not. */
function topLevelValue(body: ReadonlyArray<AstNode>, name: string): AstNode | undefined {
  for (const statement of body) {
    const declaration =
      statement.type === 'ExportNamedDeclaration'
        ? (statement.declaration as AstNode | null | undefined)
        : statement;
    if (declaration?.type === 'FunctionDeclaration') {
      const { id } = declaration as AstFunctionDeclaration;
      if (isIdentifier(id) && id.name === name) {
        return declaration;
      }
    }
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

const isFunction = (node: AstNode | undefined): boolean =>
  node !== undefined &&
  ['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration'].includes(node.type);

/**
 * Whether a handler can have middleware of its own, as `defineHandler(middleware, handler)` does. Only
 * a function in the file, alone or as `defineHandler(fn)`, surely has none. One that another file or a
 * helper made can have some, and the app finds out when it runs.
 */
export function mayHaveOwnMiddleware(module: ModuleExports, name: string): boolean {
  const body = module.program.body ?? [];
  const isDefineHandler = defineHandlerNames(body);
  const resolve = (node: AstNode | undefined): AstNode | undefined => {
    const value = unwrapStaticExpression(node);
    return isIdentifier(value) ? unwrapStaticExpression(topLevelValue(body, value.name)) : value;
  };
  const exported = module.exports.filter((item) => !item.typeOnly && item.name === name);
  if (exported.length === 0) {
    return module.starSources.length > 0;
  }
  return exported.some(({ form }) => {
    if (form.type === 'function') {
      return false;
    }
    const value =
      form.type === 'variable'
        ? resolve(form.init)
        : form.type === 'default'
          ? resolve(form.declaration)
          : form.type === 'specifier' && form.source === undefined
            ? resolve(form.local)
            : undefined;
    if (isCallExpression(value) && isDefineHandler(value.callee)) {
      const [handler, ...others] = value.arguments ?? [];
      return others.length > 0 || !isFunction(resolve(handler));
    }
    return !isFunction(value);
  });
}
