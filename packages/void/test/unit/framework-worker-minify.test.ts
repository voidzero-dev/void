import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBuilder } from 'vite';
import type { InlineConfig } from 'vite';
import { expect, it, onTestFinished, vi } from 'vite-plus/test';
import { voidPlugin } from '../../src/index.ts';

vi.mock('../../src/plugin-cloudflare.ts', () => import('../helpers/cloudflare-vite-plugin.ts'));

const workers = [
  { framework: 'react-router', environment: 'ssr' },
  { framework: 'vinext', environment: 'ssr' },
  { framework: 'vinext', environment: 'rsc' },
];

async function buildServer(
  config: InlineConfig,
  { framework = 'react-router', environment = 'ssr' } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'void-framework-minify-'));
  onTestFinished(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });
  const dependencies =
    framework === 'react-router' ? { '@react-router/dev': '*' } : { vinext: '*' };
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', dependencies }));
  const input = join(root, 'entry.ts');
  writeFileSync(input, 'export function probe() { return new Error("probe"); }');
  if (framework === 'vinext') {
    mkdirSync(join(root, 'app'));
  }
  const outputMinifiers: Array<unknown> = [];
  // Only Void's plugin factory needs the fixture cwd. esbuild keeps its initial cwd for the service process.
  const cwd = vi.spyOn(process, 'cwd').mockReturnValueOnce(root);
  const plugins = voidPlugin();
  cwd.mockRestore();
  const builder = await createBuilder({
    root,
    configFile: false,
    logLevel: 'silent',
    build: { ...config.build, write: false },
    environments: {
      ...config.environments,
      [environment]: {
        build: { ssr: input, ...config.environments?.[environment]?.build },
      },
    },
    plugins: [
      ...plugins,
      {
        name: 'test:framework-worker-minify',
        configResolved(resolved) {
          resolved.environments[environment].build.rolldownOptions.input = input;
        },
        generateBundle(output) {
          outputMinifiers.push(output.minify);
        },
      },
    ],
  });
  const server = builder.environments[environment];
  await builder.build(server);
  return { minify: server.config.build.minify, outputMinifiers };
}

it.each(workers)('defaults $framework $environment to Oxc', async (worker) => {
  expect((await buildServer({}, worker)).minify).toBe('oxc');
});

it.each(workers)('honors root build.minify false for $framework $environment', async (worker) => {
  const result = await buildServer({ build: { minify: false } }, worker);
  expect(result.minify).toBe(false);
  expect(result.outputMinifiers).toEqual(['dce-only']);
});

it.each(workers)(
  'honors environment build.minify false for $framework $environment',
  async (worker) => {
    const config = { environments: { [worker.environment]: { build: { minify: false } } } };
    const result = await buildServer(config, worker);
    expect(result.minify).toBe(false);
    expect(result.outputMinifiers).toEqual(['dce-only']);
  },
);

it('uses Oxc for an RSC-only esbuild request even if root minification is disabled', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const result = await buildServer(
    {
      build: { minify: false },
      environments: { rsc: { build: { minify: 'esbuild' } } },
    },
    { framework: 'vinext', environment: 'rsc' },
  );
  expect(result.minify).toBe('oxc');
  expect(log).toHaveBeenCalledWith(expect.stringContaining('Using Oxc'));
});

it('uses esbuild when it is selected at the root and in the server environment', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const result = await buildServer({
    build: { minify: 'esbuild', target: 'es2022' },
    environments: { ssr: { build: { minify: 'esbuild' } } },
  });
  expect(result.minify).toBe('esbuild');
  expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Using Oxc'));
});

it.each([true, 'oxc'] as const)(
  'honors explicit build.minify %s at both levels',
  async (minify) => {
    const build = { minify };
    expect((await buildServer({ build })).minify).toBe('oxc');
    expect((await buildServer({ environments: { ssr: { build } } })).minify).toBe('oxc');
  },
);

it('honors explicit output minifier options at both levels', async () => {
  const build = {
    rolldownOptions: { output: { minify: { compress: false, mangle: false } } },
  };
  expect((await buildServer({ build })).outputMinifiers).toEqual([{}]);
  expect((await buildServer({ environments: { ssr: { build } } })).outputMinifiers).toEqual([{}]);
});
