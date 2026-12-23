import MagicString from 'magic-string';
import { parseSync } from 'vite';
import { lineIndent, nodeValue, propertyName, unwrap } from './vite-config-patch.ts';
import type { Node } from './vite-config-patch.ts';

const ADAPTER = '@astrojs/cloudflare';
const CONFIG_PATH = './.void-wrangler.jsonc';

/** The config of the Astro guide, which the manual step shows. */
export const ASTRO_CONFIG: string = `import cloudflare from '${ADAPTER}';
import { defineConfig } from 'astro/config';
import { voidPlugin } from 'void';

export default defineConfig({
  adapter: cloudflare({ configPath: '${CONFIG_PATH}' }),
  vite: { plugins: [voidPlugin()] },
});
`;

/** The values of an object literal by key, or `undefined` unless each entry is a plain `key: value`. The last one of a key counts. */
export function entries(object: Node | undefined): Map<string, Node> | undefined {
  const values = new Map<string, Node>();
  for (const property of object?.properties ?? []) {
    const name = propertyName(property);
    const value = unwrap(nodeValue(property));
    // A `__proto__` entry gives the object the keys of another one, like a spread.
    if (!name || name === '__proto__' || value === undefined) {
      return undefined;
    }
    values.set(name, value);
  }
  return object?.type === 'ObjectExpression' ? values : undefined;
}

/** Whether the module has an identifier of this name, which an added import could collide with. */
export function usesName(node: unknown, name: string): boolean {
  if (node === null || typeof node !== 'object') {
    return false;
  }
  const { type, name: own } = node as Node;
  return (
    (type === 'Identifier' && own === name) ||
    Object.values(node).some((child) => usesName(child, name))
  );
}

/** Whether `node` calls the function that the module imports as `name`. */
export function calls(node: Node | undefined, name: string | undefined): boolean {
  return name !== undefined && node?.type === 'CallExpression' && node.callee?.name === name;
}

/** Add entries to the front of an object or array literal, in the layout of the entries that it has. */
export function prepend(
  ms: MagicString,
  code: string,
  container: Node,
  added: Array<string>,
): void {
  const array = container.type === 'ArrayExpression';
  const inside = container.start + 1;
  const first = (array ? container.elements : container.properties)?.[0];
  if (first && /[\r\n]/.test(code[inside])) {
    const indent = lineIndent(code, first.start);
    ms.appendLeft(inside, added.map((entry) => `\n${indent}${entry},`).join(''));
  } else if (first || code.slice(inside, container.end - 1).trim() !== '') {
    ms.appendLeft(inside, array ? `${added.join(', ')}, ` : ` ${added.join(', ')},`);
  } else if (added.length === 1) {
    ms.overwrite(container.start, container.end, array ? `[${added[0]}]` : `{ ${added[0]} }`);
  } else {
    const indent = lineIndent(code, container.start);
    const lines = added.map((entry) => `${indent}  ${entry},\n`).join('');
    ms.overwrite(container.start, container.end, `{\n${lines}${indent}}`);
  }
}

/**
 * Add the Cloudflare adapter and `voidPlugin()` to an Astro config in the standard form:
 * `export default defineConfig({ ... })` with Astro's own helper and plain keys. The adapter is
 * absent or a `cloudflare()` call, `vite.plugins` is absent or an array, and the app's root is the
 * folder of the config, where Void writes the file that the adapter reads. No key moves or renames
 * the build output that Void deploys.
 *
 * Returns the code as it is when both are set up. Returns `undefined` for every other form, where
 * init cannot tell which adapter or plugins the app runs with, so the caller prints the manual step.
 */
export function patchAstroConfig(filePath: string, code: string): string | undefined {
  const parsed = parseSync(filePath, code);
  const program = parsed.program as Node;
  const body = parsed.errors.length > 0 ? [] : (program.body ?? []);
  const imports = body.filter((node) => node.type === 'ImportDeclaration');
  /** The name that the file imports the default export of `source` under, or its export `imported`. */
  const local = (source: string, imported?: string) =>
    imports
      .filter((node) => node.source?.value === source && node.importKind !== 'type')
      .flatMap((node) => node.specifiers ?? [])
      .find((specifier) =>
        imported
          ? specifier.imported?.name === imported && specifier.importKind !== 'type'
          : specifier.type === 'ImportDefaultSpecifier',
      )?.local?.name;

  const exported = unwrap(
    body.find((node) => node.type === 'ExportDefaultDeclaration')?.declaration,
  );
  const config = unwrap(exported?.arguments?.[0]);
  const keys = entries(config);
  // Another module's `defineConfig` can change the config that it gets.
  if (!config || !keys || !calls(exported, local('astro/config', 'defineConfig'))) {
    return undefined;
  }
  const ms = new MagicString(code);
  const addedImports: Array<string> = [];
  const addedKeys: Array<string> = [];

  const adapter = keys.get('adapter');
  if (!adapter) {
    // The file may load the adapter in a way that init does not follow, such as an integration.
    if (code.includes(ADAPTER) || usesName(program, 'cloudflare')) {
      return undefined;
    }
    addedImports.push(`import cloudflare from '${ADAPTER}';`);
    addedKeys.push(`adapter: cloudflare({ configPath: '${CONFIG_PATH}' })`);
  } else if (!calls(adapter, local(ADAPTER))) {
    return undefined;
  } else if (!adapter.arguments?.length) {
    ms.appendLeft(adapter.end - 1, `{ configPath: '${CONFIG_PATH}' }`);
  } else {
    const options = unwrap(adapter.arguments[0]);
    const optionKeys = entries(options);
    const path = optionKeys?.get('configPath');
    if (!options || !optionKeys || (path && path.value !== CONFIG_PATH)) {
      return undefined;
    }
    if (!path) {
      prepend(ms, code, options, [`configPath: '${CONFIG_PATH}'`]);
    }
  }

  const vite = keys.get('vite');
  const viteKeys = vite ? entries(vite) : new Map<string, Node>();
  const plugins = viteKeys?.get('plugins');
  const build = keys.get('build');
  const buildKeys = build ? entries(build) : new Map<string, Node>();
  const outDir = keys.get('outDir');
  if (!viteKeys || !buildKeys || (plugins && plugins.type !== 'ArrayExpression')) {
    return undefined;
  }
  // Void writes the file that the adapter reads next to this config, and not into another root.
  // It deploys `dist/server/entry.mjs` and `dist/client` of this folder.
  if (
    keys.has('root') ||
    viteKeys.has('root') ||
    (outDir && outDir.value !== 'dist' && outDir.value !== './dist') ||
    ['server', 'client', 'serverEntry'].some((key) => buildKeys.has(key))
  ) {
    return undefined;
  }
  const voidPlugin = local('void', 'voidPlugin');
  if (!plugins?.elements?.some((element) => calls(element, voidPlugin))) {
    // The file loads Void in a way that init does not follow, such as under a condition or
    // through a dynamic import. Another entry could then register the plugin twice.
    if (/['"`]void['"`]/.test(code) || usesName(program, 'voidPlugin')) {
      return undefined;
    }
    addedImports.push("import { voidPlugin } from 'void';");
    if (plugins) {
      prepend(ms, code, plugins, ['voidPlugin()']);
    } else if (vite) {
      prepend(ms, code, vite, ['plugins: [voidPlugin()]']);
    } else {
      addedKeys.push('vite: { plugins: [voidPlugin()] }');
    }
  }

  if (addedKeys.length > 0) {
    prepend(ms, code, config, addedKeys);
  }
  ms.appendLeft(imports.at(-1)?.end ?? 0, addedImports.map((line) => `\n${line}`).join(''));
  return ms.toString();
}
