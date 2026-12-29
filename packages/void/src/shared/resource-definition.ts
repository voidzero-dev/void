import { bindingNames } from './ast-bindings.ts';
import {
  isCallExpression,
  isIdentifier,
  isMemberExpression,
  isObjectExpression,
  moduleExportName,
} from './ast.ts';
import type { AstNode, AstVariableDeclaration } from './ast.ts';
import { readModuleExports } from './module-exports.ts';
import { isResourceName, isWorkflowName } from './resource-name.ts';
import { staticLiteral, unwrapStaticExpression } from './static-exports.ts';

/** Inspect default helper definitions without running application code. */
export function readResourceDefinition<Helper extends string>(
  filename: string,
  module: 'void/ws' | 'void/durable' | 'void/workflows',
  helpers: ReadonlyArray<Helper>,
): {
  helper: Helper;
  options?: AstNode;
  /** Options with a value, as far as the source shows: spreads included, and the last one wins. */
  setOptions: ReadonlySet<string>;
  name?: string;
} | null {
  const isWorkflow = module === 'void/workflows';
  const analysis = readModuleExports(filename);
  const { program } = analysis;
  // A fatal parse error can leave the AST empty and even stop before the import.
  // Keep unrelated scripts in workflows/ outside the convention.
  if (
    isWorkflow &&
    analysis.errors.length > 0 &&
    (analysis.module.staticImports.some(
      ({ moduleRequest }) => moduleRequest.value === 'void/workflows',
    ) ||
      /\bfrom\s*['"]void\/workflows['"]/.test(analysis.source))
  ) {
    const hint = filename.endsWith('.cjs') ? ' Use .mjs for ES module syntax.' : '';
    throw new SyntaxError(
      `workflows: could not parse ${filename}.${hint}\n${analysis.errors[0].codeframe}`,
    );
  }

  const constants = new Map<string, AstNode>();
  const definitions = new Map<string, AstNode>();
  const importedHelpers = new Map<string, Helper>();
  const namespaces = new Set<string>();
  const destructured: Array<{ pattern: AstNode; source: AstNode }> = [];
  const bindings = new Set<string>();
  let defaultExport: AstNode | undefined;
  let commonJsExport: AstNode | undefined;
  const isWorkflowRequire = (node: AstNode | undefined) =>
    isWorkflow &&
    isCallExpression(node) &&
    isIdentifier(node.callee) &&
    node.callee.name === 'require' &&
    staticLiteral(node.arguments?.[0]) === 'void/workflows';
  for (const { moduleRequest, entries } of analysis.module.staticImports) {
    for (const { importName, localName } of entries) {
      bindings.add(localName.value);
      if (moduleRequest.value !== module) {
        continue;
      }
      if (importName.kind === 'NamespaceObject') {
        namespaces.add(localName.value);
      }
      const helper = helpers.find((name) => name === importName.name);
      if (helper) {
        importedHelpers.set(localName.value, helper);
      }
    }
  }
  for (const statement of program.body ?? []) {
    if (isWorkflow && statement.type === 'ExpressionStatement') {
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
    }
    const declaration =
      statement.type === 'ExportNamedDeclaration'
        ? (statement.declaration as AstNode | undefined)
        : statement;
    for (const name of bindingNames(declaration?.id as AstNode | undefined)) {
      bindings.add(name);
    }
    if (declaration?.type !== 'VariableDeclaration') {
      continue;
    }
    for (const variable of (declaration as AstVariableDeclaration).declarations ?? []) {
      for (const name of bindingNames(variable.id)) {
        bindings.add(name);
      }
      if (isWorkflow && variable.init && variable.id?.type === 'ObjectPattern') {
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

  function memberHelper(object: AstNode | undefined, key: unknown) {
    const namespace = resolve(object);
    if (
      (isIdentifier(namespace) && namespaces.has(namespace.name)) ||
      isWorkflowRequire(namespace)
    ) {
      return helpers.find((name) => name === key);
    }
  }

  // Namespace imports are hoisted, including those destructured before their declaration.
  for (const { pattern, source } of destructured) {
    for (const property of pattern.properties as Array<AstNode>) {
      const key = property.key as AstNode | undefined;
      const helper = memberHelper(
        source,
        property.computed ? staticLiteral(resolve(key)) : moduleExportName(key),
      );
      const local = property.value as AstNode | undefined;
      if (helper && isIdentifier(local)) {
        importedHelpers.set(local.name, helper);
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
      const validName = isWorkflow ? isWorkflowName : isResourceName;
      if (!validName(value)) {
        const requirement = isWorkflow ? 'a letter or digit' : 'a word starting with a letter';
        throw new Error(
          `${filename}: resource name must be a static string containing ${requirement}.`,
        );
      }
      name = { present: true, value };
    }
    seen.delete(options);
    return name;
  }

  function readSetOptions(
    options: AstNode | undefined,
    set = new Set<string>(),
    seen = new Set<AstNode>(),
  ): Set<string> {
    options = resolve(options);
    if (!isObjectExpression(options) || seen.has(options)) {
      return set;
    }
    seen.add(options);
    for (const property of options.properties ?? []) {
      if (property.type === 'SpreadElement') {
        readSetOptions(property.argument as AstNode | undefined, set, seen);
        continue;
      }
      const key = property.key as AstNode | undefined;
      const name = !property.computed && isIdentifier(key) ? key.name : staticLiteral(key);
      if (typeof name !== 'string') {
        continue;
      }
      const value = resolve(property.value as AstNode | undefined);
      if (
        isStaticUndefined(value) ||
        staticLiteral(value) === null ||
        (value?.type === 'UnaryExpression' && value.operator === 'void')
      ) {
        set.delete(name);
      } else {
        set.add(name);
      }
    }
    seen.delete(options);
    return set;
  }

  function resourceCall(node: AstNode | undefined) {
    const call = resolve(node);
    if (!isCallExpression(call)) {
      return null;
    }
    const callee = resolve(call.callee);
    let helper: Helper | undefined;
    if (isIdentifier(callee)) {
      helper =
        importedHelpers.get(callee.name) ??
        (!isWorkflow ? helpers.find((name) => name === callee.name) : undefined);
    } else if (isMemberExpression(callee)) {
      const key = callee.computed
        ? staticLiteral(callee.property)
        : moduleExportName(callee.property);
      helper = memberHelper(callee.object, key);
    }
    if (!helper) {
      return null;
    }
    return { helper, options: resolve(call.arguments?.[0]) };
  }

  // A local export list can alias a definition to default without a default declaration.
  const alias =
    isWorkflow &&
    analysis.module.staticExports
      .flatMap(({ entries }) => entries)
      .find((entry) => !entry.isType && !entry.moduleRequest && entry.exportName.name === 'default')
      ?.localName.name;
  const declaration = unwrapStaticExpression(defaultExport);
  const nameOfExport = isIdentifier(declaration) ? declaration.name : alias;
  const definition = resourceCall(nameOfExport ? definitions.get(nameOfExport) : declaration);
  if (!definition) {
    if (isWorkflow) {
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
  return {
    ...definition,
    setOptions: readSetOptions(definition.options),
    ...(name === undefined ? {} : { name }),
  };
}
