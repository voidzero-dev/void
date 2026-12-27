import { expect, it } from 'vite-plus/test';
import { nuxtConfig, patchNuxtConfig } from '../../src/cli/nuxt-config-patch.ts';

const NUXT_CONFIG = nuxtConfig('db/schema');

const PLUGIN = "import { voidPlugin } from 'void'\n";
const NITRO = `nitro: {
    preset: 'cloudflare-module',
    modules: ['void/nitro'],
    cloudflare: { dev: { configPath: './.void-wrangler.jsonc' } },
  }`;

function patch(code: string): string | undefined {
  return patchNuxtConfig('nuxt.config.ts', code)?.code;
}

/** A config with these keys, after the statements in `before`. */
function config(keys: string, before = ''): string {
  return `${before}export default defineNuxtConfig({ ${keys} })\n`;
}

it('sets up the config of a new Nuxt app', () => {
  const code = `// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  compatibilityDate: '2025-07-15',
  devtools: { enabled: true }
})
`;
  expect(patch(code)).toBe(`${PLUGIN}
// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  ${NITRO},
  vite: { plugins: [voidPlugin()] },
  compatibilityDate: '2025-07-15',
  devtools: { enabled: true }
})
`);
});

it('adds the entries that a config lacks, in its layout and with its semicolons', () => {
  const code = `import tailwindcss from '@tailwindcss/vite';

export default defineNuxtConfig({
\tnitro: {
\t\tprerender: { routes: ['/'] },
\t\tcloudflare: { nodeCompat: true },
\t},
\tvite: {
\t\tplugins: [tailwindcss()],
\t},
});
`;
  expect(patch(code)).toBe(`import tailwindcss from '@tailwindcss/vite';
import { voidPlugin } from 'void';

export default defineNuxtConfig({
\tnitro: {
\t\tpreset: 'cloudflare-module',
\t\tmodules: ['void/nitro'],
\t\tprerender: { routes: ['/'] },
\t\tcloudflare: { dev: { configPath: './.void-wrangler.jsonc' }, nodeCompat: true },
\t},
\tvite: {
\t\tplugins: [voidPlugin(), tailwindcss()],
\t},
});
`);
});

it('writes the setup into an empty config, and leaves the config of the manual step as it is', () => {
  expect(patch(config(''))).toBe(
    `${PLUGIN}\nexport default defineNuxtConfig({\n  ${NITRO},\n  vite: { plugins: [voidPlugin()] },\n})\n`,
  );
  expect(patch(NUXT_CONFIG)).toBe(NUXT_CONFIG);
  expect(patch('export default defineNuxtConfig({});\n')).toContain(PLUGIN.replace('\n', ';\n'));
});

it.each([
  ['a config without aliases', config(''), false],
  ['a comment that names the alias', config('', '// TODO: add @schema\n'), false],
  ['an alias of another name', config("alias: { '@schema-utils': '/helpers' }"), false],
  ['the alias', NUXT_CONFIG, true],
  // Init cannot read these, so it does not tell the app to add one.
  ['aliases in a variable', config('alias', 'const alias = {}\n'), true],
])('reads whether the config has the `@schema` alias from %s', (_, code, alias) => {
  expect(patchNuxtConfig('nuxt.config.ts', code)?.schemaAlias).toBe(alias);
});

it('indents the Nitro options as the config indents its keys', () => {
  expect(patch('export default defineNuxtConfig({\n\tssr: false,\n})\n')).toContain(
    "\n\tnitro: {\n\t\tpreset: 'cloudflare-module',\n",
  );
});

it.each([
  ['the preset in the spelling of the Nitro docs', "nitro: { preset: 'cloudflare_module' }"],
  ['empty Nitro and Vite options', 'nitro: {}, vite: {}'],
  ['Cloudflare options without the dev ones', 'nitro: { cloudflare: { nodeCompat: true } }'],
  ['bundler options for the server', 'nitro: { rollupConfig: { plugins: [] } }'],
  [
    'empty dev options and lists',
    'nitro: { modules: [], cloudflare: { dev: {} } }, vite: { plugins: [] }',
  ],
  [
    'a module list, and dates that turn the bindings on',
    "nitro: { modules: ['a'], compatibilityDate: '2025-07-15' }, compatibilityDate: 'latest'",
  ],
])('completes %s into a config that needs no further edit', (_, keys) => {
  const patched = patch(config(keys)) ?? '';
  for (const entry of [
    /preset: 'cloudflare[-_]module'/,
    "'void/nitro'",
    'plugins: [voidPlugin()]',
  ]) {
    expect(patched).toMatch(entry);
  }
  expect(patched).toContain("cloudflare: { dev: { configPath: './.void-wrangler.jsonc' }");
  expect(patch(patched)).toBe(patched);
});

it('reads the helper that a file imports from Nuxt, and a voidPlugin() under a type cast', () => {
  const helper = "import { defineNuxtConfig } from 'nuxt/config'\n";
  expect(patch(helper + config(''))).toContain('vite: { plugins: [voidPlugin()] }');
  const cast = NUXT_CONFIG.replace('voidPlugin()]', 'voidPlugin() as PluginOption]');
  expect(patch(cast)).toBe(cast);
});

it.each([
  ['a helper of another module', config('', "import { defineNuxtConfig } from './preset'\n")],
  ['a helper of the file', config('', 'const defineNuxtConfig = (options) => options\n')],
  [
    'another call around the config',
    config('').replace('default defineNuxtConfig', 'default wrap'),
  ],
  ['a config in a variable', 'const config = defineNuxtConfig({})\nexport default config\n'],
  ['a spread', config('...shared', 'const shared = {}\n')],
  ['an override for one environment', config("$production: { nitro: { preset: 'node-server' } }")],
  ['a root of its own', config("rootDir: './site'")],
  ['a workspace root of its own', config("workspaceDir: '../workspace'")],
  ['a layer', config("extends: ['./base']")],
  ['a layer under its older name', config("theme: './base'")],
  ['another server builder', config("server: { builder: '@nuxt/nitro-v3-server' }")],
  ['another bundler than Vite', config("builder: 'webpack'")],
  ['an internal option', config('_nitroMajor: 3')],
  ['a root for Vite', config("vite: { root: 'site' }")],
  ['an older compatibility date', config("compatibilityDate: '2025-07-14'")],
  // Nuxt reads it as 2025-07-01, and as text it sorts after the date that the bindings need.
  ['an older compatibility date without padding', config("compatibilityDate: '2025-7-1'")],
  [
    'a compatibility date for each provider',
    config("compatibilityDate: { default: '2026-01-01' }"),
  ],
  ['an older compatibility date for Nitro', config("nitro: { compatibilityDate: '2025-07-14' }")],
  ['a static site', config('nitro: { static: true }')],
  ['a root for Nitro', config("nitro: { rootDir: './backend' }")],
  ['another output folder', config("nitro: { output: { dir: './dist' } }")],
  ['no public files', config('nitro: { noPublicDir: true }')],
  ['another server entry', config("nitro: { entry: './server.ts' }")],
  ['a Nitro config to extend', config("nitro: { extends: './base' }")],
  [
    'another file name for the server entry',
    config("nitro: { rollupConfig: { output: { entryFileNames: 'worker.mjs' } } }"),
  ],
  ['another input for the bundler', config("nitro: { rollupConfig: { input: './server.ts' } }")],
  ['bundler options in a variable', config('nitro: { rollupConfig }', 'const rollupConfig = {}\n')],
  ['Nitro options in a variable', config('nitro', 'const nitro = {}\n')],
  ['Cloudflare options in a variable', config('nitro: { cloudflare }', 'const cloudflare = {}\n')],
  ['dev options in a variable', config('nitro: { cloudflare: { dev } }', 'const dev = {}\n')],
  ['another preset', config("nitro: { preset: 'cloudflare-pages' }")],
  ['a preset from the environment', config('nitro: { preset: process.env.PRESET }')],
  ['a module list in a variable', config('nitro: { modules }', 'const modules = []\n')],
  [
    'void/nitro in a spread',
    config('nitro: { modules: [...shared] }', "const shared = ['void/nitro']\n"),
  ],
  [
    'another Wrangler file',
    config("nitro: { cloudflare: { dev: { configPath: './wrangler.jsonc' } } }"),
  ],
  ['the options of nitro-cloudflare-dev', config('nitro: { cloudflareDev: {} }')],
  ['the module nitro-cloudflare-dev', config("nitro: { modules: ['nitro-cloudflare-dev'] }")],
  ['a Vite config in a variable', config('vite: shared', 'const shared = {}\n')],
  ['a plugin list in a variable', config('vite: { plugins }', 'const plugins = []\n')],
  ['a conditional voidPlugin()', config('vite: { plugins: [dev && voidPlugin()] }', PLUGIN)],
  ['a dynamic import of void', config('', "const loaded = await import('void')\n")],
  ['a name voidPlugin in use', config('', 'const voidPlugin = 1\n')],
])('returns undefined for %s', (_, code) => {
  expect(patch(code)).toBeUndefined();
});
