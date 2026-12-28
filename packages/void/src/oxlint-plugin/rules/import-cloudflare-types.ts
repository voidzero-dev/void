import { readFileSync } from 'node:fs';
import type { Context, ESTree, Rule } from 'vite-plus/lint/plugins';
import { addTypeImport } from './add-type-import.ts';
import { isGlobalInPackage, isModule, readOtherBlocks } from './app-types.ts';

const SOURCE = 'void/cloudflare';

/** What the scope manager adds to a reference in TypeScript code. */
type TypeReference = { identifier: ESTree.IdentifierReference; isTypeReference?: boolean };

/**
 * `ambiguous` names are common for an app's own types, such as `Message`. If the app forgot to
 * import its own, importing Cloudflare's would be wrong, so these are only suggested.
 */
type CloudflareTypeNames = Record<'distinct' | 'ambiguous', ReadonlySet<string>>;

type MissingType = { name: string; node: ESTree.Node };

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

/**
 * Reports a Cloudflare type that is used as if it were global. It adds the import where that can't
 * break the file, and suggests it anywhere else.
 */
export const importCloudflareTypesRule: Rule = {
  meta: { type: 'problem', fixable: 'code', hasSuggestions: true },
  create(context: Context) {
    return {
      'Program:exit'(program: ESTree.Program) {
        const { sourceCode, filename } = context;
        const { globalScope } = sourceCode.scopeManager;
        const typeNames = readCloudflareTypeNames();
        const declared = globalScope?.childScopes.find(({ type }) => type === 'module')?.set;
        const missing = new Map<string, ESTree.Node>();
        for (const { identifier, isTypeReference } of (globalScope?.through ??
          []) as Array<TypeReference>) {
          const { name } = identifier;
          if (
            isTypeReference &&
            !missing.has(name) &&
            (typeNames.distinct.has(name) || typeNames.ambiguous.has(name)) &&
            !declared?.has(name) &&
            !isGlobalInPackage(filename, name)
          ) {
            missing.set(name, identifier);
          }
        }
        if (missing.size === 0) {
          return;
        }
        const otherBlocks = readOtherBlocks(filename, sourceCode.text);
        for (const name of missing.keys()) {
          // The other block can import the type for this one too.
          if (otherBlocks && new RegExp(String.raw`\b${name}\b`).test(otherBlocks)) {
            missing.delete(name);
          }
        }
        const found = [...missing]
          .map(([name, node]) => ({ name, node }))
          .sort((a, b) => a.name.localeCompare(b.name, 'en'));
        const [first, ...others] = found;
        if (!first) {
          return;
        }
        if (!/\.(?:vue|svelte|astro)$/.test(filename) && !isModule(program)) {
          const also = others.length > 0 ? `, and the same for ${listNames(others)}` : '';
          context.report({
            node: first.node,
            message: `Write import('${SOURCE}').${first.name}${also}. An import statement would make this file's own types local.`,
          });
          return;
        }
        for (const kind of ['distinct', 'ambiguous'] as const) {
          const types = found.filter(({ name }) => typeNames[kind].has(name));
          if (!types[0]) {
            continue;
          }
          const message = `Import ${listNames(types)} from '${SOURCE}'`;
          const { fix, certain } = addTypeImport(
            sourceCode,
            SOURCE,
            types.map(({ name }) => name),
          );
          const isAutomatic = kind === 'distinct' && certain && otherBlocks === undefined;
          context.report({
            node: types[0].node,
            message:
              kind === 'distinct'
                ? `${message}.`
                : `${message}, or from your own code if you mean your app's type.`,
            ...(isAutomatic ? { fix } : { suggest: [{ desc: `${message}.`, fix }] }),
          });
        }
      },
    };
  },
};
