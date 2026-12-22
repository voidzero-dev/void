import MagicString from 'magic-string';
import { parseSync } from 'vite';
import { calls, entries, prepend, usesName } from './astro-config-patch.ts';
import { lineIndent, unwrap } from './vite-config-patch.ts';
import type { Node } from './vite-config-patch.ts';

const PLATFORM = '@analogjs/platform';
/** The Nitro module that gives the dev server the Cloudflare bindings, and types `cloudflareDev`. */
const DEV_MODULE = 'nitro-cloudflare-dev';
const CONFIG_PATH = './.void-wrangler.jsonc';
/** Vite's `defineConfig`, and the ones of Vite+ and Vitest, which pass the app's options on. */
const HELPERS = ['vite', 'vite-plus', 'vitest/config'];

/** The config of the Analog guide, which the manual step shows. */
export const ANALOG_CONFIG: string = `import analog from '${PLATFORM}';
import type {} from '${DEV_MODULE}';
import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [
    voidPlugin(),
    analog({
      nitro: {
        preset: 'cloudflare-module',
        modules: ['${DEV_MODULE}', 'void/nitro'],
        cloudflareDev: { configPath: '${CONFIG_PATH}' },
      },
    }),
  ],
});
`;

/** What an arrow function returns without a block of statements. */
function returned(arrow: Node): Node | undefined {
  const { body }: { body?: unknown } = arrow;
  return body !== null && typeof body === 'object' && 'type' in body
    ? unwrap(body as Node)
    : undefined;
}

/**
 * The values of an option by key: none for an option that is absent, and `undefined` unless it is
 * an object literal with plain keys.
 */
function keysOf(option: Node | undefined): Map<string, Node> | undefined {
  return option ? entries(option) : new Map<string, Node>();
}

/**
 * Add `voidPlugin()` to a Vite config, and the Cloudflare preset, `nitro-cloudflare-dev`,
 * `void/nitro` and the generated Cloudflare config to the Nitro options of its `analog()`. A
 * TypeScript config also gets the import that types `cloudflareDev`. The config is in the
 * standard form: `export default defineConfig(...)` with Vite's own helper, around an object with
 * plain keys or, as in a new Analog app, an arrow function that returns one. `plugins` is an array
 * with one `analog()` call, whose options, `i18n`, `nitro`, `nitro.rollupConfig` and
 * `nitro.cloudflareDev` are absent or object literals. `nitro.modules` is absent or an array, and
 * the preset is unset or the Cloudflare module one. The server is built into
 * `dist/analog/server/index.mjs` of the folder of the config, where Void deploys it from: no key
 * gives the app another root, another server entry or another Nitro config, and none turns the
 * server off or has Analog run a worker for each language, which only a Node.js server does.
 *
 * Returns the code as it is when all of them are set up. Returns `undefined` for every other
 * form, where init cannot tell which preset, bindings or plugins the app runs with, so the caller
 * prints the manual step.
 */
export function patchAnalogConfig(filePath: string, code: string): string | undefined {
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
  const argument = unwrap(exported?.arguments?.[0]);
  // A new Analog app returns its config from a function: `defineConfig(({ mode }) => ({ ... }))`.
  const config = argument?.type === 'ArrowFunctionExpression' ? returned(argument) : argument;
  const keys = entries(config);
  const plugins = keys?.get('plugins');
  if (
    !config ||
    !keys ||
    // Another module's `defineConfig` can change the config that it gets.
    !HELPERS.some((source) => calls(exported, local(source, 'defineConfig'))) ||
    plugins?.type !== 'ArrayExpression' ||
    // Analog builds the server for Vite's root, and Void reads the project in this folder.
    keys.has('root')
  ) {
    return undefined;
  }
  const platform = local(PLATFORM);
  const [analog, ...others] = (plugins.elements ?? [])
    .map((element) => unwrap(element))
    .filter((element) => calls(element, platform));
  const options = unwrap(analog?.arguments?.[0]);
  const optionKeys = keysOf(options);
  const i18nKeys = keysOf(optionKeys?.get('i18n'));
  const nitro = optionKeys?.get('nitro');
  const nitroKeys = keysOf(nitro);
  const bundlerKeys = keysOf(nitroKeys?.get('rollupConfig'));
  const dev = nitroKeys?.get('cloudflareDev');
  const devKeys = keysOf(dev);
  const preset = nitroKeys?.get('preset')?.value;
  const modules = nitroKeys?.get('modules');
  const path = devKeys?.get('configPath');
  if (
    !analog ||
    others.length > 0 ||
    !optionKeys ||
    !i18nKeys ||
    !nitroKeys ||
    !bundlerKeys ||
    !devKeys ||
    // Void deploys `dist/analog/server/index.mjs` of this folder. These keys move the server,
    // replace or rename its entry, load Nitro options from another config, or build no server.
    ['static', 'workspaceRoot'].some((key) => optionKeys.has(key)) ||
    ['static', 'rootDir', 'output', 'entry', 'extends'].some((key) => nitroKeys.has(key)) ||
    ['input', 'output'].some((key) => bundlerKeys.has(key)) ||
    // With one of these keys, Analog runs a worker for each language, in a Node.js server only.
    // Without the workers, visitors can get each other's language.
    (['loader', 'workers'].some((key) => i18nKeys.has(key)) &&
      i18nKeys.get('workers')?.value !== false) ||
    // Nitro reads `cloudflare_module`, the spelling of its own docs, as the same preset.
    (nitroKeys.has('preset') && preset !== 'cloudflare-module' && preset !== 'cloudflare_module') ||
    (modules && modules.type !== 'ArrayExpression') ||
    (path && path.value !== CONFIG_PATH)
  ) {
    return undefined;
  }

  const ms = new MagicString(code);
  const addedImports: Array<string> = [];
  const addedOptions: Array<string> = [];
  if (!nitroKeys.has('preset')) {
    addedOptions.push("preset: 'cloudflare-module'");
  }
  const missing = [DEV_MODULE, 'void/nitro'].filter(
    (name) => !modules?.elements?.some((element) => element?.value === name),
  );
  if (missing.length > 0) {
    // The file loads the module in a way that init does not follow, such as through a variable.
    if (missing.some((name) => code.includes(name))) {
      return undefined;
    }
    const added = missing.map((name) => `'${name}'`).join(', ');
    if (modules) {
      prepend(ms, code, modules, [added]);
    } else {
      addedOptions.push(`modules: [${added}]`);
    }
  }
  if (!path) {
    const entry = `configPath: '${CONFIG_PATH}'`;
    if (dev) {
      prepend(ms, code, dev, [entry]);
    } else {
      addedOptions.push(`cloudflareDev: { ${entry} }`);
    }
  }
  // Nitro's own types have no `cloudflareDev`: the module adds it.
  const typed = imports.some((node) => node.source?.value === DEV_MODULE);
  if (/\.[cm]?ts$/.test(filePath) && !typed) {
    addedImports.push(`import type {} from '${DEV_MODULE}'`);
  }
  if (nitro && addedOptions.length > 0) {
    prepend(ms, code, nitro, addedOptions);
  } else if (addedOptions.length > 0) {
    // The new block has a line for each option, indented as the config indents its keys.
    const firstKey = config.properties?.[0];
    const unit =
      firstKey && /[\r\n]/.test(code[config.start + 1]) ? lineIndent(code, firstKey.start) : '  ';
    const block = (indent: string) =>
      `nitro: {\n${addedOptions.map((entry) => `${indent}${unit}${entry},\n`).join('')}${indent}}`;
    const indent = lineIndent(code, analog.start);
    const first = options?.properties?.[0];
    if (!options) {
      ms.appendLeft(analog.end - 1, `{\n${indent}${unit}${block(indent + unit)},\n${indent}}`);
    } else if (first && /[\r\n]/.test(code[options.start + 1])) {
      prepend(ms, code, options, [block(lineIndent(code, first.start))]);
    } else {
      prepend(ms, code, options, [block(indent)]);
    }
  }

  const voidPlugin = local('void', 'voidPlugin');
  if (!plugins.elements?.some((element) => calls(unwrap(element), voidPlugin))) {
    // The file loads Void in a way that init does not follow, such as under a condition or
    // through a dynamic import. Another entry could then register the plugin twice.
    if (/['"`]void['"`]/.test(code) || usesName(program, 'voidPlugin')) {
      return undefined;
    }
    prepend(ms, code, plugins, ['voidPlugin()']);
    addedImports.unshift("import { voidPlugin } from 'void'");
  }

  // The config has the import of `analog()`, and the new ones end as it does.
  const last = imports.at(-1) as Node;
  const semicolon = code[last.end - 1] === ';' ? ';' : '';
  ms.appendLeft(last.end, addedImports.map((line) => `\n${line}${semicolon}`).join(''));
  return ms.toString();
}
