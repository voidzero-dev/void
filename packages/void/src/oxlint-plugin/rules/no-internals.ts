import { readFileSync } from 'node:fs';
import type { ESTree, Rule } from 'vite-plus/lint/plugins';
import { staticLiteral } from '../../shared/static-exports.ts';

type ImportNode =
  | ESTree.ImportDeclaration
  | ESTree.ExportNamedDeclaration
  | ESTree.ExportAllDeclaration
  | ESTree.ImportExpression
  | ESTree.TSImportType;

const INTERNAL_ENTRY = /^\.\/_/;
let publicEntries: ReadonlyMap<string, string> | undefined;

/**
 * The public entry for each internal one that is the same file, so that it exports every name. Most
 * internal entries have none, and an app that needs one of their names can't do anything about it.
 */
function readPublicEntries(): ReadonlyMap<string, string> {
  if (!publicEntries) {
    const { exports } = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { exports: Record<string, unknown> };
    const entries = Object.entries(exports).map(([entry, files]) => ({
      entry,
      files: JSON.stringify(files),
    }));
    publicEntries = new Map(
      entries.flatMap(({ entry, files }) => {
        const same = entries.find(
          (other) => !INTERNAL_ENTRY.test(other.entry) && other.files === files,
        );
        return INTERNAL_ENTRY.test(entry) && same
          ? [[entry.replace('.', 'void'), same.entry.replace('.', 'void')]]
          : [];
      }),
    );
  }
  return publicEntries;
}

/** Reports imports of Void's internal entries that a public one can replace. */
export const noInternalsRule: Rule = {
  meta: { type: 'problem' },
  create(context) {
    // The files that Void generates use its internals.
    if (/[/\\]\.void[/\\]/.test(context.filename)) {
      return {};
    }
    const visit = ({ source }: ImportNode) => {
      const specifier = String(staticLiteral(source ?? undefined));
      const instead = specifier.startsWith('void/_')
        ? readPublicEntries().get(specifier)
        : undefined;
      if (source && instead !== undefined) {
        context.report({
          node: source,
          message: `'${specifier}' is internal to Void, and an upgrade can change it without notice. Import from '${instead}' instead.`,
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
