import { relative } from 'pathslash';
import type { ESTree, Rule, Variable } from 'vite-plus/lint/plugins';
import { TEST_FILE } from './test-file.ts';

type SyntaxNode = ESTree.Node;
type ModuleVariable = { name: string; init: SyntaxNode | undefined };
/** The value that an expression selects: the fields of `path` in `node`. */
type SelectedValue = { node: SyntaxNode; path: Array<string> };

const HANDLER_FACTORIES = new Set(['defineHandler', 'defineMiddleware', 'definePageAction']);
const AUTH_FUNCTIONS: ReadonlyMap<string, string> = new Map([
  ['getUser', 'user'],
  ['requireAuth', 'user'],
  ['getSession', 'session'],
]);
/** The fields that say who the user is. Others, such as `emailVerified`, can be for everyone. */
const PERSONAL_FIELDS = new Set(['id', 'email', 'name', 'image']);
const ASSIGNMENTS = new Set(['=', '??=', '||=', '&&=']);

function unwrap(node: SyntaxNode | null | undefined): SyntaxNode | undefined {
  let current = node ?? undefined;
  while (current) {
    switch (current.type) {
      case 'AwaitExpression':
        current = current.argument;
        break;
      case 'ChainExpression':
      case 'ParenthesizedExpression':
      case 'TSAsExpression':
      case 'TSNonNullExpression':
      case 'TSSatisfiesExpression':
      case 'TSTypeAssertion':
        current = current.expression;
        break;
      default:
        return current;
    }
  }
  return undefined;
}

function propertyName(computed: boolean, key: SyntaxNode): string | undefined {
  if (key.type === 'Literal') {
    return String(key.value);
  }
  return key.type === 'Identifier' && !computed ? key.name : undefined;
}

/** The fields that lead to `name` in a pattern: `['user', 'id']` for `{ user: { id: name } }`. */
function bindingPath(pattern: SyntaxNode, name: SyntaxNode): Array<string> | undefined {
  switch (pattern.type) {
    case 'Identifier':
      return pattern.start === name.start ? [] : undefined;
    case 'AssignmentPattern':
      return bindingPath(pattern.left, name);
    case 'ObjectPattern':
      for (const property of pattern.properties) {
        const path = property.type === 'Property' ? bindingPath(property.value, name) : undefined;
        if (property.type === 'Property' && path) {
          const key = propertyName(property.computed, property.key);
          return key === undefined ? undefined : [key, ...path];
        }
      }
      return undefined;
    default:
      return undefined;
  }
}

function importedName(variable: Variable | undefined): { from: string; name: string } | undefined {
  const definition = variable?.defs[0];
  if (
    definition?.type !== 'ImportBinding' ||
    definition.parent?.type !== 'ImportDeclaration' ||
    definition.node.type !== 'ImportSpecifier'
  ) {
    return undefined;
  }
  const { imported } = definition.node;
  return {
    from: definition.parent.source.value,
    name: imported.type === 'Identifier' ? imported.name : imported.value,
  };
}

/** What a `const` variable is set to. */
function constantValue(
  variable: Variable | undefined,
): { init: SyntaxNode | null; path: Array<string> } | undefined {
  const definition = variable?.defs[0];
  if (
    definition?.type !== 'Variable' ||
    definition.node.type !== 'VariableDeclarator' ||
    definition.parent?.type !== 'VariableDeclaration' ||
    definition.parent.kind !== 'const'
  ) {
    return undefined;
  }
  const path = bindingPath(definition.node.id, definition.name);
  return path && { init: definition.node.init, path };
}

/** `user` or `session`, if a field of the context's variables holds one of them. */
function signedInField(name: unknown): string | undefined {
  return name === 'user' || name === 'session' ? name : undefined;
}

/** Whether code can use what is in the variable. To compare it doesn't show it to anyone. */
function isUsed({ defs, references }: Variable): boolean {
  return (
    defs[0]?.parent?.parent?.type === 'ExportNamedDeclaration' ||
    references.some((reference) => {
      const { parent } = reference.identifier;
      return (
        reference.isRead() &&
        !(parent?.type === 'BinaryExpression' && /^[!=]==?$/.test(parent.operator))
      );
    })
  );
}

/** Whether `path` leads to the whole user or session, or to a field that says who the user is. */
function isPersonal(path: Array<string>): boolean {
  const [field, ...others] = signedInField(path[0]) ? path.slice(1) : path;
  return field === undefined || (PERSONAL_FIELDS.has(field) && others.length === 0);
}

/**
 * Reports a handler that keeps the signed-in user or session in a module variable, where the next
 * request can read it. Other request data can be meant for everyone, such as a banner that an admin
 * sets, so the rule doesn't follow it.
 */
export const noSharedRequestStateRule: Rule = {
  meta: { type: 'problem' },
  create(context) {
    const { filename, cwd } = context;
    if (
      // Each component has its own variables, also at the top of its script.
      /\.(?:vue|svelte|astro)$/.test(filename) ||
      // A test often keeps what a handler received, to check it.
      TEST_FILE.test(filename) ||
      /(?:^|\/)(?:tests?|__tests__|e2e|testing|fixtures?|__fixtures__|mocks?|__mocks__)\//.test(
        relative(cwd, filename),
      )
    ) {
      return {};
    }
    const variables = new Map<SyntaxNode, Variable | null>();
    const candidates: Array<ESTree.AssignmentExpression | ESTree.CallExpression> = [];
    const variableOf = (node: SyntaxNode | undefined) =>
      node?.type === 'Identifier' ? (variables.get(node) ?? undefined) : undefined;

    /** Follows fields and constants to where a value comes from. */
    function select(value: SyntaxNode | null | undefined): SelectedValue | undefined {
      const seen = new Set<Variable>();
      let node = unwrap(value);
      const path: Array<string> = [];
      while (node) {
        if (node.type === 'MemberExpression') {
          const name = propertyName(node.computed, node.property);
          if (name === undefined) {
            return undefined;
          }
          path.unshift(name);
          node = unwrap(node.object);
          continue;
        }
        const variable = variableOf(node);
        const constant = constantValue(variable);
        if (!variable || !constant || seen.has(variable)) {
          return { node, path };
        }
        seen.add(variable);
        path.unshift(...constant.path);
        node = unwrap(constant.init);
      }
      return undefined;
    }

    /** Whether a variable is the first parameter of a Void handler. */
    function isHandlerContext(variable: Variable | undefined): boolean {
      const definition = variable?.defs[0];
      const handler = definition?.type === 'Parameter' ? definition.node : undefined;
      if (
        (handler?.type !== 'ArrowFunctionExpression' && handler?.type !== 'FunctionExpression') ||
        handler.parent.type !== 'CallExpression' ||
        handler.params[0]?.start !== definition?.name.start
      ) {
        return false;
      }
      let callee = unwrap(handler.parent.callee);
      if (callee?.type === 'CallExpression') {
        callee = unwrap(callee.callee); // defineHandler.withValidator(schemas)(handler)
      }
      if (callee?.type === 'MemberExpression') {
        callee = unwrap(callee.object);
      }
      const factory = importedName(variableOf(callee));
      return (
        (factory?.from === 'void' || factory?.from === 'void/handler') &&
        HANDLER_FACTORIES.has(factory.name)
      );
    }

    /** `user` or `session`, if the value is the signed-in one or says who it is. */
    function signedInValue(value: SyntaxNode | undefined): string | undefined {
      const { node, path } = select(value) ?? { path: [] };
      if (!node) {
        return undefined;
      }
      if (node.type !== 'CallExpression') {
        const [first, ...fields] = path;
        return first === 'var' && isPersonal(fields) && isHandlerContext(variableOf(node))
          ? signedInField(fields[0])
          : undefined;
      }
      if (!isPersonal(path)) {
        return undefined;
      }
      const callee = select(node.callee);
      const variable = variableOf(callee?.node);
      const imported = importedName(variable);
      if (imported) {
        return imported.from === 'void/auth' && callee?.path.length === 0
          ? AUTH_FUNCTIONS.get(imported.name)
          : undefined;
      }
      const key = unwrap(node.arguments[0]);
      return callee?.path.join('.') === 'get' &&
        key?.type === 'Literal' &&
        isHandlerContext(variable)
        ? signedInField(key.value)
        : undefined;
    }

    function moduleVariable(node: SyntaxNode | undefined): ModuleVariable | undefined {
      const variable = variableOf(node);
      const definition = variable?.defs[0];
      if (
        !variable ||
        definition?.type !== 'Variable' ||
        definition.node.type !== 'VariableDeclarator' ||
        !isUsed(variable) ||
        (variable.scope.type !== 'module' && variable.scope.type !== 'global')
      ) {
        return undefined;
      }
      return { name: variable.name, init: unwrap(definition.node.init) };
    }

    /** The module variable that an assignment changes, itself or in a field with a fixed name. */
    function assignedVariable(node: ESTree.AssignmentExpression): ModuleVariable | undefined {
      if (node.left.type === 'Identifier') {
        return moduleVariable(node.left);
      }
      let object: SyntaxNode | undefined = node.left;
      while (object?.type === 'MemberExpression') {
        // `users[user.id] = user` keeps people apart.
        if (propertyName(object.computed, object.property) === undefined) {
          return undefined;
        }
        object = unwrap(object.object);
      }
      const target = moduleVariable(object);
      return target?.init?.type === 'ObjectExpression' ? target : undefined;
    }

    /** The module variable with the `Map` that a call changes, if the key is the same every time. */
    function changedMap(node: ESTree.CallExpression): ModuleVariable | undefined {
      const { callee } = node;
      if (
        callee.type !== 'MemberExpression' ||
        propertyName(callee.computed, callee.property) !== 'set'
      ) {
        return undefined;
      }
      const target = moduleVariable(unwrap(callee.object));
      const key = select(node.arguments[0]);
      return target?.init?.type === 'NewExpression' &&
        target.init.callee.type === 'Identifier' &&
        target.init.callee.name === 'Map' &&
        key?.node.type === 'Literal' &&
        key.path.length === 0
        ? target
        : undefined;
    }

    return {
      AssignmentExpression(node) {
        if (ASSIGNMENTS.has(node.operator)) {
          candidates.push(node);
        }
      },
      CallExpression(node) {
        candidates.push(node);
      },
      'Program:exit'() {
        for (const scope of context.sourceCode.scopeManager.scopes) {
          for (const { identifier, resolved } of scope.references) {
            variables.set(identifier, resolved);
          }
        }
        for (const node of candidates) {
          const isAssignment = node.type === 'AssignmentExpression';
          const target = isAssignment ? assignedVariable(node) : changedMap(node);
          const origin = target && signedInValue(isAssignment ? node.right : node.arguments[1]);
          if (origin) {
            context.report({
              node,
              message: `'${target.name}' is shared by all requests, so the next one can read the signed-in ${origin}. Keep it in requestLocal() from 'void', or in a database if other requests need it.`,
            });
          }
        }
      },
    };
  },
};
