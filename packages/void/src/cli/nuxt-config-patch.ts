import MagicString from 'magic-string';
import { parseSync } from 'vite';
import { calls, entries, prepend, usesName } from './astro-config-patch.ts';
import { lineIndent, unwrap } from './vite-config-patch.ts';
import type { Node } from './vite-config-patch.ts';

const CONFIG_PATH = './.void-wrangler.jsonc';
/** Nitro gives `nuxt dev` the Cloudflare bindings from this compatibility date, the default of Nuxt 4. */
export const NUXT_BINDINGS_DATE = '2025-07-15';

/**
 * The config that the manual step shows: what init writes into an empty one, and the `@schema`
 * alias, which only type-checking reads and init leaves to the app. `schema` is the path of the
 * app's schema without an extension: Nuxt finds a file or a folder of that name.
 */
export function nuxtConfig(schema: string): string {
  return `import { resolve } from 'node:path'
import { voidPlugin } from 'void'

export default defineNuxtConfig({
  alias: {
    '@schema': resolve(import.meta.dirname, '${schema}'),
  },
  nitro: {
    preset: 'cloudflare-module',
    modules: ['void/nitro'],
    cloudflare: { dev: { configPath: '${CONFIG_PATH}' } },
  },
  vite: { plugins: [voidPlugin()] },
})
`;
}

/**
 * Whether a compatibility date gives `nuxt dev` the bindings. Init compares a date in the padded
 * form, which sorts as text: Nuxt also reads forms such as `2025-7-1`, which do not.
 */
function givesBindings(date: unknown): boolean {
  return (
    date === 'latest' ||
    (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= NUXT_BINDINGS_DATE)
  );
}

/**
 * Whether the Nitro options of a Nuxt or Analog app leave the server and the public files where the
 * preset builds them, which is where Void deploys them from: no key moves or leaves out one of them,
 * replaces or renames the server's entry, or loads options from another config.
 */
export function keepsNitroOutput(nitroKeys: Map<string, Node>): boolean {
  const bundler = nitroKeys.get('rollupConfig');
  const bundlerKeys = bundler ? entries(bundler) : new Map<string, Node>();
  return (
    bundlerKeys !== undefined &&
    !['static', 'noPublicDir', 'rootDir', 'output', 'entry', 'extends'].some((key) =>
      nitroKeys.has(key),
    ) &&
    !['input', 'output'].some((key) => bundlerKeys.has(key))
  );
}

export type NuxtConfigPatch = {
  /** The config with the setup. */
  code: string;
  /** Whether the config has the `@schema` alias, or aliases that init cannot read. */
  schemaAlias: boolean;
};

/**
 * Add the Cloudflare preset, `void/nitro`, the generated Cloudflare config and `voidPlugin()` to a
 * Nuxt config in the standard form: `export default defineNuxtConfig({ ... })` with Nuxt's own
 * helper and plain keys. `nitro`, `nitro.cloudflare.dev` and `vite` are absent or object literals,
 * `nitro.modules` and `vite.plugins` are absent or arrays, and the preset is unset or the
 * Cloudflare module one. No compatibility date turns the bindings of `nuxt dev` off, and the
 * Worker is built into `.output` of the folder of the config, where Void deploys it from. No key
 * gives the app another root, layers, or another bundler or server builder.
 *
 * Returns the code as it is when all of them are set up, and whether the config has the `@schema`
 * alias, which init leaves to the app. Returns `undefined` for every other form,
 * where init cannot tell which preset, bindings or plugins the app runs with, so the caller prints
 * the manual step.
 */
export function patchNuxtConfig(filePath: string, code: string): NuxtConfigPatch | undefined {
  const parsed = parseSync(filePath, code);
  const program = parsed.program as Node;
  const body = parsed.errors.length > 0 ? [] : (program.body ?? []);
  const imports = body.filter((node) => node.type === 'ImportDeclaration');
  /** The name that the file imports the export `imported` of `source` under. */
  const local = (source: string, imported: string) =>
    imports
      .filter((node) => node.source?.value === source && node.importKind !== 'type')
      .flatMap((node) => node.specifiers ?? [])
      .find((specifier) => specifier.imported?.name === imported && specifier.importKind !== 'type')
      ?.local?.name;

  const declaration = body.find((node) => node.type === 'ExportDefaultDeclaration');
  const exported = unwrap(declaration?.declaration);
  const config = unwrap(exported?.arguments?.[0]);
  const keys = entries(config);
  // Nuxt's helper is a global, or the export of `nuxt/config`. A helper of the file or of another
  // module can change the config that it gets.
  const imported = local('nuxt/config', 'defineNuxtConfig');
  const helper = imported
    ? calls(exported, imported)
    : calls(exported, 'defineNuxtConfig') &&
      body.every((node) => node === declaration || !usesName(node, 'defineNuxtConfig'));
  if (!declaration || !config || !keys || !helper) {
    return undefined;
  }
  // `$production`, `$development` and `$env` replace keys for one environment, and `_` starts
  // the options that Nuxt sets for itself. The named keys give the app another root, a workspace
  // root that can bring Nitro 3, layers with a config of their own, or another bundler or server
  // builder than the Vite and Nitro that the setup is for.
  const elsewhere = ['rootDir', 'workspaceDir', 'extends', 'theme', 'builder', 'server'];
  if ([...keys.keys()].some((key) => /^[$_]/.test(key)) || elsewhere.some((key) => keys.has(key))) {
    return undefined;
  }

  const nitro = keys.get('nitro');
  const nitroKeys = nitro ? entries(nitro) : new Map<string, Node>();
  const cloudflare = nitroKeys?.get('cloudflare');
  const cloudflareKeys = cloudflare ? entries(cloudflare) : new Map<string, Node>();
  const dev = cloudflareKeys?.get('dev');
  const devKeys = dev ? entries(dev) : new Map<string, Node>();
  const preset = nitroKeys?.get('preset')?.value;
  const modules = nitroKeys?.get('modules');
  const path = devKeys?.get('configPath');
  // With an older date, for Nuxt or for Nitro alone, development runs without the Cloudflare
  // bindings and says nothing.
  const dates = [keys.get('compatibilityDate'), nitroKeys?.get('compatibilityDate')];
  if (
    !nitroKeys ||
    !cloudflareKeys ||
    !devKeys ||
    dates.some((date) => date && !givesBindings(date.value)) ||
    // Void deploys `.output/server/index.mjs` and `.output/public` of this folder.
    !keepsNitroOutput(nitroKeys) ||
    // Nitro reads `cloudflare_module`, the spelling of its own docs, as the same preset.
    (nitroKeys.has('preset') && preset !== 'cloudflare-module' && preset !== 'cloudflare_module') ||
    (modules && modules.type !== 'ArrayExpression') ||
    (path && path.value !== CONFIG_PATH) ||
    // The module of older setups reads `nitro.cloudflareDev` instead.
    nitroKeys.has('cloudflareDev') ||
    code.includes('nitro-cloudflare-dev')
  ) {
    return undefined;
  }
  const vite = keys.get('vite');
  const viteKeys = vite ? entries(vite) : new Map<string, Node>();
  const plugins = viteKeys?.get('plugins');
  if (!viteKeys || (plugins && plugins.type !== 'ArrayExpression') || viteKeys.has('root')) {
    return undefined;
  }

  const ms = new MagicString(code);
  const addedKeys: Array<string> = [];
  const addedOptions: Array<string> = [];
  if (!nitroKeys.has('preset')) {
    addedOptions.push("preset: 'cloudflare-module'");
  }
  if (!modules?.elements?.some((element) => element?.value === 'void/nitro')) {
    // The file loads the module in a way that init does not follow, such as through a variable.
    if (code.includes('void/nitro')) {
      return undefined;
    }
    if (modules) {
      prepend(ms, code, modules, ["'void/nitro'"]);
    } else {
      addedOptions.push("modules: ['void/nitro']");
    }
  }
  if (!path) {
    const entry = `configPath: '${CONFIG_PATH}'`;
    if (dev) {
      prepend(ms, code, dev, [entry]);
    } else if (cloudflare) {
      prepend(ms, code, cloudflare, [`dev: { ${entry} }`]);
    } else {
      addedOptions.push(`cloudflare: { dev: { ${entry} } }`);
    }
  }
  if (nitro && addedOptions.length > 0) {
    prepend(ms, code, nitro, addedOptions);
  } else if (addedOptions.length > 0) {
    const first = config.properties?.[0];
    const indent =
      first && /[\r\n]/.test(code[config.start + 1]) ? lineIndent(code, first.start) : '  ';
    const lines = addedOptions.map((entry) => `${indent}${indent}${entry},\n`).join('');
    addedKeys.push(`nitro: {\n${lines}${indent}}`);
  }

  const voidPlugin = local('void', 'voidPlugin');
  if (!plugins?.elements?.some((element) => calls(unwrap(element), voidPlugin))) {
    // The file loads Void in a way that init does not follow, such as under a condition or
    // through a dynamic import. Another entry could then register the plugin twice.
    if (/['"`]void['"`]/.test(code) || usesName(program, 'voidPlugin')) {
      return undefined;
    }
    if (plugins) {
      prepend(ms, code, plugins, ['voidPlugin()']);
    } else if (vite) {
      prepend(ms, code, vite, ['plugins: [voidPlugin()]']);
    } else {
      addedKeys.push('vite: { plugins: [voidPlugin()] }');
    }
    // Most Nuxt configs have no import and no semicolons, like the one of a new app.
    const last = imports.at(-1);
    const semicolon = code[(last ?? declaration).end - 1] === ';' ? ';' : '';
    const line = `import { voidPlugin } from 'void'${semicolon}`;
    if (last) {
      ms.appendLeft(last.end, `\n${line}`);
    } else {
      ms.prepend(`${line}\n\n`);
    }
  }

  if (addedKeys.length > 0) {
    prepend(ms, code, config, addedKeys);
  }
  const alias = keys.get('alias');
  return {
    code: ms.toString(),
    schemaAlias: alias !== undefined && entries(alias)?.has('@schema') !== false,
  };
}
