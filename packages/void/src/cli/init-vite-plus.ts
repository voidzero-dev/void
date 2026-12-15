import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'pathslash';
import { parseDocument } from 'yaml';
import { getPackageDependencies, readPackageJson } from '../shared/package-json.ts';
import { PACKAGE_MANAGERS, VITE_PLUS_CORE } from '../shared/package-managers.ts';
import type { ConfigEdit, PackageManager } from '../shared/package-managers.ts';
import { SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES } from './template.ts';
import { listWorkspaceMembers } from './workspace.ts';

type JsonObject = Record<string, unknown>;

const VITE_PLUS_CORE_SPEC_PREFIX = 'npm:@voidzero-dev/vite-plus-core@';

/**
 * Resolve a project's catalog reference before invoking npx outside its
 * workspace. pnpm, Bun and Yarn name the default catalog `catalog:` or
 * `catalog:default`, and write it as `catalog` or `catalogs.default`.
 */
export function resolveVitePlusBootstrapSpec(root: string, pkg: JsonObject): string {
  const spec = getPackageDependencies(pkg)['vite-plus'];
  if (spec && !spec.startsWith('catalog:')) {
    return spec;
  }
  if (spec) {
    const catalog = spec.slice('catalog:'.length) || 'default';
    let directory = root;
    while (true) {
      const workspace = join(directory, 'pnpm-workspace.yaml');
      const yarnrc = join(directory, '.yarnrc.yml');
      const config = existsSync(workspace) ? readYaml(workspace) : readPackageJson(directory);
      // Yarn keeps its catalogs in .yarnrc.yml, next to the root package.json.
      const configs = existsSync(yarnrc) ? [config, readYaml(yarnrc)] : [config];
      for (const entry of configs) {
        const version = catalogEntries(entry, catalog)?.['vite-plus'];
        if (typeof version === 'string' && version && !version.startsWith('catalog:')) {
          return version;
        }
      }
      if (existsSync(workspace) || config?.workspaces || dirname(directory) === directory) {
        break;
      }
      directory = dirname(directory);
    }
  }
  // `vp install` then installs the project's own Vite+, so this version only
  // picks the vp that runs that install.
  return SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES['vite-plus'];
}

/** A named catalog in a workspace config, or in its `workspaces` field (Bun). */
function catalogEntries(config: JsonObject | null, name: string): JsonObject | undefined {
  for (const scope of [config, config?.workspaces]) {
    if (!scope || typeof scope !== 'object') {
      continue;
    }
    const { catalog, catalogs } = scope as { catalog?: unknown; catalogs?: unknown };
    const named = (catalogs as JsonObject | undefined)?.[name];
    const entries = name === 'default' ? (catalog ?? named) : named;
    if (entries && typeof entries === 'object') {
      return entries as JsonObject;
    }
  }
  return undefined;
}

function readYaml(path: string): JsonObject | null {
  return parseDocument(readFileSync(path, 'utf8')).toJS() as JsonObject | null;
}

/**
 * Whether a workspace package other than `appRoot` uses a Vite that is not
 * Vite+ core. A workspace-wide Vite+ override would silently switch it.
 */
export function workspaceUsesOtherVite(workspaceRoot: string, appRoot: string): boolean {
  const workspaceFile = join(workspaceRoot, 'pnpm-workspace.yaml');
  const yarnrc = join(workspaceRoot, '.yarnrc.yml');
  const configs = [
    existsSync(workspaceFile) ? readYaml(workspaceFile) : null,
    readPackageJson(workspaceRoot),
    existsSync(yarnrc) ? readYaml(yarnrc) : null,
  ];
  const isVitePlusCore = (spec: unknown): boolean => {
    if (typeof spec !== 'string') {
      return false;
    }
    if (!spec.startsWith('catalog:')) {
      return spec.startsWith(VITE_PLUS_CORE_SPEC_PREFIX);
    }
    const catalog = spec.slice('catalog:'.length) || 'default';
    return configs.some((config) => isVitePlusCore(catalogEntries(config, catalog)?.vite));
  };
  const pnpmOverrides = configs[0]?.overrides as JsonObject | undefined;
  for (const [key, spec] of Object.entries(pnpmOverrides ?? {})) {
    if ((key === 'vite' || key.startsWith('vite@')) && !isVitePlusCore(spec)) {
      return true;
    }
  }
  for (const directory of [workspaceRoot, ...listWorkspaceMembers(workspaceRoot)]) {
    if (directory === appRoot) {
      continue;
    }
    const vite = getPackageDependencies(readPackageJson(directory) ?? {}).vite;
    if (vite !== undefined && !isVitePlusCore(vite)) {
      return true;
    }
  }
  return false;
}

/** Keep every Vite consumer on the core used by the scaffolded Vite+ release. */
export function configureVitePlusScaffold(
  root: string,
  packageManager: PackageManager,
  pkg: JsonObject,
): void {
  const core = SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES.vite;
  // npm's `$vite` needs a direct `vite` dependency, which a workspace root may not have.
  const hasDirectVite = getPackageDependencies(pkg).vite !== undefined;
  const edits = PACKAGE_MANAGERS[packageManager].viteOverride.map((edit) => ({
    ...edit,
    value:
      edit.value === VITE_PLUS_CORE || (edit.value === '$vite' && !hasDirectVite)
        ? core
        : edit.value,
  }));
  const seen = new Set<string>();
  for (const { file } of edits) {
    if (seen.has(file)) {
      continue;
    }
    seen.add(file);
    const fileEdits = edits.filter((edit) => edit.file === file);
    if (file === 'package.json') {
      // The caller writes package.json.
      for (const { path, value } of fileEdits) {
        editJson(pkg, path, value);
      }
    } else {
      editYaml(root, file, fileEdits);
    }
  }
}

type ResolvedEdit = Omit<ConfigEdit, 'value'> & { value: string | null };

function editJson(
  json: JsonObject,
  [key, ...rest]: ReadonlyArray<string>,
  value: string | null,
): void {
  if (rest.length > 0) {
    const child = json[key];
    const next = child && typeof child === 'object' && !Array.isArray(child) ? child : {};
    json[key] = next;
    editJson(next as JsonObject, rest, value);
  } else if (value === null) {
    delete json[key];
  } else {
    json[key] = value;
  }
}

function editYaml(root: string, name: string, edits: ReadonlyArray<ResolvedEdit>): void {
  const path = join(root, name);
  const before = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const document = parseDocument(before);
  if (document.errors.length) {
    throw new Error(`Could not parse ${name}: ${document.errors[0].message}`);
  }
  for (const edit of edits) {
    if (edit.value !== null) {
      document.setIn(edit.path, edit.value);
    } else if (document.hasIn(edit.path)) {
      document.deleteIn(edit.path);
    }
  }
  writeFileSync(path, document.toString());
}
