import { expect, it } from 'vite-plus/test';
import { ASTRO_CONFIG, patchAstroConfig } from '../../src/cli/astro-config-patch.ts';

const HELPER = "import { defineConfig } from 'astro/config';\n";
const ADAPTER = "import cloudflare from '@astrojs/cloudflare';\n";
const PLUGIN = "import { voidPlugin } from 'void';\n";

function patch(code: string): string | undefined {
  return patchAstroConfig('astro.config.mjs', code);
}

/** A config with these keys after the statements in `before`, and the adapter's import if it calls the adapter. */
function config(keys: string, before = ''): string {
  const adapter = /cloudflare\(/.test(keys + before) ? ADAPTER : '';
  return `${adapter}${HELPER}${before}export default defineConfig({ ${keys} });\n`;
}

it('adds the adapter and voidPlugin() to the config of a new Astro app', () => {
  const code = `// @ts-check\n${HELPER}\n// https://astro.build/config\nexport default defineConfig({});\n`;
  expect(patch(code)).toBe(`// @ts-check
import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import { voidPlugin } from 'void';

// https://astro.build/config
export default defineConfig({
  adapter: cloudflare({ configPath: './.void-wrangler.jsonc' }),
  vite: { plugins: [voidPlugin()] },
});
`);
});

it('adds the entries that a config lacks, in its layout', () => {
  const code = `import icons from 'unplugin-icons';
${HELPER}
export default defineConfig({
\tsite: 'https://example.com',
\tvite: {
\t\tplugins: [icons.vite()],
\t},
});
`;
  expect(patch(code)).toBe(`import icons from 'unplugin-icons';
${HELPER}${ADAPTER}${PLUGIN}
export default defineConfig({
\tadapter: cloudflare({ configPath: './.void-wrangler.jsonc' }),
\tsite: 'https://example.com',
\tvite: {
\t\tplugins: [voidPlugin(), icons.vite()],
\t},
});
`);
});

it.each([
  ['an adapter without options', 'adapter: cloudflare()'],
  ['empty adapter options and plugins', 'adapter: cloudflare({}), vite: { plugins: [] }'],
  ['a Vite config without plugins', 'adapter: cloudflare(), vite: { build: { minify: false } }'],
  ['build options that keep the output', "adapter: cloudflare(), build: { format: 'file' }"],
  ['the default output folder', "adapter: cloudflare(), outDir: 'dist'"],
  ['the default output folder as a path', "adapter: cloudflare(), outDir: './dist'"],
  ['the default output folder with a slash', "adapter: cloudflare(), outDir: './dist/'"],
])('completes %s into a config that needs no further edit', (_, keys) => {
  const patched = patch(config(keys));
  expect(patched).toContain("adapter: cloudflare({ configPath: './.void-wrangler.jsonc' })");
  expect(patched).toContain('plugins: [voidPlugin()]');
  expect(patch(patched ?? '')).toBe(patched);
});

it.each([
  [
    'the adapter',
    `import type Adapter from '@astrojs/cloudflare';\n${config('adapter: cloudflare()')}`,
  ],
  [
    'the helper',
    config('').replace('{ defineConfig', '{ type defineConfig as Define, defineConfig'),
  ],
])('reads the import of %s past a type-only import of it', (_, code) => {
  expect(patchAstroConfig('astro.config.ts', code)).toContain("cloudflare({ configPath: '");
});

it('leaves the config of the guide as it is', () => {
  expect(patch(ASTRO_CONFIG)).toBe(ASTRO_CONFIG);
});

it.each([
  ['a helper of another module', config('').replace('astro/config', './preset.mjs')],
  ['another call around the config', config('').replace('default defineConfig', 'default wrap')],
  ['a config in a variable', `${HELPER}const config = defineConfig({});\nexport default config;`],
  ['a second default export', `${config('')}export default {};\n`],
  ['a spread', config('...shared', 'const shared = {};\n')],
  ['a computed key', config("['site']: 'https://example.com'")],
  ['a __proto__ entry', config('__proto__: shared', 'const shared = {};\n')],
  ['another adapter', config('adapter: node()', "import node from '@astrojs/node';\n")],
  ['an adapter in a variable', config('adapter', 'const adapter = cloudflare();\n')],
  ['an adapter made with new', config('adapter: new cloudflare', ADAPTER)],
  [
    'adapter options in a variable',
    config('adapter: cloudflare(options)', 'const options = {};\n'),
  ],
  ['a spread in the adapter options', config('adapter: cloudflare({ ...{} })')],
  ['another Wrangler file', config("adapter: cloudflare({ configPath: './wrangler.jsonc' })")],
  [
    'the adapter as an integration',
    config('integrations: [cf()]', ADAPTER.replace(' cloudflare ', ' cf ')),
  ],
  ['a root of its own', config("root: './site'")],
  ['a root for Vite', config("vite: { root: 'site' }")],
  ['another output folder', config("outDir: './build'")],
  ['an output folder in the default one', config("outDir: './dist/site'")],
  ['another folder for the server', config("build: { server: './dist/srv' }")],
  ['another folder for the client', config("build: { client: './dist/web' }")],
  ['another file name for the server entry', config("build: { serverEntry: 'worker.mjs' }")],
  ['build options in a variable', config('build', 'const build = {};\n')],
  ['a name cloudflare in use', `${HELPER}const cloudflare = 1;\nexport default defineConfig({});`],
  ['a Vite config in a variable', config('vite: shared', 'const shared = {};\n')],
  ['a plugin list in a variable', config('vite: { plugins }', 'const plugins = [];\n')],
  ['a conditional voidPlugin()', config('vite: { plugins: [dev && voidPlugin()] }', PLUGIN)],
  ['a dynamic import of void', config('', "const loaded = await import('void');\n")],
  ['a name voidPlugin in use', config('', 'const voidPlugin = 1;\n')],
])('returns undefined for %s', (_, code) => {
  expect(patch(code)).toBeUndefined();
});
