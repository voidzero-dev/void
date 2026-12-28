import { readFileSync } from 'node:fs';
import type { Context, ESTree, Rule } from 'vite-plus/lint/plugins';
import { addTypeImport } from './add-type-import.ts';
import { findInPackage, isModule, readOtherParts } from './app-types.ts';

const SOURCE = 'void/cloudflare';
/** With one of these, a new import can turn an expected error into an unused comment. */
const CHECK_COMMENT = /@(?:ts|vue)-(?:expect-error|ignore|nocheck|check)/;

/** What the scope manager adds to a reference in TypeScript code. */
type TypeReference = { identifier: ESTree.IdentifierReference; isTypeReference?: boolean };

/**
 * `ambiguous` names are common for an app's own types, such as `Message`. If the app forgot to
 * import its own, importing Cloudflare's would be wrong, so these are only suggested.
 */
type CloudflareTypeNames = Record<'distinct' | 'ambiguous', ReadonlySet<string>>;

type MissingType = { name: string; node: ESTree.Node; isDistinct: boolean };

function listNames(types: Array<MissingType>): string {
  return types.map(({ name }) => name).join(', ');
}

let cachedTypeNames: CloudflareTypeNames | undefined;

/** The build writes these lists next to the types, so they can't disagree. */
function readCloudflareTypeNames(): CloudflareTypeNames {
  if (!cachedTypeNames) {
    const { distinct, ambiguous } = JSON.parse(
      readFileSync(new URL('../cloudflare-type-names.json', import.meta.url), 'utf8'),
    ) as Record<keyof CloudflareTypeNames, Array<string>>;
    cachedTypeNames = { distinct: new Set(distinct), ambiguous: new Set(ambiguous) };
  }
  return cachedTypeNames;
}

/** Whether TypeScript reports no error in the line of `node`. */
function isSuppressed(node: ESTree.Node, lines: Array<string>): boolean {
  for (const line of lines.slice(0, node.loc.start.line - 1).reverse()) {
    if (/@ts-(?:expect-error|ignore)/.test(line)) {
      return true;
    }
    // The comment applies to the next line of code, so other comments can be in between.
    if (!/^\s*(?:\/\/|\/?\*|\{\/\*|$)/.test(line)) {
      return false;
    }
  }
  return false;
}

/** Whether a name can come from another file, with a declaration of the same module or namespace. */
function isInNamespace(node: ESTree.Node): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === 'TSModuleDeclaration' && parent.kind !== 'global') {
      return true;
    }
  }
  return false;
}

/**
 * Reports a Cloudflare type that is used as if it were global. It adds the import where that can't
 * break the file, and suggests it anywhere else.
 */
export const importCloudflareTypesRule: Rule = {
  meta: { type: 'problem', fixable: 'code', hasSuggestions: true },
  create(context: Context) {
    return {
      'Program:exit'() {
        const { sourceCode, filename } = context;
        const { globalScope } = sourceCode.scopeManager;
        const typeNames = readCloudflareTypeNames();
        const declared = globalScope?.childScopes.find(({ type }) => type === 'module')?.set;
        const used = new Map<string, ESTree.Node>();
        for (const { identifier, isTypeReference } of (globalScope?.through ??
          []) as Array<TypeReference>) {
          const { name } = identifier;
          if (
            isTypeReference &&
            !used.has(name) &&
            (typeNames.distinct.has(name) || typeNames.ambiguous.has(name)) &&
            !declared?.has(name) &&
            !isInNamespace(identifier) &&
            !isSuppressed(identifier, sourceCode.lines)
          ) {
            used.set(name, identifier);
          }
        }
        if (used.size === 0 || /@ts-nocheck/.test(sourceCode.text)) {
          return;
        }
        const own = findInPackage(filename, [...used.keys()]);
        if (!own) {
          return;
        }
        const other = readOtherParts(filename, sourceCode.text);
        const found: Array<MissingType> = [];
        for (const [name, node] of used) {
          // Another part of the component can import or declare the type for this one.
          if (other && new RegExp(String.raw`\b${name}\b`).test(other.text)) {
            continue;
          }
          if (own.get(name) !== 'global') {
            found.push({
              name,
              node,
              isDistinct: typeNames.distinct.has(name) && !own.has(name),
            });
          }
        }
        found.sort((a, b) => a.name.localeCompare(b.name, 'en'));
        const [first, ...others] = found;
        if (!first) {
          return;
        }
        if (!isModule(filename, sourceCode.text)) {
          const also = others.length > 0 ? `, and the same for ${listNames(others)}` : '';
          context.report({
            node: first.node,
            message: `Write import('${SOURCE}').${first.name}${also}. An import statement would make this file's own types local.`,
          });
          return;
        }
        const canFix =
          !other?.hasScript &&
          // A CommonJS file can need an attribute to import a type from a module.
          !filename.endsWith('.cts') &&
          !CHECK_COMMENT.test(sourceCode.text + (other?.text ?? ''));
        for (const isDistinct of [true, false]) {
          const types = found.filter((type) => type.isDistinct === isDistinct);
          if (!types[0]) {
            continue;
          }
          const message = `Import ${listNames(types)} from '${SOURCE}'`;
          const { fix, certain } = addTypeImport(
            sourceCode,
            SOURCE,
            types.map(({ name }) => name),
          );
          context.report({
            node: types[0].node,
            message: isDistinct
              ? `${message}.`
              : `${message}, or from your own code if you mean your app's type.`,
            ...(isDistinct && certain && canFix
              ? { fix }
              : { suggest: [{ desc: `${message}.`, fix }] }),
          });
        }
      },
    };
  },
};
