import { dirname, relative } from 'pathslash';
import type { ESTree, Reference, Rule, Scope } from 'vite-plus/lint/plugins';
import { isTransparentExpression, unwrapStaticExpression } from '../../shared/static-exports.ts';
import { findPackageRoot } from './app-files.ts';
import { isTypeOnly } from './type-reference.ts';

/** A name such as `test-utils`, `vitest` or `createTestApp`. Tests often keep what a handler received. */
const TEST_NAME =
  /(?:(?<![A-Za-z])(?:(?:vi)?test|spec|mock|fixture|e2e|stories)|Test|Spec|Mock|Fixture)(?:s|ing)?(?![a-z])/;
const AUTH_FUNCTIONS: ReadonlyMap<string, string> = new Map([
  ['getUser', 'user'],
  ['requireAuth', 'user'],
  ['getSession', 'session'],
]);
/** The fields that say who the user is. Others, such as `emailVerified`, can be for everyone. */
const PERSONAL_FIELDS = new Set(['user', 'session', 'id', 'email', 'name', 'image']);

/** The call that returns `value`, or the object that `value` is a personal field of. */
function findCall(expression: ESTree.Expression): ESTree.CallExpression | undefined {
  const value = unwrapStaticExpression(expression);
  switch (value?.type) {
    case 'CallExpression':
      return value;
    case 'AwaitExpression':
      return findCall(value.argument);
    case 'ChainExpression':
      return findCall(value.expression);
    case 'LogicalExpression':
      return value.operator === '&&' ? undefined : findCall(value.left);
    case 'MemberExpression':
      return !value.computed && PERSONAL_FIELDS.has(value.property.name)
        ? findCall(value.object)
        : undefined;
    default:
      return undefined;
  }
}

/** `user` or `session`, if `assignment` stores what a function of `void/auth` returns. */
function signedInValue(assignment: ESTree.Node | null, module: Scope): string | undefined {
  if (
    assignment?.type !== 'AssignmentExpression' ||
    !/^(?:\?\?|\|\||&&)?=$/.test(assignment.operator)
  ) {
    return undefined;
  }
  const callee = findCall(assignment.right)?.callee;
  const member = callee?.type === 'MemberExpression' && !callee.computed ? callee : undefined;
  const imported = member?.object ?? callee;
  const definition = module.variables.find(({ references }) =>
    references.some(({ identifier }) => identifier === imported),
  )?.defs[0];
  if (
    definition?.parent?.type !== 'ImportDeclaration' ||
    definition.parent.source.value !== 'void/auth'
  ) {
    return undefined;
  }
  const { node } = definition;
  if (member) {
    return node.type === 'ImportNamespaceSpecifier'
      ? AUTH_FUNCTIONS.get(member.property.name)
      : undefined;
  }
  return node.type === 'ImportSpecifier' && node.imported.type === 'Identifier'
    ? AUTH_FUNCTIONS.get(node.imported.name)
    : undefined;
}

/** Whether code uses the value. To compare it, or only set it, doesn't show it to anyone. */
function isUse(reference: Reference): boolean {
  const { identifier } = reference;
  let parent: ESTree.Node | null = identifier.parent;
  while (
    parent &&
    (/^(?:Member|Chain)Expression$/.test(parent.type) || isTransparentExpression(parent))
  ) {
    ({ parent } = parent);
  }
  return (
    reference.isRead() &&
    !isTypeOnly(reference) &&
    !(parent?.type === 'BinaryExpression' && /^[!=]==?$/.test(parent.operator)) &&
    !(
      parent?.type === 'AssignmentExpression' &&
      parent.left === identifier &&
      parent.parent.type === 'ExpressionStatement'
    )
  );
}

/** Where the code starts and ends that runs only after `pause`. Nothing if a branch can skip it. */
function findCodeAfter(pause: ESTree.AwaitExpression): [start: number, end: number] | undefined {
  let node: ESTree.Node = pause;
  while (!/(?:Statement|Declaration)$/.test(node.type)) {
    const { parent }: { parent: ESTree.Node | null } = node;
    if (
      !parent ||
      parent.type === 'ArrowFunctionExpression' ||
      (parent.type === 'LogicalExpression' && parent.right === node) ||
      (parent.type === 'ConditionalExpression' && parent.test !== node)
    ) {
      return undefined;
    }
    node = parent;
  }
  return node.parent?.type === 'BlockStatement'
    ? [pause.range[1], node.parent.range[1]]
    : undefined;
}

/** Whether an assignment such as `user ??= getUser()` keeps what's already in the variable. */
function keepsOther({ identifier: { parent } }: Reference): boolean {
  return parent?.type === 'AssignmentExpression' && /^(?:\?\?|\|\|)=$/.test(parent.operator);
}

/**
 * Reports a module variable that a function sets to the signed-in user or session, if the function
 * can also read what another request left in it. Without an `await` between setting and reading it,
 * no other request can run.
 */
export const noSharedRequestStateRule: Rule = {
  meta: { type: 'problem' },
  create(context) {
    const { filename, cwd, sourceCode } = context;
    const root = findPackageRoot(dirname(filename)) ?? cwd;
    // A component usually has its own variables, also at the top of its script.
    if (/\.(?:vue|svelte|astro)$/.test(filename) || TEST_NAME.test(relative(root, filename))) {
      return {};
    }
    const codeAfterPauses: Array<[start: number, end: number]> = [];
    return {
      AwaitExpression(node) {
        const range = findCodeAfter(node);
        if (range) {
          codeAfterPauses.push(range);
        }
      },
      'Program:exit'() {
        const module = sourceCode.scopeManager.scopes.find(({ type }) => type === 'module');
        if (!module) {
          return;
        }
        for (const variable of module.variables) {
          const writes = variable.references.filter((write) => write.isWrite() && !write.init);
          const origins = writes.map(({ identifier }) => signedInValue(identifier.parent, module));
          // Code that also sets another value can clear the variable before the next request.
          if (!variable.references.some(isUse) || !origins.every(Boolean)) {
            continue;
          }
          for (const [index, { identifier, from }] of writes.entries()) {
            const { type, block } = from.variableScope;
            const inFunction = (other: Reference) =>
              other.from.variableScope === from.variableScope;
            const sets = writes.filter(inFunction).map((write) => write.identifier.parent.range);
            const reads = variable.references
              .filter((read) => inFunction(read) && (isUse(read) || keepsOther(read)))
              .map((read) => read.identifier.range[0]);
            // Another request can set the variable before the function starts and at each `await`.
            const canReadOther = [block.range, ...codeAfterPauses].some(([start, end]) =>
              reads.some(
                (at) =>
                  at > start &&
                  at < end &&
                  !sets.some(([setAt, setEnd]) => setEnd >= start && setAt < at),
              ),
            );
            // Code outside a function runs once, not for each request.
            if (type !== 'function' || !canReadOther) {
              continue;
            }
            context.report({
              node: identifier.parent,
              message: `'${variable.name}' is shared by all requests, so one request can read the signed-in ${origins[index]} of another. Keep it in requestLocal() from 'void', or in a database if other requests need it.`,
            });
          }
        }
      },
    };
  },
};
