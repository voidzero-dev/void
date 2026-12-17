import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'pathslash';
import { isNode, parseDocument } from 'yaml';
import type { Document } from 'yaml';
import { getPackageDependencies, readPackageJson } from '../shared/package-json.ts';
import { PACKAGE_MANAGERS, VITE_PLUS_CORE } from '../shared/package-managers.ts';
import type { ConfigEdit, PackageManager } from '../shared/package-managers.ts';
import { SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES } from './template.ts';

type JsonObject = Record<string, unknown>;

const VITE_PLUS_CORE_PREFIX = 'npm:@voidzero-dev/vite-plus-core@';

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
 * Keep every Vite consumer on the core used by the scaffolded Vite+ release.
 * An explicit setting such as a Vite pin or Yarn's PnP linker is the
 * project's choice, so when one conflicts nothing is written and this
 * returns the manual step instead.
 */
export function configureVitePlusScaffold(
  root: string,
  packageManager: PackageManager,
  pkg: JsonObject,
): string | undefined {
  const core = SCAFFOLD_VITE_PLUS_DEV_DEPENDENCIES.vite;
  const settings = PACKAGE_MANAGERS[packageManager].viteOverride.map((edit) => ({
    ...edit,
    value: edit.value === VITE_PLUS_CORE ? core : edit.value,
  }));
  const documents = new Map<string, Document>();
  for (const { file } of settings) {
    if (file !== 'package.json' && !documents.has(file)) {
      documents.set(file, readYamlDocument(root, file));
    }
  }
  const kept = settings.flatMap((edit) => {
    const existing = conflictingValue(edit, pkg, documents.get(edit.file));
    return existing === undefined ? [] : [`\`${edit.path.join('.')}: ${existing}\``];
  });
  if (kept.length > 0) {
    const needed = Array.from(new Set(settings.map(({ file }) => file)), (file) => {
      const inFile = settings.filter((setting) => setting.file === file);
      return `${formatList(inFile.map(describeSetting))} in ${file}`;
    });
    return (
      `Vite+ needs ${formatList(needed)}. ` +
      `Void kept your ${formatList(kept)}; update ${kept.length > 1 ? 'them' : 'it'} to use Vite+`
    );
  }
  for (const edit of settings) {
    const document = documents.get(edit.file);
    if (!document) {
      // The caller writes package.json.
      editJson(pkg, edit.path, edit.value);
    } else if (edit.value !== null) {
      document.setIn(edit.path, edit.value);
    } else if (document.hasIn(edit.path)) {
      document.deleteIn(edit.path);
    }
  }
  for (const [file, document] of documents) {
    writeFileSync(join(root, file), document.toString());
  }
  return undefined;
}

/** The project's explicit value where Vite+ needs another one, for display. */
function conflictingValue(
  edit: ResolvedEdit,
  pkg: JsonObject,
  document: Document | undefined,
): string | undefined {
  const existing = readSetting(edit.path, pkg, document);
  if (existing === undefined || existing === edit.value) {
    return undefined;
  }
  if (typeof existing === 'string') {
    // An earlier `void init` wrote this core; updating it keeps the project's choice.
    return existing.startsWith(VITE_PLUS_CORE_PREFIX) ? undefined : existing;
  }
  return JSON.stringify(existing);
}

/**
 * The plain Vite version that the project's overrides or resolutions pin for
 * every package. npm rejects a direct `vite` dependency with another spec.
 */
export function readVitePin(
  root: string,
  packageManager: PackageManager,
  pkg: JsonObject,
): string | undefined {
  const pins = PACKAGE_MANAGERS[packageManager].viteOverride.filter(
    ({ path }) => path[0] === 'overrides' || path[0] === 'resolutions',
  );
  const documents = new Map<string, Document>();
  for (const { file, path } of pins) {
    let document = documents.get(file);
    if (file !== 'package.json' && !document) {
      document = readYamlDocument(root, file);
      documents.set(file, document);
    }
    // pnpm also reads overrides from the `pnpm` field of package.json.
    const found = [
      readSetting(path, pkg, document),
      ...(document ? [readSetting(['pnpm', ...path], pkg, undefined)] : []),
    ];
    for (let pin of found) {
      // npm's nested form pins the package itself under ".".
      if (pin && typeof pin === 'object' && !Array.isArray(pin)) {
        pin = (pin as JsonObject)['.'];
      }
      if (typeof pin === 'string' && pin !== '$vite' && !pin.startsWith(VITE_PLUS_CORE_PREFIX)) {
        return pin;
      }
    }
  }
  return undefined;
}

/** A setting from package.json, or from a YAML document beside it. */
function readSetting(
  path: ReadonlyArray<string>,
  pkg: JsonObject,
  document: Document | undefined,
): JsonObject[string] {
  let value: JsonObject[string] = pkg;
  if (document) {
    const node = document.getIn(path);
    value = isNode(node) ? node.toJSON() : node;
  } else {
    for (const key of path) {
      value =
        value && typeof value === 'object' && !Array.isArray(value)
          ? (value as JsonObject)[key]
          : undefined;
    }
  }
  return value;
}

function describeSetting({ path, value }: ResolvedEdit): string {
  return value === null ? `no \`${path.join('.')}\`` : `\`${path.join('.')}: ${value}\``;
}

function formatList(items: Array<string>): string {
  return new Intl.ListFormat('en').format(items);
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

function readYamlDocument(root: string, name: string): Document {
  const path = join(root, name);
  const document = parseDocument(existsSync(path) ? readFileSync(path, 'utf8') : '');
  if (document.errors.length) {
    throw new Error(`Could not parse ${name}: ${document.errors[0].message}`);
  }
  return document;
}
