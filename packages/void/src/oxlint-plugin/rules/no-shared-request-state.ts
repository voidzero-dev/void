import type { ESTree, Rule, Variable } from 'vite-plus/lint/plugins';

type SyntaxNode = ESTree.Node;
type ModuleVariable = { name: string; init: SyntaxNode | undefined };
/** The value that an expression selects: the fields of `path` in `node`. */
type SelectedValue = { node: SyntaxNode; path: Array<string>; seen: ReadonlySet<Variable> };

const HANDLER_FACTORIES = new Set(['defineHandler', 'defineMiddleware', 'definePageAction']);
/** The methods of `c.req` that read the request, and what each one returns. */
const REQUEST_READERS: ReadonlyMap<string, string> = new Map([
  ['header', 'a request header'],
  ['json', "the request's JSON body"],
  ['formData', "the request's form data"],
  ['parseBody', "the request's form data"],
  ['text', "the request's body"],
  ['query', "the request's query parameters"],
  ['queries', "the request's query parameters"],
  ['param', "the request's route parameters"],
  ['valid', "the request's validated input"],
]);
const SIGNED_IN = new Set(['user', 'session']);
/** The functions that return request data, after the module that exports them. */
const REQUEST_FUNCTIONS: ReadonlyMap<string, string> = new Map([
  ['void/auth getUser', 'the signed-in user'],
  ['void/auth requireAuth', 'the signed-in user'],
  ['void/auth getSession', 'the signed-in session'],
  ['hono/cookie getCookie', 'a cookie of the request'],
]);
const TEXT_METHODS = new Set(['trim', 'toLowerCase', 'toUpperCase', 'slice']);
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

function propertyKey(property: { computed: boolean; key: SyntaxNode }): string | undefined {
  const { computed, key } = property;
  if (key.type === 'Literal') {
    return String(key.value);
  }
  return key.type === 'Identifier' && !computed ? key.name : undefined;
}

function propertyName({ computed, property }: ESTree.MemberExpression): string | undefined {
  return propertyKey({ computed, key: property });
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
        const key = property.type === 'Property' ? propertyKey(property) : undefined;
        if (path) {
          return key === undefined ? undefined : [key, ...path];
        }
      }
      return undefined;
    default:
      return undefined;
  }
}

/** The value of `name` in an object, if no spread or computed key after it can replace it. */
function objectField(object: ESTree.ObjectExpression, name: string): SyntaxNode | undefined {
  for (const property of [...object.properties].reverse()) {
    const key = property.type === 'Property' ? propertyKey(property) : undefined;
    if (property.type !== 'Property' || key === undefined) {
      return undefined;
    }
    if (key === name) {
      return property.kind === 'init' ? property.value : undefined;
    }
  }
  return undefined;
}

/** `state` in `state.user.name`, if every field has a fixed name. */
function findRoot(node: SyntaxNode): SyntaxNode | undefined {
  let root = unwrap(node);
  while (root?.type === 'MemberExpression') {
    if (propertyName(root) === undefined) {
      return undefined;
    }
    root = unwrap(root.object);
  }
  return root;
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

function isInFunction(node: SyntaxNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === 'ArrowFunctionExpression' || parent.type.startsWith('Function')) {
      return true;
    }
  }
  return false;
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

/** What a field of the handler's context is, if it's certainly data of the request. */
function contextOrigin([first, second, ...rest]: Array<string>): string | undefined {
  if (first === undefined) {
    return "the request's context";
  }
  if (first === 'req') {
    const isRequest = second === undefined || (second === 'raw' && rest.length === 0);
    return isRequest ? 'the request' : undefined;
  }
  return first === 'var' && second !== undefined && SIGNED_IN.has(second)
    ? `the signed-in ${second}`
    : undefined;
}

/** A value a request can leave behind: an object, an array or a Map. */
function isContainer(node: SyntaxNode | undefined, ...constructors: Array<string>): boolean {
  return (
    node?.type === 'NewExpression' &&
    node.callee.type === 'Identifier' &&
    constructors.includes(node.callee.name)
  );
}

/**
 * Reports a request's data that is kept in a module variable, where the next request can read it.
 * It follows a value inside one file, and only when it certainly comes from the request: a missed
 * case is better than a report on a shared cache.
 */
export const noSharedRequestStateRule: Rule = {
  meta: { type: 'problem' },
  create(context) {
    // A test often keeps what a handler received, to check it.
    if (/\.(?:test|spec)\.\w+$/.test(context.filename)) {
      return {};
    }
    const variables = new Map<SyntaxNode, Variable | null>();
    const candidates: Array<ESTree.AssignmentExpression | ESTree.CallExpression> = [];
    const variableOf = (node: SyntaxNode | undefined) =>
      node?.type === 'Identifier' ? (variables.get(node) ?? undefined) : undefined;

    /** Whether a variable is the context or the validated input of a handler. */
    function handlerParameter(variable: Variable | undefined): 'context' | 'input' | undefined {
      const definition = variable?.defs[0];
      const handler = definition?.type === 'Parameter' ? definition.node : undefined;
      if (
        !definition ||
        (handler?.type !== 'ArrowFunctionExpression' && handler?.type !== 'FunctionExpression') ||
        handler.parent.type !== 'CallExpression'
      ) {
        return undefined;
      }
      let callee = unwrap(handler.parent.callee);
      if (callee?.type === 'CallExpression') {
        callee = unwrap(callee.callee); // defineHandler.withValidator(schemas)(handler)
      }
      if (callee?.type === 'MemberExpression') {
        callee = unwrap(callee.object);
      }
      const factory = importedName(variableOf(callee));
      if (
        !factory ||
        (factory.from !== 'void' && factory.from !== 'void/handler') ||
        !HANDLER_FACTORIES.has(factory.name)
      ) {
        return undefined;
      }
      const index = handler.params.findIndex(
        ({ start, end }) => start <= definition.name.start && definition.name.end <= end,
      );
      if (index === 0) {
        return handler.params[0]?.type === 'Identifier' ? 'context' : undefined;
      }
      return index === 1 && factory.name !== 'defineMiddleware' ? 'input' : undefined;
    }

    /** Follows fields, constants and object literals to where a value comes from. */
    function select(
      value: SyntaxNode | null | undefined,
      previous: ReadonlySet<Variable>,
    ): SelectedValue | undefined {
      const seen = new Set(previous);
      let node = unwrap(value);
      const path: Array<string> = [];
      while (node) {
        const [field] = path;
        if (node.type === 'MemberExpression') {
          const name = propertyName(node);
          if (name === undefined) {
            return undefined;
          }
          path.unshift(name);
          node = unwrap(node.object);
        } else if (node.type === 'ObjectExpression' && field !== undefined) {
          path.shift();
          node = unwrap(objectField(node, field));
        } else {
          const variable = variableOf(node);
          const constant = constantValue(variable);
          if (!variable || !constant) {
            return { node, path, seen };
          }
          if (seen.has(variable)) {
            return undefined;
          }
          seen.add(variable);
          path.unshift(...constant.path);
          node = unwrap(constant.init);
        }
      }
      return undefined;
    }

    function firstOrigin(
      nodes: Array<SyntaxNode | null | undefined>,
      seen: ReadonlySet<Variable>,
    ): string | undefined {
      for (const node of nodes) {
        const origin = requestOrigin(node, seen);
        if (origin) {
          return origin;
        }
      }
      return undefined;
    }

    /** What part of the request a value certainly comes from, such as "the signed-in user". */
    function requestOrigin(
      value: SyntaxNode | null | undefined,
      previous: ReadonlySet<Variable> = new Set(),
    ): string | undefined {
      const selected = select(value, previous);
      if (!selected) {
        return undefined;
      }
      const { node, path, seen } = selected;
      if (node.type === 'Identifier') {
        const parameter = handlerParameter(variableOf(node));
        return parameter === 'input'
          ? "the request's validated input"
          : parameter && contextOrigin(path);
      }
      if (node.type === 'CallExpression') {
        return callOrigin(node, seen);
      }
      if (path.length > 0) {
        return undefined;
      }
      switch (node.type) {
        case 'ObjectExpression':
          return firstOrigin(
            node.properties.map((property) =>
              property.type === 'SpreadElement' ? property.argument : property.value,
            ),
            seen,
          );
        case 'ArrayExpression':
          return firstOrigin(
            node.elements.map((element) =>
              element?.type === 'SpreadElement' ? element.argument : element,
            ),
            seen,
          );
        case 'LogicalExpression':
          // `user && settings` is the settings, or nothing.
          return firstOrigin(node.operator === '&&' ? [node.right] : [node.left, node.right], seen);
        case 'ConditionalExpression':
          return firstOrigin([node.consequent, node.alternate], seen);
        case 'TemplateLiteral':
          return firstOrigin(node.expressions, seen);
        default:
          return undefined;
      }
    }

    function callOrigin(
      node: ESTree.CallExpression,
      seen: ReadonlySet<Variable>,
    ): string | undefined {
      const callee = unwrap(node.callee);
      if (callee?.type === 'MemberExpression' && TEXT_METHODS.has(propertyName(callee) ?? '')) {
        return requestOrigin(callee.object, seen);
      }
      const selected = select(callee, seen);
      const variable = variableOf(selected?.node);
      if (!selected || !variable) {
        return undefined;
      }
      const { path } = selected;
      const imported = importedName(variable);
      if (imported) {
        return path.length === 0
          ? REQUEST_FUNCTIONS.get(`${imported.from} ${imported.name}`)
          : undefined;
      }
      if (handlerParameter(variable) !== 'context') {
        return undefined;
      }
      const [first, second = ''] = path;
      if (first === 'get' && path.length === 1) {
        const key = unwrap(node.arguments[0]);
        return key?.type === 'Literal' && SIGNED_IN.has(String(key.value))
          ? `the signed-in ${String(key.value)}`
          : undefined;
      }
      if (path.join('.') === 'req.raw.headers.get') {
        return REQUEST_READERS.get('header');
      }
      return first === 'req' && path.length === 2 ? REQUEST_READERS.get(second) : undefined;
    }

    /** Whether a key is the same in every request. */
    function isFixedKey(argument: SyntaxNode | undefined): boolean {
      const key = unwrap(argument);
      const constant = constantValue(variableOf(key));
      const value = constant?.path.length === 0 ? unwrap(constant.init) : key;
      return value?.type === 'Literal';
    }

    function moduleVariable(node: SyntaxNode | undefined): ModuleVariable | undefined {
      const variable = variableOf(node);
      const definition = variable?.defs[0];
      if (
        !variable ||
        definition?.type !== 'Variable' ||
        definition.node.type !== 'VariableDeclarator' ||
        (variable.scope.type !== 'module' && variable.scope.type !== 'global')
      ) {
        return undefined;
      }
      return { name: variable.name, init: unwrap(definition.node.init) };
    }

    function checkAssignment(node: ESTree.AssignmentExpression): void {
      if (!ASSIGNMENTS.has(node.operator)) {
        return;
      }
      if (node.left.type === 'Identifier') {
        report(node, moduleVariable(node.left), [node.right]);
      } else if (node.left.type === 'MemberExpression') {
        const target = moduleVariable(findRoot(node.left));
        const isObject =
          target?.init?.type === 'ObjectExpression' ||
          target?.init?.type === 'ArrayExpression' ||
          isContainer(target?.init, 'Map', 'Array');
        // `users[user.id] = user` keeps people apart.
        if (isObject) {
          report(node, target, [node.right]);
        }
      }
    }

    function checkCall(node: ESTree.CallExpression): void {
      if (node.callee.type !== 'MemberExpression') {
        return;
      }
      const target = moduleVariable(unwrap(node.callee.object));
      const method = propertyName(node.callee);
      const isArray =
        target?.init?.type === 'ArrayExpression' || isContainer(target?.init, 'Array');
      if (method === 'set' && isContainer(target?.init, 'Map')) {
        // A key from the request keeps people apart, and a fixed one doesn't.
        if (isFixedKey(node.arguments[0])) {
          report(node, target, [node.arguments[1]]);
        }
      } else if ((method === 'push' || method === 'unshift') && isArray) {
        report(node, target, node.arguments);
      }
    }

    function report(
      node: SyntaxNode,
      target: ModuleVariable | undefined,
      values: Array<SyntaxNode | undefined>,
    ): void {
      const origin = target && firstOrigin(values, new Set());
      if (origin) {
        context.report({
          node,
          message: `'${target.name}' is shared by all requests, so the next one can read ${origin}. Keep it in requestLocal() from 'void', or in a database if other requests need it.`,
        });
      }
    }

    return {
      AssignmentExpression(node) {
        candidates.push(node);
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
          if (isInFunction(node)) {
            if (node.type === 'AssignmentExpression') {
              checkAssignment(node);
            } else {
              checkCall(node);
            }
          }
        }
      },
    };
  },
};
