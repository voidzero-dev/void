import { parseSync } from 'vite';
import {
  asAstProgram,
  isCallExpression,
  isIdentifier,
  isMemberExpression,
  isObjectExpression,
  moduleExportName,
} from './ast.ts';
import type {
  AstExportNamedDeclaration,
  AstImportDeclaration,
  AstImportNamespaceSpecifier,
  AstImportSpecifier,
  AstNode,
  AstVariableDeclaration,
} from './ast.ts';
import { isResourceName, isWorkflowName } from './resource-name.ts';
import { staticLiteral, unwrapStaticExpression } from './static-exports.ts';

/** Inspect default helper definitions without running application code. */
export function readResourceDefinition(
  filename: string,
  source: string,
  helpers: ReadonlySet<string>,
  convention?: 'workflows',
): { helper: string; options?: AstNode; name?: string } | null {
  let parsed: ReturnType<typeof parseSync>;
  try {
    parsed = parseSync(filename, source);
  } catch (error) {
    if (convention === 'workflows' && source.includes('void/workflows')) {
      throw new Error(`workflows: could not parse ${filename}`, { cause: error });
    }
    return null;
  }
  // A fatal parse error can leave the AST empty and even stop before the import.
  // Keep unrelated scripts in workflows/ outside the convention.
  if (
    convention === 'workflows' &&
    parsed.errors.length > 0 &&
    (parsed.module.staticImports.some(
      ({ moduleRequest }) => moduleRequest.value === 'void/workflows',
    ) ||
      /\bfrom\s*['"]void\/workflows['"]/.test(source))
  ) {
    const hint = filename.endsWith('.cjs') ? ' Use .mjs for ES module syntax.' : '';
    throw new SyntaxError(
      `workflows: could not parse ${filename}.${hint}\n${parsed.errors[0].codeframe}`,
    );
  }
  const program = asAstProgram(parsed.program);

  const constants = new Map<string, AstNode>();
  const definitions = new Map<string, AstNode>();
  const importedHelpers = new Map<string, string>();
  const namespaces = new Map<string, ReadonlySet<string>>();
  const destructured: Array<{ pattern: AstNode; source: AstNode }> = [];
  const bindings = new Set<string>();
  let defaultExport: AstNode | undefined;
  let commonJsExport: AstNode | undefined;
  const isWorkflowRequire = (node: AstNode | undefined) =>
    convention === 'workflows' &&
    isCallExpression(node) &&
    isIdentifier(node.callee) &&
    node.callee.name === 'require' &&
    staticLiteral(node.arguments?.[0]) === 'void/workflows';
  function recordBindings(node: AstNode | undefined): void {
    if (isIdentifier(node)) {
      bindings.add(node.name);
    } else if (node?.type === 'ObjectPattern') {
      for (const property of (node.properties as Array<AstNode> | undefined) ?? []) {
        recordBindings(
          (property.type === 'RestElement' ? property.argument : property.value) as
            | AstNode
            | undefined,
        );
      }
    } else if (node?.type === 'ArrayPattern') {
      for (const element of (node.elements as Array<AstNode> | undefined) ?? []) {
        recordBindings(element);
      }
    } else if (node?.type === 'AssignmentPattern' || node?.type === 'RestElement') {
      recordBindings((node.left ?? node.argument) as AstNode | undefined);
    }
  }
  for (const statement of program.body ?? []) {
    if (convention === 'workflows' && statement.type === 'ExpressionStatement') {
      const assignment = statement.expression as AstNode;
      const left = assignment.left as AstNode | undefined;
      if (
        assignment.type === 'AssignmentExpression' &&
        assignment.operator === '=' &&
        isMemberExpression(left) &&
        isIdentifier(left.object) &&
        ((left.object.name === 'module' && moduleExportName(left.property) === 'exports') ||
          (left.object.name === 'exports' && moduleExportName(left.property) === 'default'))
      ) {
        commonJsExport = assignment.right as AstNode;
      }
    }
    if (statement.type === 'ExportDefaultDeclaration') {
      defaultExport = statement.declaration as AstNode;
    } else if (
      convention === 'workflows' &&
      statement.type === 'ExportNamedDeclaration' &&
      !statement.source &&
      statement.exportKind !== 'type'
    ) {
      const named = statement as AstExportNamedDeclaration;
      const specifier = named.specifiers?.find(
        (item) => item.exportKind !== 'type' && moduleExportName(item.exported) === 'default',
      );
      if (specifier) {
        defaultExport = specifier.local;
      }
    }
    if (statement.type === 'ImportDeclaration') {
      const declaration = statement as AstImportDeclaration;
      const source = declaration.source.value;
      const supported =
        source === 'void/ws'
          ? new Set(['defineRoom', 'defineWebSocket'])
          : source === 'void/durable'
            ? new Set(['defineDurableState', 'defineDurableObject'])
            : source === 'void/workflows'
              ? new Set(['defineWorkflow', 'defineWorkflowEntrypoint'])
              : new Set<string>();
      for (const specifier of declaration.specifiers ?? []) {
        const local = specifier.local as AstNode | undefined;
        recordBindings(local);
        if (specifier.type === 'ImportNamespaceSpecifier') {
          namespaces.set((specifier as AstImportNamespaceSpecifier).local.name, supported);
        } else if (specifier.type === 'ImportSpecifier') {
          const named = specifier as AstImportSpecifier;
          const imported = isIdentifier(named.imported)
            ? named.imported.name
            : staticLiteral(named.imported);
          if (typeof imported === 'string' && supported.has(imported) && helpers.has(imported)) {
            importedHelpers.set(named.local.name, imported);
          }
        }
      }
      continue;
    }
    const declaration =
      statement.type === 'ExportNamedDeclaration'
        ? (statement.declaration as AstNode | undefined)
        : statement;
    recordBindings(declaration?.id as AstNode | undefined);
    if (declaration?.type !== 'VariableDeclaration') {
      continue;
    }
    for (const variable of (declaration as AstVariableDeclaration).declarations ?? []) {
      recordBindings(variable.id);
      if (convention === 'workflows' && variable.init && variable.id?.type === 'ObjectPattern') {
        destructured.push({ pattern: variable.id, source: variable.init });
      }
      if (isIdentifier(variable.id) && variable.init) {
        definitions.set(variable.id.name, variable.init);
        if (declaration.kind === 'const') {
          constants.set(variable.id.name, variable.init);
        }
      }
    }
  }

  function resolve(node: AstNode | undefined, seen = new Set<string>()): AstNode | undefined {
    node = unwrapStaticExpression(node);
    if (!isIdentifier(node) || !constants.has(node.name) || seen.has(node.name)) {
      return node;
    }
    seen.add(node.name);
    return resolve(constants.get(node.name), seen);
  }

  // Imports are hoisted. Resolve namespace aliases once all top-level declarations are known.
  for (const { pattern, source } of destructured) {
    const namespace = resolve(source);
    const supported = isIdentifier(namespace) ? namespaces.get(namespace.name) : undefined;
    if (!supported && !isWorkflowRequire(namespace)) {
      continue;
    }
    for (const property of pattern.properties as Array<AstNode>) {
      const key = property.key as AstNode | undefined;
      const name = property.computed ? staticLiteral(resolve(key)) : moduleExportName(key);
      const local = property.value as AstNode | undefined;
      if (
        typeof name === 'string' &&
        helpers.has(name) &&
        (!supported || supported.has(name)) &&
        isIdentifier(local)
      ) {
        importedHelpers.set(local.name, name);
      }
    }
  }

  type StaticName = { present: boolean; value?: string };

  function isStaticUndefined(node: AstNode | undefined): boolean {
    node = resolve(node);
    return isIdentifier(node) && node.name === 'undefined' && !bindings.has(node.name);
  }

  function readName(options: AstNode | undefined, seen = new Set<AstNode>()): StaticName {
    options = resolve(options);
    if (!isObjectExpression(options) || seen.has(options)) {
      return { present: false };
    }
    seen.add(options);
    let name: StaticName = { present: false };
    for (const property of options.properties ?? []) {
      if (property.type === 'SpreadElement') {
        const spread = resolve(property.argument as AstNode | undefined);
        if (isObjectExpression(spread)) {
          const spreadName = readName(spread, seen);
          if (spreadName.present) {
            name = spreadName;
          }
        } else if (name.value !== undefined) {
          throw new Error(`${filename}: resource name cannot be overridden by a dynamic spread.`);
        }
        continue;
      }
      if (property.type !== 'Property') {
        continue;
      }
      const key = property.key as AstNode | undefined;
      const keyName = !property.computed && isIdentifier(key) ? key.name : staticLiteral(key);
      if (keyName !== 'name') {
        if (property.computed && keyName === undefined && name.value !== undefined) {
          throw new Error(`${filename}: resource name cannot be overridden by a dynamic key.`);
        }
        continue;
      }
      const valueNode = property.value as AstNode | undefined;
      if (isStaticUndefined(valueNode)) {
        name = { present: true };
        continue;
      }
      const value = staticLiteral(resolve(valueNode));
      const validName = convention === 'workflows' ? isWorkflowName : isResourceName;
      if (!validName(value)) {
        const requirement =
          convention === 'workflows' ? 'a letter or digit' : 'a word starting with a letter';
        throw new Error(
          `${filename}: resource name must be a static string containing ${requirement}.`,
        );
      }
      name = { present: true, value };
    }
    seen.delete(options);
    return name;
  }

  function resourceCall(node: AstNode | undefined) {
    const call = resolve(node);
    if (!isCallExpression(call)) {
      return null;
    }
    const callee = resolve(call.callee);
    let helper: string | undefined;
    if (isIdentifier(callee)) {
      helper =
        importedHelpers.get(callee.name) ??
        (convention !== 'workflows' && helpers.has(callee.name) ? callee.name : undefined);
    } else if (isMemberExpression(callee)) {
      const namespace = resolve(callee.object);
      const property =
        !callee.computed && isIdentifier(callee.property)
          ? callee.property.name
          : staticLiteral(callee.property);
      if (
        typeof property === 'string' &&
        helpers.has(property) &&
        ((isIdentifier(namespace) && namespaces.get(namespace.name)?.has(property)) ||
          isWorkflowRequire(namespace))
      ) {
        helper = property;
      }
    }
    if (!helper) {
      return null;
    }
    return { helper, options: resolve(call.arguments?.[0]) };
  }

  const declaration = unwrapStaticExpression(defaultExport);
  const definition = resourceCall(
    isIdentifier(declaration) ? definitions.get(declaration.name) : declaration,
  );
  if (!definition) {
    if (convention === 'workflows') {
      if (resourceCall(commonJsExport)) {
        throw new Error(
          `workflows: ${filename} uses CommonJS. Use an ES module such as .mjs with import and export default for this Workflow definition.`,
        );
      }
      const hasWorkflow =
        [...definitions.values()].some(resourceCall) ||
        program.body?.some(
          (node) => node.type === 'ExpressionStatement' && resourceCall(node.expression as AstNode),
        );
      if (hasWorkflow) {
        throw new Error(`workflows: ${filename} must default-export its Workflow definition.`);
      }
    }
    return null;
  }
  const name = readName(definition.options).value;
  return { ...definition, ...(name === undefined ? {} : { name }) };
}
