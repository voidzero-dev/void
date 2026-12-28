import { readFileSync } from 'node:fs';
import { dirname, join } from 'pathslash';
import type { Context, ESTree, Rule, SourceCode } from 'vite-plus/lint/plugins';
import { addTypeImport } from './add-type-import.ts';
import { findDeclaredTypes, findPackageRoot, readOtherParts } from './app-files.ts';

const SOURCE = 'void/cloudflare';
/** With one of these, TypeScript may not report the missing type, or expect the error. */
const CHECK_COMMENT = /@(?:ts|vue)-(?:expect-error|ignore|nocheck)/;

/** What the scope manager adds to a reference in TypeScript code. */
type TypeReference = { identifier: ESTree.IdentifierReference; isTypeReference?: boolean };

let cloudflareTypeNames: ReadonlySet<string> | undefined;

/** The build writes this list next to the types, so they can't disagree. */
function readCloudflareTypeNames(): ReadonlySet<string> {
  cloudflareTypeNames ??= new Set(
    JSON.parse(
      readFileSync(new URL('../cloudflare-type-names.json', import.meta.url), 'utf8'),
    ) as Array<string>,
  );
  return cloudflareTypeNames;
}

/** The first use of each Cloudflare type that the file neither imports nor declares, by name. */
function findMissingTypes({ scopeManager }: SourceCode): Map<string, ESTree.Node> {
  const { globalScope } = scopeManager;
  const names = readCloudflareTypeNames();
  const declared = globalScope?.childScopes.find(({ type }) => type === 'module')?.set;
  const missing = new Map<string, ESTree.Node>();
  for (const { identifier, isTypeReference } of (globalScope?.through ??
    []) as Array<TypeReference>) {
    const { name } = identifier;
    if (isTypeReference && names.has(name) && !declared?.has(name) && !missing.has(name)) {
      missing.set(name, identifier);
    }
  }
  return missing;
}

/** Whether the file has its own scope, so that an import doesn't change what is global. */
function isModule(filename: string, { ast }: SourceCode): boolean {
  return (
    /\.(?:vue|svelte|astro|mts|cts)$/.test(filename.replace(/\.d\.[mc]ts$/, '')) ||
    ast.body.some(
      (node) =>
        /^(?:Import|Export|TSExportAssignment)/.test(node.type) ||
        (node.type === 'TSImportEqualsDeclaration' &&
          node.moduleReference.type === 'TSExternalModuleReference'),
    )
  );
}

/** Whether TypeScript can refuse the import: with `"module": "Node16"`, it does in CommonJS. */
function isCommonJs(filename: string, root: string): boolean {
  return (
    filename.endsWith('.cts') ||
    (/\.tsx?$/.test(filename) &&
      !/"type"\s*:\s*"module"/.test(readFileSync(join(root, 'package.json'), 'utf8')))
  );
}

/** Reports a Cloudflare type that is used as if it were global, and adds the import. */
export const importCloudflareTypesRule: Rule = {
  meta: { type: 'problem', fixable: 'code' },
  create(context: Context) {
    return {
      'Program:exit'() {
        const { sourceCode, filename } = context;
        const missing = findMissingTypes(sourceCode);
        if (missing.size === 0 || CHECK_COMMENT.test(sourceCode.text)) {
          return;
        }
        const root = findPackageRoot(dirname(filename));
        const declared = root === undefined ? undefined : findDeclaredTypes(root);
        if (root === undefined || !declared) {
          return;
        }
        // Another part of the component can import or declare the type for this one.
        const otherParts = readOtherParts(filename, sourceCode.text);
        const names = [...missing.keys()]
          .filter(
            (name) => !declared.has(name) && !new RegExp(String.raw`\b${name}\b`).test(otherParts),
          )
          .sort();
        const node = missing.get(names[0] ?? '');
        if (!node) {
          return;
        }
        if (!isModule(filename, sourceCode)) {
          const [first, ...others] = names;
          const also = others.length > 0 ? `, and the same for ${others.join(', ')}` : '';
          context.report({
            node,
            message: `Write import('${SOURCE}').${first}${also}. An import statement would make this file's own types local.`,
          });
          return;
        }
        context.report({
          node,
          message: `Import ${names.join(', ')} from '${SOURCE}'.`,
          fix: isCommonJs(filename, root) ? undefined : addTypeImport(sourceCode, SOURCE, names),
        });
      },
    };
  },
};
