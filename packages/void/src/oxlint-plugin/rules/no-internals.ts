import type { Rule } from 'vite-plus/lint/plugins';
import { visitImports } from './import-source.ts';

const ADAPTER = 'your adapter, such as @void/react';

/** The entries that Void exports for its own packages and generated code, and what apps use instead. */
export const INTERNAL_ENTRIES: ReadonlyMap<string, string | undefined> = new Map([
  ['void/_db', 'void/db'],
  ['void/_db-mysql', 'void/db'],
  ['void/_db-pg', 'void/db'],
  ['void/_email-protocol', 'void/email'],
  ['void/_env', 'void/env'],
  ['void/_pages-render', undefined],
  ['void/_sandbox-container', 'void/sandbox'],
  ['void/edge', undefined],
  ['void/pages-client', ADAPTER],
  ['void/pages-head', undefined],
  ['void/pages-islands-plugin', undefined],
  ['void/pages-prefetch', ADAPTER],
  ['void/pages-protocol', undefined],
  ['void/pages-server', undefined],
  ['void/remote', undefined],
]);

const WARNING = 'is internal to Void, and an upgrade can change it without notice.';

/** Reports imports of Void's internal entries and lookups of its global symbols. */
export const noInternalsRule: Rule = {
  meta: { type: 'problem' },
  create(context) {
    // The files that Void generates use its internals.
    if (/[/\\]\.void[/\\]/.test(context.filename)) {
      return {};
    }
    return {
      ...visitImports(context, (_context, { node, specifier }) => {
        if (INTERNAL_ENTRIES.has(specifier) || specifier.startsWith('void/_')) {
          const instead = INTERNAL_ENTRIES.get(specifier);
          context.report({
            node,
            message: `'${specifier}' ${WARNING}${instead ? ` Import from ${instead} instead.` : ''}`,
          });
        }
      }),
      CallExpression(node) {
        const { callee } = node;
        const [key] = node.arguments;
        if (
          callee.type === 'MemberExpression' &&
          callee.object.type === 'Identifier' &&
          callee.object.name === 'Symbol' &&
          callee.property.type === 'Identifier' &&
          callee.property.name === 'for' &&
          key?.type === 'Literal' &&
          typeof key.value === 'string' &&
          key.value.startsWith('void.')
        ) {
          context.report({ node, message: `Symbol.for('${key.value}') ${WARNING}` });
        }
      },
    };
  },
};
