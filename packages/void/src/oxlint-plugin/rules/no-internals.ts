import type { ESTree, Rule } from 'vite-plus/lint/plugins';
import { staticLiteral } from '../../shared/static-exports.ts';

type ImportNode =
  | ESTree.ImportDeclaration
  | ESTree.ExportNamedDeclaration
  | ESTree.ExportAllDeclaration
  | ESTree.ImportExpression
  | ESTree.TSImportType;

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

/** Reports imports of Void's internal entries. */
export const noInternalsRule: Rule = {
  meta: { type: 'problem' },
  create(context) {
    // The files that Void generates use its internals.
    if (/[/\\]\.void[/\\]/.test(context.filename)) {
      return {};
    }
    const visit = ({ source }: ImportNode) => {
      const specifier = String(staticLiteral(source ?? undefined));
      if (source && (INTERNAL_ENTRIES.has(specifier) || specifier.startsWith('void/_'))) {
        const instead = INTERNAL_ENTRIES.get(specifier);
        context.report({
          node: source,
          message: `'${specifier}' is internal to Void, and an upgrade can change it without notice.${instead ? ` Import from ${instead} instead.` : ''}`,
        });
      }
    };
    return {
      ImportDeclaration: visit,
      ExportNamedDeclaration: visit,
      ExportAllDeclaration: visit,
      ImportExpression: visit,
      TSImportType: visit,
    };
  },
};
