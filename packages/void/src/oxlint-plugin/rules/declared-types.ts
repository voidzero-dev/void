import { createRequire } from 'node:module';
import { asAstProgram, isIdentifier } from '../../shared/ast.ts';
import type { AstNode } from '../../shared/ast.ts';
import { scriptBlocks } from '../../shared/script-blocks.ts';

const DECLARATION =
  /^(?:TS(?:Interface|TypeAlias|Enum|Module|ImportEquals|NamespaceExport)|Class)Declaration$/;
const ASTRO_SCRIPT = /^\s*---([\s\S]*?)^---/m;

function isNode(value: unknown): value is AstNode {
  return typeof value === 'object' && value !== null && 'type' in value;
}

/**
 * Adds the name of each type that `program` declares, in any scope. A generated file can have more
 * levels than a recursive function can enter.
 */
function addDeclaredTypes(program: AstNode, declared: Set<string>): void {
  const pending = [{ node: program, inGlobal: false }];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { node, inGlobal } = next;
    let name: unknown;
    if (DECLARATION.test(node.type)) {
      name = node.id;
      // `namespace R2Bucket.Files`
      while (isNode(name) && name.type === 'TSQualifiedName') {
        name = name.left;
      }
    } else if (node.type === 'ExportSpecifier' && inGlobal) {
      // `declare global { export type { Bucket as R2Bucket } }`, as `unplugin-auto-import` writes it.
      name = node.exported;
    }
    if (isNode(name) && isIdentifier(name)) {
      declared.add(name.name);
    }
    const isGlobal = inGlobal || (node.type === 'TSModuleDeclaration' && node.kind === 'global');
    for (const child of Object.values(node).flat()) {
      if (isNode(child)) {
        pending.push({ node: child, inGlobal: isGlobal });
      }
    }
  }
}

/** The types that a file declares, or nothing if it has a syntax error. */
export function readDeclaredTypes(file: string, source: string): ReadonlySet<string> | undefined {
  // Vite takes a moment to load, and a lint run without missing types doesn't need it.
  const { parseSync } = createRequire(import.meta.url)('vite') as typeof import('vite');
  const declared = new Set<string>();
  const blocks = file.endsWith('.astro')
    ? [{ filename: `${file}.ts`, source: ASTRO_SCRIPT.exec(source)?.[1] ?? '' }]
    : scriptBlocks(source, file);
  for (const block of blocks) {
    const { program, errors } = parseSync(block.filename, block.source);
    // Some errors leave a whole tree, such as the one for a `return` in an Astro component.
    if (errors.length > 0 && program.body.length === 0) {
      return undefined;
    }
    addDeclaredTypes(asAstProgram(program), declared);
  }
  return declared;
}
