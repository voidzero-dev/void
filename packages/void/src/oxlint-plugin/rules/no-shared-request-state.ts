import { relative } from 'pathslash';
import type { ESTree, Rule, Scope, Variable } from 'vite-plus/lint/plugins';
import { TEST_FILE } from './test-file.ts';
import { isTypeOnly } from './type-reference.ts';

const AUTH_FUNCTIONS: ReadonlyMap<string, string> = new Map([
  ['getUser', 'user'],
  ['requireAuth', 'user'],
  ['getSession', 'session'],
]);
/** The fields that say who the user is. Others, such as `emailVerified`, can be for everyone. */
const PERSONAL_FIELDS = new Set(['user', 'session', 'id', 'email', 'name', 'image']);

/** The call that returns `value`, or the object that `value` is a personal field of. */
function findCall(value: ESTree.Expression): ESTree.CallExpression | undefined {
  switch (value.type) {
    case 'CallExpression':
      return value;
    case 'AwaitExpression':
      return findCall(value.argument);
    case 'ChainExpression':
    case 'TSAsExpression':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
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

/** Whether code can use what is in the variable. To compare it doesn't show it to anyone. */
function isUsed({ defs, references }: Variable): boolean {
  return (
    defs[0]?.parent?.parent?.type === 'ExportNamedDeclaration' ||
    references.some((reference) => {
      let { parent } = reference.identifier;
      while (parent?.type === 'MemberExpression' || parent?.type === 'ChainExpression') {
        ({ parent } = parent);
      }
      return (
        reference.isRead() &&
        !isTypeOnly(reference) &&
        !(parent?.type === 'BinaryExpression' && /^[!=]==?$/.test(parent.operator))
      );
    })
  );
}

/**
 * Reports a module variable that is set to the signed-in user or session, where the next request can
 * read it. The rule doesn't follow values, so that it only reports what is certainly wrong.
 */
export const noSharedRequestStateRule: Rule = {
  meta: { type: 'problem' },
  create(context) {
    const { filename, cwd, sourceCode } = context;
    if (
      // A component usually has its own variables, also at the top of its script.
      /\.(?:vue|svelte|astro)$/.test(filename) ||
      // A test often keeps what a handler received, to check it.
      TEST_FILE.test(filename) ||
      /(?:^|\/)(?:tests?|__tests__|e2e|testing|fixtures?|__fixtures__|mocks?|__mocks__)\//.test(
        relative(cwd, filename),
      )
    ) {
      return {};
    }
    return {
      'Program:exit'() {
        const module = sourceCode.scopeManager.scopes.find(({ type }) => type === 'module');
        if (!module) {
          return;
        }
        for (const variable of module.variables) {
          const writes = variable.references.filter((write) => write.isWrite() && !write.init);
          const origins = writes.map(({ identifier }) => signedInValue(identifier.parent, module));
          // Code that also sets another value can clear the variable before the next request.
          if (!isUsed(variable) || !origins.every(Boolean)) {
            continue;
          }
          for (const [index, { identifier }] of writes.entries()) {
            context.report({
              node: identifier.parent,
              message: `'${variable.name}' is shared by all requests, so the next one can read the signed-in ${origins[index]}. Keep it in requestLocal() from 'void', or in a database if other requests need it.`,
            });
          }
        }
      },
    };
  },
};
