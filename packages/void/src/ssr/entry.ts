import { join, relative } from 'pathslash';
import { readProjectPaths } from '../project-paths.ts';
import type { ProjectPaths } from '../project-paths.ts';
import { isSourceFile } from '../project/source-tree.ts';
import { bindingResolver } from '../shared/ast-bindings.ts';
import { isIdentifier } from '../shared/ast.ts';
import type { AstCallExpression, AstNode } from '../shared/ast.ts';
import { readModuleExports } from '../shared/module-exports.ts';
import { unwrapStaticExpression } from '../shared/static-exports.ts';

const SSR_ENTRY_EXTENSIONS = ['ts', 'tsx'];
const SSR_SERVER_ENTRY_NAMES = SSR_ENTRY_EXTENSIONS.map((ext) => `main.ssr.${ext}`);
const SSR_CLIENT_ENTRY_NAMES = SSR_ENTRY_EXTENSIONS.map((ext) => `main.client.${ext}`);

export const SSR_SERVER_ENTRY_RELATIVE_PATHS: Array<string> = SSR_SERVER_ENTRY_NAMES.map(
  (name) => `src/${name}`,
);
export const SSR_CLIENT_ENTRY_RELATIVE_PATHS: Array<string> = SSR_CLIENT_ENTRY_NAMES.map(
  (name) => `src/${name}`,
);

type ResolvedEntry = {
  absolutePath: string;
  relativePath: string;
};

export type SsrEntries = {
  server: ResolvedEntry;
  client: ResolvedEntry;
};

function resolveSingleEntry(
  root: string,
  entries: ReadonlyArray<string>,
  label: string,
  paths: ProjectPaths = readProjectPaths(root),
): ResolvedEntry | null {
  const matches = entries.flatMap((entryName) => {
    const entry = {
      relativePath: relative(root, join(paths.ssrDir, entryName)),
      absolutePath: join(paths.ssrDir, entryName),
    };
    return isSourceFile(entry.absolutePath) ? [entry] : [];
  });

  if (matches.length === 0) {
    return null;
  }
  if (matches.length > 1) {
    const names = matches.map((entry) => entry.relativePath).join(', ');
    throw new Error(`ssr: Multiple ${label} entry files found: ${names}. Keep only one.`);
  }
  return matches[0];
}

export function getSsrServerEntryPath(
  root: string,
  paths: ProjectPaths = readProjectPaths(root),
): string | null {
  const entry = resolveSingleEntry(root, SSR_SERVER_ENTRY_NAMES, 'SSR', paths);
  return entry?.absolutePath ?? null;
}

export function hasSsrEntry(root: string, paths: ProjectPaths = readProjectPaths(root)): boolean {
  return getSsrServerEntryPath(root, paths) !== null;
}

function validateServerRenderExport(entry: ResolvedEntry): void {
  const { absolutePath, relativePath } = entry;

  const { exports, program } = readModuleExports(absolutePath);
  let resolve: ReturnType<typeof bindingResolver> | undefined;
  const binding = (node: AstNode, name: string) =>
    (resolve ??= bindingResolver(program))(node, name);

  function isRenderer(node: AstNode | undefined): boolean {
    const seen = new Set<AstNode>();
    while ((node = unwrapStaticExpression(node))) {
      if (seen.has(node)) {
        return false;
      }
      seen.add(node);
      if (isIdentifier(node)) {
        node = binding(node, node.name);
        continue;
      }
      if (node.type === 'VariableDeclarator') {
        // A destructured value is as opaque as a named render export or an imported renderer.
        if (!isIdentifier(node.id as AstNode)) {
          return true;
        }
        node = node.init as AstNode | undefined;
        continue;
      }
      if (node.type === 'CallExpression') {
        const call = node as AstCallExpression;
        if (!isIdentifier(call.callee)) {
          return false;
        }
        if (call.callee.name === 'defineRender') {
          return true;
        }
        const imported = binding(call, call.callee.name)?.imported as AstNode | undefined;
        return isIdentifier(imported) && imported.name === 'defineRender';
      }
      return [
        'FunctionDeclaration',
        'FunctionExpression',
        'ArrowFunctionExpression',
        'ImportSpecifier',
        'ImportDefaultSpecifier',
      ].includes(node.type);
    }
    return false;
  }

  const hasRenderExport = exports.some(({ name, typeOnly, form }) => {
    switch (form.type) {
      case 'default':
        return isRenderer(form.declaration);
      case 'function':
      case 'variable':
        return !typeOnly && name === 'render';
      case 'specifier':
        return (
          !typeOnly &&
          (name === 'render' ||
            (name === 'default' && (form.source !== undefined || isRenderer(form.local))))
        );
      default:
        return false;
    }
  });

  if (!hasRenderExport) {
    throw new Error(
      `ssr: Invalid entry '${relativePath}'. Export \`render(c, assetTags)\` or \`export default defineRender(...)\`.`,
    );
  }
}

/**
 * Validate SSR mode entry conventions.
 * Returns null when SSR mode is not used.
 */
export function validateSsrEntries(
  root: string,
  paths: ProjectPaths = readProjectPaths(root),
): SsrEntries | null {
  const server = resolveSingleEntry(root, SSR_SERVER_ENTRY_NAMES, 'SSR', paths);
  const client = resolveSingleEntry(root, SSR_CLIENT_ENTRY_NAMES, 'SSR client', paths);

  if (!server && !client) {
    return null;
  }
  if (!client) {
    throw new Error(
      `ssr: Missing client entry. Add one of: ${SSR_CLIENT_ENTRY_RELATIVE_PATHS.join(', ')}.`,
    );
  }
  if (!server) {
    throw new Error(
      `ssr: Missing server entry. Add one of: ${SSR_SERVER_ENTRY_RELATIVE_PATHS.join(', ')}.`,
    );
  }

  validateServerRenderExport(server);
  return { server, client };
}

export function validateSsrEntry(
  root: string,
  paths: ProjectPaths = readProjectPaths(root),
): string | null {
  return validateSsrEntries(root, paths)?.server.absolutePath ?? null;
}
