import { existsSync, readFileSync } from 'node:fs';
import { minimatch } from 'minimatch';
import { dirname, join, relative } from 'pathslash';
import { readPackageJson } from './package-json.ts';
import { readLocalPackageManager, WORKSPACE_FILE_NAMES } from './package-managers.ts';
import type { PackageManager } from './package-managers.ts';

/** The workspace file in `dir`. Each one lists members under `packages:`, as pnpm's does. */
function findWorkspaceFile(dir: string): string | undefined {
  return WORKSPACE_FILE_NAMES.map((name) => join(dir, name)).find((path) => existsSync(path));
}

/**
 * Nearest ancestor of `start` (excluding `start`) with a workspace file such as
 * `pnpm-workspace.yaml`, or a `package.json#workspaces` field.
 */
function findWorkspaceRoot(start: string, stopAt?: string): string | undefined {
  let dir = start;
  while (dir !== stopAt && dirname(dir) !== dir) {
    dir = dirname(dir);
    const pkg = readPackageJson(dir);
    if ((pkg && 'workspaces' in pkg) || findWorkspaceFile(dir) !== undefined) {
      return dir;
    }
  }
}

/**
 * Member globs from a workspace file's `packages` or `package.json#workspaces`
 * (an array or `{ packages }`). Empty when none can be read.
 */
function readWorkspacePatterns(workspaceRoot: string): Array<string> {
  const workspaceFile = findWorkspaceFile(workspaceRoot);
  if (workspaceFile !== undefined) {
    try {
      const yaml = readFileSync(workspaceFile, 'utf8');
      return extractPnpmWorkspacePackages(yaml);
    } catch {
      return [];
    }
  }
  const pkgPath = join(workspaceRoot, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
      const workspaces = (pkg as { workspaces?: unknown }).workspaces;
      if (Array.isArray(workspaces)) {
        return workspaces.filter((x): x is string => typeof x === 'string');
      }
      if (workspaces && typeof workspaces === 'object') {
        const packages = (workspaces as { packages?: unknown }).packages;
        if (Array.isArray(packages)) {
          return packages.filter((x): x is string => typeof x === 'string');
        }
      }
    } catch {
      return [];
    }
  }
  return [];
}

/** Strip a trailing YAML comment, keeping `#` inside quotes (`- "path #hash/*"`). */
export function stripYamlLineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '#' && i > 0 && /\s/.test(line[i - 1])) {
      return line.slice(0, i).replace(/\s+$/, '');
    }
  }
  return line;
}

/**
 * Read the `packages:` list of a `pnpm-workspace.yaml` in block (`- 'apps/*'`)
 * or flow (`packages: ['apps/*']`) form.
 */
export function extractPnpmWorkspacePackages(yaml: string): Array<string> {
  const lines = yaml.split(/\r?\n/);
  const patterns: Array<string> = [];
  let inPackages = false;
  for (const rawLine of lines) {
    const line = stripYamlLineComment(rawLine);

    const inlineMatch = line.match(/^\s*packages\s*:\s*\[(.*)\]\s*$/);
    if (inlineMatch) {
      const inner = inlineMatch[1];
      const items = inner.match(/(['"])(?:(?!\1).)*\1|[^,\s]+/g) ?? [];
      for (const raw of items) {
        const unquoted = raw.trim().replace(/^(['"])(.*)\1$/, '$2');
        if (unquoted) {
          patterns.push(unquoted);
        }
      }
      inPackages = false;
      continue;
    }

    if (/^\s*packages\s*:\s*$/.test(line)) {
      inPackages = true;
      continue;
    }
    if (!inPackages) {
      continue;
    }
    // Any other top-level key ends the `packages:` block.
    if (/^[A-Za-z_][\w-]*\s*:\s*(?:\S.*)?$/.test(line) && !/^\s/.test(line)) {
      inPackages = false;
      continue;
    }
    const m = line.match(/^\s*-\s*(['"]?)([^'"\s][^'"]*?)\1\s*$/);
    if (m) {
      patterns.push(m[2]);
    }
  }
  return patterns;
}

/**
 * Whether `root` matches a workspace glob and no `!` glob. A nested app outside
 * the globs is a separate project.
 */
function isWorkspaceSubpackage(workspaceRoot: string, root: string): boolean {
  const relPath = relative(workspaceRoot, root);
  if (relPath === '' || relPath.startsWith('..')) {
    return false;
  }
  const normalized = relPath.split(/[\\/]/).join('/');
  const patterns = readWorkspacePatterns(workspaceRoot);
  if (patterns.length === 0) {
    return false;
  }
  let matched = false;
  for (const raw of patterns) {
    const isNegation = raw.startsWith('!');
    const pattern = (isNegation ? raw.slice(1) : raw).replaceAll(/^\.\/|\/+$/g, '');
    if (minimatch(normalized, pattern, { nonegate: true, nocomment: true, dot: true })) {
      if (isNegation) {
        return false;
      }
      matched = true;
    }
  }
  return matched;
}

export function findWorkspaceMemberRoot(root: string, stopAt?: string): string | undefined {
  const workspaceRoot = findWorkspaceRoot(root, stopAt);
  if (workspaceRoot !== undefined && isWorkspaceSubpackage(workspaceRoot, root)) {
    return workspaceRoot;
  }
}

/** A member inherits its workspace's manager unless it has its own markers. */
export function findProjectPackageManager(root: string, pkg?: unknown): PackageManager | undefined {
  const local = readLocalPackageManager(root, pkg);
  if (local !== undefined) {
    return local;
  }
  const workspace = findWorkspaceMemberRoot(root);
  return workspace === undefined ? undefined : readLocalPackageManager(workspace);
}
