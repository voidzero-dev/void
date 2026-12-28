import { globSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'pathslash';
import type { Context, ESTree, Fixer, Rule } from 'vite-plus/lint/plugins';

const SOURCE = 'void/cloudflare';

/** What the scope manager adds to a reference in TypeScript code. */
type TypeReference = { identifier: ESTree.IdentifierReference; isTypeReference?: boolean };

let cloudflareTypes: ReadonlySet<string> | undefined;

/** The build writes this list next to the types, so the two can't disagree. */
function readCloudflareTypeNames(): ReadonlySet<string> {
  cloudflareTypes ??= new Set(
    JSON.parse(
      readFileSync(new URL('../cloudflare-type-names.json', import.meta.url), 'utf8'),
    ) as Array<string>,
  );
  return cloudflareTypes;
}

type AmbientFile = { path: string; source: string; names?: ReadonlySet<string> };
const ambientFiles = new Map<string, Array<AmbientFile>>();

function readAmbientFiles(root: string): Array<AmbientFile> {
  let files = ambientFiles.get(root);
  if (!files) {
    // A pattern skips folders that start with a dot, and Nuxt declares its auto-imports in one.
    files = globSync(['**/*.d.ts', '.*/**/*.d.ts'], {
      cwd: root,
      exclude: (path) => /(?:^|[/\\])(?:node_modules|dist|\.git|\.output|\.wrangler)$/.test(path),
    }).map((path) => ({ path, source: readFileSync(join(root, path), 'utf8') }));
    ambientFiles.set(root, files);
  }
  return files;
}

/** The global names that a declaration file adds: all of a script's, or those in `declare global`. */
function globalNames(file: AmbientFile): ReadonlySet<string> {
  if (file.names) {
    return file.names;
  }
  // Loaded only for a project that declares one of the names itself.
  const { parseSync } = createRequire(import.meta.url)('vite') as typeof import('vite');
  const names = new Set<string>();
  const { body } = parseSync(file.path, file.source).program;
  const isModule = body.some(({ type }) => /^(?:Import|Export)/.test(type));
  const globals = isModule ? [] : [...body];
  for (const statement of body) {
    if (statement.type === 'TSModuleDeclaration' && statement.kind === 'global') {
      globals.push(...(statement.body?.body ?? []));
    }
  }
  for (const declaration of globals) {
    if (declaration.type === 'ExportNamedDeclaration') {
      // Nuxt writes `export type { Name } from` for the types that it imports automatically.
      for (const { exported } of declaration.specifiers) {
        names.add(exported.type === 'Literal' ? exported.value : exported.name);
      }
    } else if ('id' in declaration && declaration.id?.type === 'Identifier') {
      names.add(declaration.id.name);
    }
  }
  file.names = names;
  return names;
}

/** Whether the app declares `name` as a global, for example with `wrangler types`. */
function isAppGlobal(root: string, name: string): boolean {
  return readAmbientFiles(root).some(
    (file) => file.source.includes(name) && globalNames(file).has(name),
  );
}

/** A component's script blocks are linted one at a time, and one can use the names of another. */
function isDeclaredInComponent(filename: string, name: string): boolean {
  if (!/\.(?:vue|svelte|astro)$/.test(filename)) {
    return false;
  }
  const declaration = new RegExp(
    String.raw`\b(?:interface|type|class|enum|import)\s+${name}\b|[{,]\s*(?:type\s+)?(?:\w+\s+as\s+)?${name}\s*[,}]`,
  );
  return declaration.test(readFileSync(filename, 'utf8'));
}

function addImport(program: ESTree.Program, names: Array<string>) {
  return (fixer: Fixer) => {
    const imports = program.body.filter((node) => node.type === 'ImportDeclaration');
    const existing = imports.find(
      (node) =>
        node.source.value === SOURCE &&
        node.specifiers.some((specifier) => specifier.type === 'ImportSpecifier'),
    );
    const last = existing?.specifiers.at(-1);
    if (existing && last) {
      const prefix = existing.importKind === 'type' ? '' : 'type ';
      return fixer.insertTextAfter(last, names.map((name) => `, ${prefix}${name}`).join(''));
    }
    const quote = imports[0]?.source.raw?.startsWith('"') ? '"' : "'";
    const statement = `import type { ${names.join(', ')} } from ${quote}${SOURCE}${quote};`;
    if (imports[0]) {
      return fixer.insertTextBefore(imports[0], `${statement}\n`);
    }
    // 'use client' has to stay the first statement.
    const directive = program.body.filter((node) => 'directive' in node && node.directive).at(-1);
    if (directive) {
      return fixer.insertTextAfter(directive, `\n${statement}`);
    }
    return fixer.insertTextBefore(program.body[0] ?? program, `${statement}\n`);
  };
}

/** Reports a Cloudflare type that is used as if it were global, and imports it. */
export const importCloudflareTypesRule: Rule = {
  meta: { type: 'problem', fixable: 'code' },
  create(context: Context) {
    return {
      'Program:exit'(program: ESTree.Program) {
        const { globalScope } = context.sourceCode.scopeManager;
        const declared = globalScope?.childScopes.find(({ type }) => type === 'module')?.set;
        const missing = new Map<string, ESTree.Node>();
        for (const { identifier, isTypeReference } of (globalScope?.through ??
          []) as Array<TypeReference>) {
          const { name } = identifier;
          if (
            isTypeReference &&
            !missing.has(name) &&
            readCloudflareTypeNames().has(name) &&
            !declared?.has(name) &&
            !isDeclaredInComponent(context.filename, name) &&
            !isAppGlobal(context.cwd, name)
          ) {
            missing.set(name, identifier);
          }
        }
        const names = [...missing.keys()].sort();
        const node = missing.get(names[0] ?? '');
        if (!node) {
          return;
        }
        // An import would turn a script's globals into the types of a module.
        const isScript = !program.body.some(({ type }) => /^(?:Import|Export)/.test(type));
        const isGlobalScript = isScript && /\.d\.[cm]?ts$/.test(context.filename);
        context.report({
          node,
          message: isGlobalScript
            ? `${names.join(', ')}: use import('${SOURCE}').${names[0]} here. An import statement would make this file's own types local to it.`
            : `Import ${names.join(', ')} from '${SOURCE}'.`,
          ...(isGlobalScript ? {} : { fix: addImport(program, names) }),
        });
      },
    };
  },
};
