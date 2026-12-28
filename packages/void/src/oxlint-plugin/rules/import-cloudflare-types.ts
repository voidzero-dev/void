import { readFileSync } from 'node:fs';
import type { Context, ESTree, Rule } from 'vite-plus/lint/plugins';
import { addTypeImport } from './add-type-import.ts';
import { isGlobalInPackage, isHandledByOtherBlock, isModule } from './app-types.ts';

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

let typeNames: CloudflareTypeNames | undefined;

/** The build writes these lists next to the types, so they can't disagree. */
function readCloudflareTypeNames(): CloudflareTypeNames {
  if (!typeNames) {
    const { distinct, ambiguous } = JSON.parse(
      readFileSync(new URL('../cloudflare-type-names.json', import.meta.url), 'utf8'),
    ) as Record<keyof CloudflareTypeNames, Array<string>>;
    typeNames = { distinct: new Set(distinct), ambiguous: new Set(ambiguous) };
  }
  return typeNames;
}

/** Reports a Cloudflare type that is used as if it were global, and imports it. */
export const importCloudflareTypesRule: Rule = {
  meta: { type: 'problem', fixable: 'code', hasSuggestions: true },
  create(context: Context) {
    return {
      'Program:exit'(program: ESTree.Program) {
        const { sourceCode, filename } = context;
        const { globalScope } = sourceCode.scopeManager;
        const { distinct, ambiguous } = readCloudflareTypeNames();
        const declared = globalScope?.childScopes.find(({ type }) => type === 'module')?.set;
        const missing = new Map<string, ESTree.Node>();
        for (const { identifier, isTypeReference } of (globalScope?.through ??
          []) as Array<TypeReference>) {
          const { name } = identifier;
          if (
            isTypeReference &&
            !missing.has(name) &&
            (distinct.has(name) || ambiguous.has(name)) &&
            !declared?.has(name) &&
            !isHandledByOtherBlock(filename, sourceCode.text, name) &&
            !isGlobalInPackage(filename, name)
          ) {
            missing.set(name, identifier);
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
        const fixed = found.filter(({ name }) => distinct.has(name));
        if (fixed[0]) {
          context.report({
            node: fixed[0].node,
            message: `Import ${listNames(fixed)} from '${SOURCE}'.`,
            fix: addTypeImport(
              sourceCode,
              SOURCE,
              fixed.map(({ name }) => name),
            ),
          });
        }
        const suggested = found.filter(({ name }) => ambiguous.has(name));
        if (suggested[0]) {
          const message = `Import ${listNames(suggested)} from '${SOURCE}'`;
          context.report({
            node: suggested[0].node,
            message: `${message}, or from your own code if you mean your app's type.`,
            suggest: [
              {
                desc: `${message}.`,
                fix: addTypeImport(
                  sourceCode,
                  SOURCE,
                  suggested.map(({ name }) => name),
                ),
              },
            ],
          });
        }
      },
    };
  },
};
