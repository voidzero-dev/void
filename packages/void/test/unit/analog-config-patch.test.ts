import { expect, it } from 'vite-plus/test';
import { ANALOG_CONFIG, patchAnalogConfig } from '../../src/cli/analog-config-patch.ts';

const HEAD = "import { defineConfig } from 'vite';\nimport analog from '@analogjs/platform';\n";
const PLUGIN = "import { voidPlugin } from 'void';\n";
const TYPES = "import type {} from 'nitro-cloudflare-dev';\n";
const MODULES = "modules: ['nitro-cloudflare-dev', 'void/nitro']";
const PATH = "cloudflareDev: { configPath: './.void-wrangler.jsonc' }";

function patch(code: string, file = 'vite.config.ts'): string | undefined {
  return patchAnalogConfig(file, code);
}

/** A config with these plugins and further keys, after the statements in `before`. */
function config(plugins: string, keys = '', before = ''): string {
  return `${HEAD}${before}export default defineConfig({ plugins: [${plugins}], ${keys} });\n`;
}

it('sets up the config of a new Analog app', () => {
  const code = `/// <reference types="vitest" />

${HEAD}
// https://vitejs.dev/config/
export default defineConfig(({ mode }) => ({
  resolve: {
    mainFields: ['module'],
  },
  plugins: [
    analog(),
  ],
}));
`;
  expect(patch(code)).toBe(`/// <reference types="vitest" />

${HEAD}${PLUGIN}${TYPES}
// https://vitejs.dev/config/
export default defineConfig(({ mode }) => ({
  resolve: {
    mainFields: ['module'],
  },
  plugins: [
    voidPlugin(),
    analog({
      nitro: {
        preset: 'cloudflare-module',
        ${MODULES},
        ${PATH},
      },
    }),
  ],
}));
`);
});

it('adds the entries that a config lacks, in its layout and without its semicolons', () => {
  const code = `import analog from '@analogjs/platform'
import { defineConfig } from 'vite'

export default defineConfig({
\tplugins: [
\t\tanalog({
\t\t\tssr: false,
\t\t\tnitro: {
\t\t\t\troutesRules: {},
\t\t\t\tmodules: ['nitro-cloudflare-dev'],
\t\t\t\tcloudflareDev: { persistDir: '.state' },
\t\t\t},
\t\t}),
\t],
})
`;
  expect(patch(code)).toBe(`import analog from '@analogjs/platform'
import { defineConfig } from 'vite'
import { voidPlugin } from 'void'
import type {} from 'nitro-cloudflare-dev'

export default defineConfig({
\tplugins: [
\t\tvoidPlugin(),
\t\tanalog({
\t\t\tssr: false,
\t\t\tnitro: {
\t\t\t\tpreset: 'cloudflare-module',
\t\t\t\troutesRules: {},
\t\t\t\tmodules: ['void/nitro', 'nitro-cloudflare-dev'],
\t\t\t\tcloudflareDev: { configPath: './.void-wrangler.jsonc', persistDir: '.state' },
\t\t\t},
\t\t}),
\t],
})
`);
});

it('writes the Nitro options as a block of their own into options on one line', () => {
  const block = `nitro: {\n    preset: 'cloudflare-module',\n    ${MODULES},\n    ${PATH},\n  }`;
  const lines = (keys: string) => `${HEAD}\nexport default defineConfig({\n  ${keys}\n});\n`;
  expect(patch(lines('plugins: [analog()],'))).toBe(
    `${HEAD}${PLUGIN}${TYPES}\nexport default defineConfig({\n  plugins: [voidPlugin(), analog({\n    ${block.replaceAll('\n', '\n  ')},\n  })],\n});\n`,
  );
  expect(patch(lines('plugins: [analog({ ssr: false })],'))).toContain(
    `  plugins: [voidPlugin(), analog({ ${block}, ssr: false })],\n`,
  );
  expect(patch(lines('plugins: [\n    analog({\n      ssr: false,\n    }),\n  ],'))).toContain(
    `    analog({\n      ${block.replaceAll('\n', '\n    ')},\n      ssr: false,\n    }),\n`,
  );
});

it('indents the Nitro options as the config indents its keys', () => {
  const code = `${HEAD}\nexport default defineConfig({\n\tplugins: [\n\t\tanalog(),\n\t],\n});\n`;
  expect(patch(code)).toContain(
    "\t\tanalog({\n\t\t\tnitro: {\n\t\t\t\tpreset: 'cloudflare-module',\n",
  );
});

it('adds no type import to a JavaScript config, and none to a config that has it', () => {
  expect(patch(config('analog()'), 'vite.config.mjs')).toBe(
    patch(config('analog()'))?.replace(TYPES, ''),
  );
  const typed = patch(config(`analog({ nitro: { ${MODULES} } })`, '', TYPES)) ?? '';
  expect(typed.match(/nitro-cloudflare-dev';/g)).toHaveLength(1);
  expect(typed).toContain(PATH);
});

it.each([
  [
    'the preset in the spelling of the Nitro docs',
    "analog({ nitro: { preset: 'cloudflare_module' } })",
  ],
  ['empty options', 'analog({})'],
  ['empty Nitro options', 'analog({ nitro: {} })'],
  [
    'empty dev options and an empty module list',
    'analog({ nitro: { modules: [], cloudflareDev: {} } })',
  ],
  ['a module list without the modules', "analog({ nitro: { modules: ['a'] } })"],
  ['a module list with void/nitro', "analog({ nitro: { modules: ['void/nitro'] } })"],
  ['a plugin list with voidPlugin()', 'voidPlugin(), analog()'],
  ['bundler options for the server', 'analog({ nitro: { rollupConfig: { plugins: [] } } })'],
  ['locales without a loader', "analog({ i18n: { locales: ['en', 'fr'] } })"],
  [
    'a loader for locales without workers',
    "analog({ i18n: { locales: ['en', 'fr'], loader: './src/i18n.ts', workers: false } })",
  ],
])('completes %s into a config that needs no further edit', (_, plugins) => {
  const before = plugins.includes('voidPlugin') ? PLUGIN : '';
  const patched = patch(config(plugins, '', before)) ?? '';
  for (const entry of [
    /preset: 'cloudflare[-_]module'/,
    /'nitro-cloudflare-dev'[,\]]/,
    /'void\/nitro'[,\]]/,
    "cloudflareDev: { configPath: './.void-wrangler.jsonc' }",
    /plugins: \[voidPlugin\(\), /,
    PLUGIN + TYPES,
  ]) {
    expect(patched).toMatch(entry);
  }
  expect(patch(patched)).toBe(patched);
});

it('leaves the config of the guide as it is', () => {
  expect(patch(ANALOG_CONFIG)).toBe(ANALOG_CONFIG);
});

it.each([
  ['the helper of Vite+', config('analog()').replace("'vite'", "'vite-plus'")],
  ['the helper of Vitest', config('analog()').replace("'vite'", "'vitest/config'")],
  [
    'an async function',
    config('analog()').replace('({ plugins', '(async () => ({ plugins').replace(' });', ' }));'),
  ],
  ['a type cast on the plugin', config('analog() as Plugin')],
  ['a type cast on voidPlugin()', config('voidPlugin() as Plugin, analog()', '', PLUGIN)],
  [
    'the import of the helper past a type-only import of it',
    config('analog()').replace('{ defineConfig', '{ type defineConfig as Define, defineConfig'),
  ],
  [
    'the import of analog() past a type-only import of it',
    `import type Analog from '@analogjs/platform';\n${config('analog()')}`,
  ],
])('reads %s', (_, code) => {
  expect(patch(code)).toContain("preset: 'cloudflare-module'");
});

it.each([
  ['a helper of another module', config('analog()').replace("'vite'", "'./preset'")],
  [
    'another call around the config',
    config('analog()').replace('default defineConfig', 'default wrap'),
  ],
  ['a config without a helper', config('analog()').replace('defineConfig(', '(')],
  [
    'a config in a variable',
    `${HEAD}const config = defineConfig({ plugins: [analog()] });\nexport default config;\n`,
  ],
  [
    'a function with statements',
    `${HEAD}export default defineConfig(() => {\n  return { plugins: [analog()] };\n});\n`,
  ],
  ['a syntax error', `${config('analog()')}return;\n`],
  ['no plugin list', `${HEAD}export default defineConfig({});\n`],
  ['a spread', config('analog()', '...shared', 'const shared = {};\n')],
  ['a computed key', config('analog()', "['base']: '/'")],
  ['a root of its own', config('analog()', 'root: __dirname')],
  ['a plugin list in a variable', config('analog()').replace('[analog()]', 'list')],
  ['no analog()', config('')],
  ['analog() in a spread', config('...analog()')],
  ['analog() under a condition', config('process.env.SSR && analog()')],
  [
    'analog() under another name of the module',
    config('analog()').replace('analog from', '{ analog } from'),
  ],
  ['two analog() calls', config('analog(), analog()')],
  ['options in a variable', config('analog(options)', '', 'const options = {};\n')],
  ['a spread in the options', config('analog({ ...{} })')],
  ['a static site', config('analog({ static: true })')],
  ['a workspace root of its own', config("analog({ workspaceRoot: '../..' })")],
  ['Nitro options in a variable', config('analog({ nitro })', '', 'const nitro = {};\n')],
  ['a static site for Nitro', config('analog({ nitro: { static: true } })')],
  ['a root for Nitro', config("analog({ nitro: { rootDir: './backend' } })")],
  ['another output folder', config("analog({ nitro: { output: { dir: './out' } } })")],
  ['another server entry', config("analog({ nitro: { entry: './server.ts' } })")],
  ['a Nitro config to extend', config("analog({ nitro: { extends: './base' } })")],
  [
    'another file name for the server entry',
    config("analog({ nitro: { rollupConfig: { output: { entryFileNames: 'worker.mjs' } } } })"),
  ],
  [
    'another input for the bundler',
    config("analog({ nitro: { rollupConfig: { input: './server.ts' } } })"),
  ],
  [
    'bundler options in a variable',
    config('analog({ nitro: { rollupConfig } })', '', 'const rollupConfig = {};\n'),
  ],
  ['locale workers', config("analog({ i18n: { locales: ['en', 'fr'], workers: true } })")],
  [
    'a loader, which turns on locale workers',
    config("analog({ i18n: { locales: ['en', 'fr'], loader: './src/i18n.ts' } })"),
  ],
  [
    'locale workers from the environment',
    config('analog({ i18n: { workers: process.env.WORKERS !== undefined } })'),
  ],
  ['locale options in a variable', config('analog({ i18n })', '', 'const i18n = {};\n')],
  ['another preset', config("analog({ nitro: { preset: 'vercel' } })")],
  ['a preset from the environment', config('analog({ nitro: { preset: process.env.PRESET } })')],
  [
    'a module list in a variable',
    config('analog({ nitro: { modules } })', '', 'const modules = [];\n'),
  ],
  [
    'void/nitro in a spread',
    config('analog({ nitro: { modules: [...shared] } })', '', "const shared = ['void/nitro'];\n"),
  ],
  [
    'nitro-cloudflare-dev as a function',
    config(
      'analog({ nitro: { modules: [dev] } })',
      '',
      "import dev from 'nitro-cloudflare-dev';\n",
    ),
  ],
  [
    'dev options in a variable',
    config('analog({ nitro: { cloudflareDev } })', '', 'const cloudflareDev = {};\n'),
  ],
  [
    'another Wrangler file',
    config("analog({ nitro: { cloudflareDev: { configPath: './wrangler.jsonc' } } })"),
  ],
  ['a conditional voidPlugin()', config('dev && voidPlugin(), analog()', '', PLUGIN)],
  ['a dynamic import of void', config('analog()', '', "const loaded = await import('void');\n")],
  ['a name voidPlugin in use', config('analog()', '', 'const voidPlugin = 1;\n')],
])('returns undefined for %s', (_, code) => {
  expect(patch(code)).toBeUndefined();
});
