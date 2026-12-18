import { parseSync } from 'vite';
import { bindingNames } from './ast-bindings.ts';
import { asAstProgram, isIdentifier, isLiteral, moduleExportName } from './ast.ts';
import type {
  AstExportAllDeclaration,
  AstExportDefaultDeclaration,
  AstExportNamedDeclaration,
  AstNode,
  AstProgram,
  AstVariableDeclaration,
} from './ast.ts';
import { deriveFromSource } from './source-analysis-cache.ts';

type ModuleParse = ReturnType<typeof parseSync>;

/** How a top-level export statement binds an exported name. */
export type ModuleExportForm =
  /**
   * `export const|let|var`, one per bound name. `identifier` is false when the
   * name comes from a destructuring pattern, whose `init` is the whole value.
   */
  | { type: 'variable'; kind: string | undefined; identifier: boolean; init: AstNode | undefined }
  /** `export function`, `export class` or `export enum`. */
  | { type: 'function' | 'class' | 'enum'; declaration: AstNode }
  /** `export { local as name }`, or with `source`, `export { name } from 'source'`. */
  | { type: 'specifier'; local: AstNode | undefined; source: string | undefined }
  /** `export * as name from 'source'`. */
  | { type: 'namespace'; source: string | undefined }
  /** `export default declaration`. */
  | { type: 'default'; declaration: AstNode | undefined };

export type ModuleExport = {
  name: string;
  /** `export type { name }`, `export { type name }`, `export declare …` and other exports with no runtime value. */
  typeOnly: boolean;
  form: ModuleExportForm;
};

/**
 * A module's top-level exports as its source shows them, without running it.
 * Type declarations (`export type X = …`, interfaces, overload signatures) have no entry.
 */
export type ModuleExports = {
  source: string;
  /** Named and default exports in source order, repeats included. */
  exports: Array<ModuleExport>;
  /** Sources of `export * from`, whose names only the exporting module knows. Type-only ones are left out. */
  starSources: Array<string>;
  /**
   * The parser recovers from errors, so a half-typed file reads as if it exported less.
   * After a fatal error `program` is empty, but `module` may list what was read before it.
   */
  errors: ModuleParse['errors'];
  program: AstProgram;
  module: ModuleParse['module'];
};

const DECLARATION_FORMS = new Map<string, 'function' | 'class' | 'enum'>([
  ['FunctionDeclaration', 'function'],
  ['ClassDeclaration', 'class'],
  ['TSEnumDeclaration', 'enum'],
]);

function sourceName(node: AstNode | null | undefined): string | undefined {
  return isLiteral(node) && typeof node.value === 'string' ? node.value : undefined;
}

/** Parse a module and list its top-level exports. Prefer {@link readModuleExports} for files. */
export function analyzeModuleExports(filename: string, source: string): ModuleExports {
  const parsed = parseSync(filename, source);
  const program = asAstProgram(parsed.program);
  const analysis: ModuleExports = {
    source,
    exports: [],
    starSources: [],
    errors: parsed.errors,
    program,
    module: parsed.module,
  };
  const add = (name: string | undefined, typeOnly: boolean, form: ModuleExportForm): void => {
    if (name !== undefined) {
      analysis.exports.push({ name, typeOnly, form });
    }
  };
  for (const statement of program.body ?? []) {
    if (statement.type === 'ExportDefaultDeclaration') {
      const declaration = (statement as AstExportDefaultDeclaration).declaration;
      add('default', declaration?.type === 'TSInterfaceDeclaration', {
        type: 'default',
        declaration,
      });
    } else if (statement.type === 'ExportAllDeclaration') {
      const exported = statement as AstExportAllDeclaration;
      const typeOnly = exported.exportKind === 'type';
      const from = sourceName(exported.source as AstNode | undefined);
      if (exported.exported) {
        add(moduleExportName(exported.exported), typeOnly, { type: 'namespace', source: from });
      } else if (!typeOnly && from !== undefined) {
        analysis.starSources.push(from);
      }
    } else if (statement.type === 'ExportNamedDeclaration') {
      const exported = statement as AstExportNamedDeclaration;
      const typeOnly = exported.exportKind === 'type';
      const from = sourceName(exported.source as AstNode | undefined);
      for (const specifier of exported.specifiers ?? []) {
        add(moduleExportName(specifier.exported), typeOnly || specifier.exportKind === 'type', {
          type: 'specifier',
          local: specifier.local,
          source: from,
        });
      }
      const declaration = exported.declaration;
      if (declaration?.type === 'VariableDeclaration') {
        const variables = declaration as AstVariableDeclaration;
        for (const variable of variables.declarations ?? []) {
          const identifier = isIdentifier(variable.id);
          for (const name of bindingNames(variable.id)) {
            add(name, typeOnly, {
              type: 'variable',
              kind: variables.kind,
              identifier,
              init: variable.init,
            });
          }
        }
      } else if (declaration) {
        const form = DECLARATION_FORMS.get(declaration.type);
        const id = declaration.id as AstNode | undefined;
        if (form) {
          add(isIdentifier(id) ? id.name : undefined, typeOnly, { type: form, declaration });
        }
      }
    }
  }
  return analysis;
}

/**
 * A file's exports, parsed once per change however many readers ask. Callers
 * must not mutate the result, which holds the cached syntax tree.
 */
export function readModuleExports(file: string): ModuleExports {
  return deriveFromSource(file, 'module-exports', (source) => analyzeModuleExports(file, source));
}
