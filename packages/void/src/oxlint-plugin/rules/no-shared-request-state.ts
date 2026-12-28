import type { ESTree, Rule, Variable } from 'vite-plus/lint/plugins';

type SyntaxNode = ESTree.Node;
type ModuleVariable = { name: string; init: SyntaxNode | undefined };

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

function propertyName(node: ESTree.MemberExpression): string | undefined {
  if (!node.computed) {
    return node.property.type === 'Identifier' ? node.property.name : undefined;
  }
  return node.property.type === 'Literal' ? String(node.property.value) : undefined;
}

/** `c.req.header('x')` as its root `c` and the steps `req`, `header` and the call. */
function readChain(node: SyntaxNode | undefined) {
  const steps: Array<string | ESTree.CallExpression | undefined> = [];
  let root = unwrap(node);
  while (root?.type === 'MemberExpression' || root?.type === 'CallExpression') {
    if (root.type === 'MemberExpression') {
      steps.unshift(propertyName(root));
      root = unwrap(root.object);
    } else {
      steps.unshift(root);
      root = unwrap(root.callee);
    }
  }
  return { root, steps };
}

const isCall = (step: string | ESTree.CallExpression | undefined) => typeof step === 'object';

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
      seen: ReadonlySet<Variable> = new Set(),
    ): string | undefined {
      const node = unwrap(value);
      switch (node?.type) {
        case 'Identifier': {
          const variable = variableOf(node);
          if (!variable || seen.has(variable)) {
            return undefined;
          }
          const parameter = handlerParameter(variable);
          if (parameter) {
            return parameter === 'context'
              ? "the request's context"
              : "the request's validated input";
          }
          const definition = variable.defs[0];
          return definition?.type === 'Variable' &&
            definition.node.type === 'VariableDeclarator' &&
            definition.parent?.type === 'VariableDeclaration' &&
            definition.parent.kind === 'const'
            ? requestOrigin(definition.node.init, new Set([...seen, variable]))
            : undefined;
        }
        case 'CallExpression':
          if (
            node.callee.type === 'MemberExpression' &&
            TEXT_METHODS.has(propertyName(node.callee) ?? '')
          ) {
            return requestOrigin(node.callee.object, seen);
          }
          return chainOrigin(node, seen);
        case 'MemberExpression':
          return chainOrigin(node, seen);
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
          return firstOrigin([node.left, node.right], seen);
        case 'ConditionalExpression':
          return firstOrigin([node.consequent, node.alternate], seen);
        case 'TemplateLiteral':
          return firstOrigin(node.expressions, seen);
        default:
          return undefined;
      }
    }

    function chainOrigin(node: SyntaxNode, seen: ReadonlySet<Variable>): string | undefined {
      const { root, steps } = readChain(node);
      const variable = variableOf(root);
      if (!variable) {
        return undefined;
      }
      const calls = steps.filter(isCall).length;
      const [first, second] = steps;
      const imported = importedName(variable);
      if (imported?.from === 'void/auth' && isCall(first) && calls === 1) {
        return imported.name === 'getUser'
          ? 'the signed-in user'
          : imported.name === 'getSession'
            ? 'the signed-in session'
            : undefined;
      }
      if (imported?.from === 'hono/cookie' && imported.name === 'getCookie' && calls === 1) {
        return 'a cookie of the request';
      }
      if (handlerParameter(variable) !== 'context') {
        // A field of the request's data. A call on it can return anything.
        return calls === 0 ? requestOrigin(root, seen) : undefined;
      }
      if (first === 'req') {
        if (steps.length === 1 || (second === 'raw' && steps.length === 2)) {
          return 'the request';
        }
        return typeof second === 'string' && calls === 1 ? REQUEST_READERS.get(second) : undefined;
      }
      if (first === 'var' && typeof second === 'string') {
        return SIGNED_IN.has(second) && calls === 0 ? `the signed-in ${second}` : undefined;
      }
      if (first === 'get' && typeof second === 'object') {
        const [key] = second.arguments;
        return key?.type === 'Literal' && SIGNED_IN.has(String(key.value)) && calls === 1
          ? `the signed-in ${String(key.value)}`
          : undefined;
      }
      return undefined;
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
        const { root, steps } = readChain(node.left);
        const target = moduleVariable(root);
        const isObject =
          target?.init?.type === 'ObjectExpression' ||
          target?.init?.type === 'ArrayExpression' ||
          isContainer(target?.init, 'Map', 'Array');
        // `users[user.id] = user` keeps people apart.
        if (isObject && steps.every((step) => typeof step === 'string')) {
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
        if (node.arguments[0]?.type === 'Literal') {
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
