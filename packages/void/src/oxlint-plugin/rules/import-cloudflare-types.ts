import { readFileSync } from 'node:fs';
import { dirname } from 'pathslash';
import type { Context, ESTree, Rule, SourceCode } from 'vite-plus/lint/plugins';
import { addTypeImport, TYPES_SOURCE } from './add-type-import.ts';
import { findDeclaredTypes, findPackageRoot, readManifest, readOtherParts } from './app-files.ts';

/** With one of these, TypeScript may not report the missing type, or expect the error. */
const CHECK_COMMENT = /@(?:ts|vue)-(?:expect-error|ignore|nocheck)/;

/**
 * What the scope manager adds to a reference in TypeScript code. Both are true for a name that can be
 * either, as in `export default R2Bucket`.
 */
type TypeReference = {
  identifier: ESTree.IdentifierReference;
  isTypeReference?: boolean;
  isValueReference?: boolean;
};

function isTypeOnly({ isTypeReference, isValueReference }: TypeReference): boolean {
  return isTypeReference === true && isValueReference !== true;
}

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

/** Whether `node` is in `declare module 'package'`, where a name can be a type of that package. */
function isInModuleDeclaration(node: ESTree.Node): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === 'TSModuleDeclaration' && parent.id.type === 'Literal') {
      return true;
    }
  }
  return false;
}

/** The first use of each Cloudflare type that the file neither imports nor declares, by name. */
function findMissingTypes({ scopeManager }: SourceCode): Map<string, ESTree.Node> {
  const { globalScope } = scopeManager;
  const names = readCloudflareTypeNames();
  const declared = globalScope?.childScopes.find(({ type }) => type === 'module')?.set;
  const missing = new Map<string, ESTree.Node>();
  for (const reference of (globalScope?.through ?? []) as Array<TypeReference>) {
    const { identifier } = reference;
    const { name } = identifier;
    if (
      isTypeOnly(reference) &&
      names.has(name) &&
      !declared?.has(name) &&
      !missing.has(name) &&
      !isInModuleDeclaration(identifier)
    ) {
      missing.set(name, identifier);
    }
  }
  return missing;
}

/** Whether the file also uses one of `names` as a value. A type import would hide that value. */
function usesAsValue({ scopeManager }: SourceCode, names: Array<string>): boolean {
  return ((scopeManager.globalScope?.through ?? []) as Array<TypeReference>).some(
    (reference) => !isTypeOnly(reference) && names.includes(reference.identifier.name),
  );
}

/**
 * Whether the file has its own scope, so that an import doesn't change what is global. An `.mts` file
 * without an import or export can be global too, with `"moduleDetection": "legacy"`.
 */
function isModule(filename: string, { ast }: SourceCode): boolean {
  return (
    /\.(?:vue|svelte|astro)$/.test(filename) ||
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
    filename.endsWith('.cts') || (/\.tsx?$/.test(filename) && readManifest(root).type !== 'module')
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
        const declared =
          root === undefined ? undefined : findDeclaredTypes(root, readCloudflareTypeNames());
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
            message: `Write import('${TYPES_SOURCE}').${first}${also}. An import statement can make this file's own types local.`,
          });
          return;
        }
        context.report({
          node,
          message: `Import ${names.join(', ')} from '${TYPES_SOURCE}'.`,
          fix:
            isCommonJs(filename, root) || usesAsValue(sourceCode, names)
              ? undefined
              : addTypeImport(sourceCode, names),
        });
      },
    };
  },
};
