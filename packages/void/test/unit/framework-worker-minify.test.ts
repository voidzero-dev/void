import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBuilder } from 'vite';
import type { InlineConfig } from 'vite';
import { expect, it, onTestFinished, vi } from 'vite-plus/test';
import { voidPlugin } from '../../src/index.ts';

vi.mock('../../src/plugin-cloudflare.ts', () => import('../helpers/cloudflare-vite-plugin.ts'));

const keepNames = { function: true, class: true };
const keepBothNames = { compress: { keepNames }, mangle: { keepNames } };

const workers = [
  { framework: 'react-router', environment: 'ssr' },
  { framework: 'vinext', environment: 'ssr' },
  { framework: 'vinext', environment: 'rsc' },
];

async function buildServer(
  config: InlineConfig,
  { framework = 'react-router', environment = 'ssr' } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'void-framework-minify-'));
  onTestFinished(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });
  const dependencies =
    framework === 'react-router' ? { '@react-router/dev': '*' } : { vinext: '*' };
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module', dependencies }));
  const input = join(root, 'entry.ts');
  await writeFile(
    input,
    `class ReadableError extends Error {}
function makeReadableError() { return new ReadableError("probe"); }
export function probe() { return [makeReadableError().constructor.name, makeReadableError.name]; }`,
  );
  if (framework === 'vinext') {
    await mkdir(join(root, 'app'));
  }
  const outputMinifiers: Array<unknown> = [];
  const chunks: Array<string> = [];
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
      config.plugins,
      {
        name: 'test:framework-worker-minify',
        configResolved(resolved) {
          resolved.environments[environment].build.rolldownOptions.input = input;
        },
        generateBundle(output, bundle) {
          outputMinifiers.push(output.minify);
          for (const file of Object.values(bundle)) {
            if (file.type === 'chunk') {
              chunks.push(file.code);
            }
          }
        },
      },
    ],
  });
  const server = builder.environments[environment];
  await builder.build(server);
  return { minify: server.config.build.minify, outputMinifiers, code: chunks.join('\n') };
}

it.each(workers)('preserves names by default in $framework $environment', async (worker) => {
  const result = await buildServer({}, worker);
  expect(result.minify).toBe('oxc');
  expect(result.outputMinifiers).toMatchObject([keepBothNames]);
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

it('uses standard Oxc name mangling when only SSR selects esbuild', async () => {
  const result = await buildServer({
    environments: { ssr: { build: { minify: 'esbuild' } } },
  });
  const keepNames = { function: false, class: false };
  expect(result.minify).toBe('oxc');
  expect(result.outputMinifiers).toMatchObject([
    { compress: { keepNames }, mangle: { keepNames } },
  ]);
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

it('runs a singleton app output hook at each config level', async () => {
  const rootHook = vi.fn();
  const environmentHook = vi.fn();
  await buildServer({
    build: {
      rolldownOptions: { plugins: { name: 'test:root-output-hook', outputOptions: rootHook } },
    },
  });
  await buildServer({
    environments: {
      ssr: {
        build: {
          rolldownOptions: {
            plugins: { name: 'test:environment-output-hook', outputOptions: environmentHook },
          },
        },
      },
    },
  });
  expect([rootHook.mock.calls.length, environmentHook.mock.calls.length]).toEqual([1, 1]);
});

it('emits unminified code without name helpers when a post hook disables minification', async () => {
  const result = await buildServer({
    build: {
      rolldownOptions: {
        plugins: [
          {
            name: 'test:disable-minify',
            outputOptions: {
              order: 'post',
              handler: (output) => ({ ...output, minify: false }),
            },
          },
        ],
      },
    },
  });
  expect(result.outputMinifiers).toEqual([false]);
  expect(result.code).toContain('function makeReadableError()');
  expect(result.code).not.toContain('__name');
});

it('keeps names in the default output of a mixed output array', async () => {
  const result = await buildServer({
    build: { rolldownOptions: { output: [{ minify: false }, {}] } },
  });
  expect(result.outputMinifiers).toMatchObject([false, keepBothNames]);
});

it('uses standard minification for an explicit output minify true', async () => {
  const result = await buildServer({
    build: { rolldownOptions: { output: { minify: true } } },
  });
  expect(result.code).not.toContain('ReadableError');
});

it('honors keepNames false from a late Vite output hook', async () => {
  const result = await buildServer({
    plugins: [
      {
        name: 'test:late-keep-names',
        enforce: 'post',
        outputOptions: {
          order: 'post',
          handler(output) {
            return { ...output, keepNames: false };
          },
        },
      },
    ],
  });
  expect(result.code).not.toContain('ReadableError');
});
