import { readFileSync } from 'node:fs';
import { parse } from 'jsonc-parser';
import { dirname, join } from 'pathslash';
import type { Context, ESTree, Rule, SourceCode } from 'vite-plus/lint/plugins';
import { addTypeImport, TYPES_SOURCE } from './add-type-import.ts';
import { findAppTypes, findPackageRoot } from './app-files.ts';
import { findDeclaredNames } from './declared-types.ts';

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

/**
 * The first use of each Cloudflare type that the file neither imports nor declares, by name. If the file
 * also uses the name as a value, something else declares it.
 */
function findMissingTypes({ scopeManager }: SourceCode): Map<string, ESTree.Node> {
  const { globalScope } = scopeManager;
  const names = readCloudflareTypeNames();
  const declared = globalScope?.childScopes.find(({ type }) => type === 'module')?.set;
  const missing = new Map<string, ESTree.Node>();
  const references = (globalScope?.through ?? []) as Array<TypeReference>;
  const values = new Set(
    references
      .filter((reference) => !isTypeOnly(reference))
      .map(({ identifier }) => identifier.name),
  );
  for (const { identifier } of references) {
    const { name } = identifier;
    if (
      names.has(name) &&
      !values.has(name) &&
      !declared?.has(name) &&
      !missing.has(name) &&
      !isInModuleDeclaration(identifier)
    ) {
      missing.set(name, identifier);
    }
  }
  return missing;
}

/**
 * Whether the file has its own scope, so that an import doesn't change what is global. An `.mts` file
 * without an import or export can be global too, with `"moduleDetection": "legacy"`.
 */
function isModule(filename: string, { ast }: SourceCode): boolean {
  return (
    filename.endsWith('.astro') ||
    ast.body.some(
      (node) =>
        /^(?:Import|Export|TSExportAssignment)/.test(node.type) ||
        (node.type === 'TSImportEqualsDeclaration' &&
          node.moduleReference.type === 'TSExternalModuleReference'),
    )
  );
}

/**
 * Whether TypeScript can refuse the import: with `"module": "Node16"`, it does in CommonJS. An editor can
 * have saved `package.json` with a syntax error.
 */
function isCommonJs(filename: string, root: string): boolean {
  if (!/\.tsx?$/.test(filename)) {
    return filename.endsWith('.cts');
  }
  const manifest = parse(readFileSync(join(root, 'package.json'), 'utf8')) as
    | { type?: string }
    | undefined;
  return manifest?.type !== 'module';
}

/**
 * Reports a Cloudflare type that is used as if it were global, and adds the import. It says nothing if
 * the type could be another one, because TypeScript reports a missing type itself.
 */
export const importCloudflareTypesRule: Rule = {
  meta: { type: 'problem', fixable: 'code' },
  create(context: Context) {
    return {
      'Program:exit'() {
        const { sourceCode, filename } = context;
        // The script blocks of a component share their names, and oxlint only shows the current one.
        if (/\.(?:vue|svelte)$/.test(filename)) {
          return;
        }
        const missing = findMissingTypes(sourceCode);
        if (missing.size === 0 || CHECK_COMMENT.test(sourceCode.text)) {
          return;
        }
        const root = findPackageRoot(dirname(filename));
        const declared = root === undefined ? undefined : findAppTypes(root);
        if (root === undefined || !declared) {
          return;
        }
        // An editor may not have saved this file.
        const unsaved = findDeclaredNames(sourceCode.text);
        const names = [...missing.keys()]
          .filter((name) => !declared.has(name) && !unsaved.includes(name))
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
          fix: isCommonJs(filename, root) ? undefined : addTypeImport(sourceCode, names),
        });
      },
    };
  },
};
