import { globSync, readFileSync, statSync } from 'node:fs';
import { parse } from 'jsonc-parser';
import type { ParseError } from 'jsonc-parser';
import { dirname, join, relative, resolve } from 'pathslash';

type TsConfig = {
  extends?: string | Array<string>;
  files?: Array<string>;
  include?: Array<string>;
  references?: Array<{ path: string }>;
  compilerOptions?: { types?: Array<string>; typeRoots?: Array<string> };
};

/** Packages that declare global types, but none with the name of a type in `void/cloudflare`. */
const KNOWN_TYPES = new Set([
  'node',
  'react',
  'react-dom',
  'vite-plus/client',
  'vite-plus/test/globals',
  'vite/client',
  'vitest/globals',
  'void/env',
]);

/** Folders whose files the rule doesn't read. */
export const SKIPPED_FOLDER: RegExp = /(?:^|[/\\])(?:node_modules|\.git)(?:$|[/\\])/;

/** Whether the rule reads the files that a `tsconfig.json` or a comment in `folder` names. */
function isRead(root: string, folder: string, path: string): boolean {
  const target = relative(root, resolve(folder, path));
  return !/^\.\.(?:\/|$)|^(?:\/|[a-z]:)|\$\{/i.test(target) && !SKIPPED_FOLDER.test(target);
}

/** Whether the relative imports and `/// <reference>` comments of a file name nothing unknown. */
export function knowsImports(root: string, path: string, source: string): boolean {
  const packages = source.matchAll(/^\s*\/\/\/\s*<reference\s[^>]*?\btypes\s*=\s*["']([^"']+)/gm);
  const files = source.matchAll(
    /(?:^\s*\/\/\/\s*<reference\s[^>]*?\bpath\s*=|\bfrom|\bimport\s*\(?)\s*["'](\.[^"']*)/gm,
  );
  return (
    [...packages].every(([, name = '']) => KNOWN_TYPES.has(name)) &&
    [...files].every(([, file = '']) => isRead(root, dirname(path), file))
  );
}

function readConfig(path: string): TsConfig | undefined {
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
    return undefined;
  }
  const errors: Array<ParseError> = [];
  const config = parse(readFileSync(path, 'utf8'), errors, { allowTrailingComma: true }) as
    | TsConfig
    | undefined;
  return errors.length > 0 ? undefined : config;
}

/** Whether a `tsconfig.json`, with those it extends, adds only files and types the rule knows. */
function knowsConfig(root: string, path: string): boolean {
  let hasTypes = false;
  // A `Set` also visits what is added to it on the way.
  const paths = new Set([path]);
  for (const current of paths) {
    if (current.endsWith('/.void/tsconfig.json')) {
      // Void generates it, and it doesn't exist before the first run.
      continue;
    }
    const config = readConfig(current);
    if (!config || config.compilerOptions?.typeRoots) {
      return false;
    }
    const folder = dirname(current);
    const { files = [], include = [], references = [], compilerOptions: { types } = {} } = config;
    const parents = [config.extends ?? []].flat();
    if (
      !parents.every((parent) => /^\.\.?\//.test(parent)) ||
      ![...parents, ...files, ...include, ...references.map((reference) => reference.path)].every(
        (target) => isRead(root, folder, target),
      ) ||
      types?.some((type) => !KNOWN_TYPES.has(type))
    ) {
      return false;
    }
    // Without `types`, a program can get every package in `@types`.
    hasTypes ||= types !== undefined || (config.files?.length === 0 && !config.include);
    for (const parent of parents) {
      paths.add(join(folder, parent.endsWith('.json') ? parent : `${parent}.json`));
    }
  }
  return hasTypes;
}

/**
 * Whether the rule can tell which files are in a program with `filename`: each `tsconfig.json` for
 * the file is in its package, and names nothing outside the package.
 */
export function knowsProgram(root: string, filename: string): boolean {
  const configs: Array<string> = [];
  for (let folder = dirname(filename); ; folder = dirname(folder)) {
    configs.push(...globSync('tsconfig*.json', { cwd: folder }).map((name) => join(folder, name)));
    if (folder === root) {
      break;
    }
  }
  return (
    configs.some((path) => path.endsWith('/tsconfig.json')) &&
    configs.every((path) => knowsConfig(root, path))
  );
}
