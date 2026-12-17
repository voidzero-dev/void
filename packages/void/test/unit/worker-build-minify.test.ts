import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createBuilder } from 'vite';
import type { BuildEnvironmentOptions, InlineConfig, Plugin } from 'vite';
import { expect, it, onTestFinished, vi } from 'vite-plus/test';
import { voidPlugin } from '../../src/index.ts';
import { DEFAULT_WORKER_ENVIRONMENT_NAME as worker } from '../../src/plugin-worker-environment.ts';
import { collectPrerenderWorkerModules } from '../../src/prerender.ts';

const defaultComments = { legal: true, jsdoc: true };

async function createWorkerFixture() {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'void-worker-minify-')));
  onTestFinished(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await mkdir(join(root, 'routes', 'api'), { recursive: true });
  await writeFile(
    join(root, 'routes', 'api', 'minify.ts'),
    `/* @license Worker minify fixture */
const workerFunction = function readableWorkerFunction() { return 'ok'; };
const WorkerError = class ReadableWorkerError extends Error {
  constructor() {
    super('worker fixture error');
    this.name = this.constructor.name;
  }
};
export function GET() {
  const error = new WorkerError();
  return Response.json({ functionName: workerFunction.name, name: error.name });
}
`,
  );
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  vi.stubEnv('CLOUDFLARE_VITE_BUILD', undefined);
  return { root, output: join(root, 'dist', 'ssr') };
}

async function createWorker(
  { plugins, ...config }: InlineConfig = {},
  {
    environment = worker,
    voidConfigSource,
  }: { environment?: string; voidConfigSource?: string } = {},
) {
  const { root, output } = await createWorkerFixture();
  if (voidConfigSource) {
    await writeFile(join(root, 'void.config.ts'), voidConfigSource);
  }
  const outputs: Array<{ minify: unknown; comments: unknown }> = [];
  const probe: Plugin = {
    name: 'test:worker-output-minify',
    outputOptions: {
      order: 'post',
      handler(options) {
        if (this.environment.name === environment) {
          outputs.push({ minify: options.minify, comments: options.comments });
        }
      },
    },
  };
  const voidPlugins = voidPlugin();
  const builder = await createBuilder(
    {
      root,
      configFile: false,
      logLevel: 'silent',
      ...config,
      plugins: [voidPlugins, plugins, probe],
    },
    null,
  );
  return { builder, root, voidPlugins, output, outputs };
}

function findRouteChunk(modules: ReturnType<typeof collectPrerenderWorkerModules>) {
  return modules
    .map(({ contents }) => contents)
    .find(
      (code): code is string => typeof code === 'string' && code.includes('worker fixture error'),
    );
}

function expectMinifiedChunk(code: string | undefined) {
  const lines = code
    ?.split('\n')
    .filter((line) => line.trim() && !line.startsWith('//#') && !line.includes('@license'));
  expect(lines).toHaveLength(1);
}

function laterWorkerBuild(build: BuildEnvironmentOptions): Plugin {
  return {
    name: 'test:later-worker-build',
    configEnvironment: {
      order: 'post',
      handler(name) {
        if (name === worker) {
          return { build };
        }
      },
    },
  };
}

it('keeps the license when a later configEnvironment hook sets output.minify to false', async () => {
  const { builder, output, outputs } = await createWorker({
    plugins: [
      {
        ...laterWorkerBuild({ rolldownOptions: { output: { minify: false } } }),
        enforce: 'post',
      },
    ],
  });
  await builder.buildApp();
  expect(findRouteChunk(collectPrerenderWorkerModules(output, 'index.js'))).toContain(
    '@license Worker minify fixture',
  );
  expect(outputs[0]).toMatchObject({ minify: false, comments: defaultComments });
});

it('keeps the class name after creating another builder with the same Void plugins', async () => {
  const { builder, root, voidPlugins, output } = await createWorker();
  await createBuilder(
    {
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [voidPlugins, laterWorkerBuild({ rolldownOptions: { output: { minify: false } } })],
    },
    null,
  );
  await builder.buildApp();
  const routeChunk = findRouteChunk(collectPrerenderWorkerModules(output, 'index.js'));
  expect(routeChunk).toContain('ReadableWorkerError');
  expectMinifiedChunk(routeChunk);
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it('keeps the class name during concurrent builder config resolution', async ({ signal }) => {
  const { root, output } = await createWorkerFixture();
  const shared = voidPlugin();
  const firstDecision = deferred();
  const secondDecision = deferred();
  const config: InlineConfig = {
    root,
    configFile: false,
    logLevel: 'silent',
    // Resolve one config per builder so the gates can order both Worker decisions.
    builder: { sharedConfigBuild: true },
  };
  const builders = [
    createBuilder(
      {
        ...config,
        plugins: [
          shared,
          {
            name: 'test:first-decision',
            enforce: 'post',
            configEnvironment: {
              order: 'post',
              handler(name) {
                if (name === worker) {
                  firstDecision.resolve();
                }
              },
            },
            configResolved: () => secondDecision.promise,
          },
        ],
      },
      null,
    ),
    createBuilder(
      {
        ...config,
        plugins: [
          shared,
          laterWorkerBuild({ rolldownOptions: { output: { minify: false } } }),
          {
            name: 'test:second-decision',
            config: () => firstDecision.promise,
            configResolved: () => secondDecision.resolve(),
          },
        ],
      },
      null,
    ),
  ];
  let build = Promise.resolve();
  onTestFinished(async () => {
    firstDecision.resolve();
    secondDecision.resolve();
    await Promise.allSettled([...builders, build]);
  });
  const [first] = await Promise.all(builders);
  // Releasing both gates in teardown can resume the test after Vitest times out.
  signal.throwIfAborted();
  build = first.buildApp();
  await build;
  const routeChunk = findRouteChunk(collectPrerenderWorkerModules(output, 'index.js'));
  expect(routeChunk).toContain('ReadableWorkerError');
  expectMinifiedChunk(routeChunk);
});

it('keeps the class name after reloading the Worker config with shared plugins', async () => {
  const { root, output } = await createWorkerFixture();
  const configFile = join(root, 'vite.config.mjs');
  const configKey = 'void-test-worker-build-minify-config';
  await writeFile(configFile, `export default () => globalThis[Symbol.for('${configKey}')]();`);
  let loads = 0;
  vi.stubGlobal(Symbol.for(configKey), () => ({
    builder: { sharedPlugins: true, sharedConfigBuild: false },
    plugins: [
      voidPlugin(),
      ...(loads++ === 0
        ? [laterWorkerBuild({ rolldownOptions: { output: { minify: false } } })]
        : []),
    ],
  }));
  const builder = await createBuilder(
    { root, configFile, configLoader: 'native', logLevel: 'silent' },
    null,
  );
  expect(loads).toBeGreaterThan(1);
  await builder.buildApp();
  const routeChunk = findRouteChunk(collectPrerenderWorkerModules(output, 'index.js'));
  expect(routeChunk).toContain('ReadableWorkerError');
  expectMinifiedChunk(routeChunk);
});

it('ignores the Worker minify flag in the ssr environment', async () => {
  const build = {
    minify: true,
    voidDefaultWorkerMinify: true,
    write: false,
    rolldownOptions: { input: 'routes/api/minify.ts' },
  };
  const { builder, outputs } = await createWorker(
    { environments: { ssr: { build } } },
    { environment: 'ssr' },
  );
  await builder.build(builder.environments.ssr);
  expect(outputs.map(({ minify }) => minify)).toEqual([true]);
});

it('uses dce-only for the Worker with static output even with a copied minify marker', async () => {
  const build = { minify: false as const, voidDefaultWorkerMinify: true };
  const { builder, output, outputs } = await createWorker(
    { environments: { [worker]: { build } } },
    { voidConfigSource: "export default { output: 'static' };" },
  );
  await builder.buildApp();
  expect(outputs.map(({ minify }) => minify)).toEqual(['dce-only']);
  const routeChunk = findRouteChunk(collectPrerenderWorkerModules(output, 'index.js'));
  expect(routeChunk).toContain('@license Worker minify fixture');
  expect(routeChunk).toContain('ReadableWorkerError');
  expect(routeChunk).toContain('readableWorkerFunction');
});

it('shortens the class name when a later hook sets minify to true', async () => {
  const settings: Array<{ setting: string; build: BuildEnvironmentOptions }> = [
    { setting: 'build.minify', build: { minify: true } },
    { setting: 'build.minify oxc', build: { minify: 'oxc' } },
    { setting: 'output.minify', build: { rolldownOptions: { output: { minify: true } } } },
  ];
  for (const { setting, build } of settings) {
    const { builder, output, outputs } = await createWorker({
      plugins: [{ ...laterWorkerBuild(build), enforce: 'post' }],
    });
    await builder.buildApp();
    expect
      .soft(findRouteChunk(collectPrerenderWorkerModules(output, 'index.js')), setting)
      .not.toContain('ReadableWorkerError');
    expect.soft(outputs[0]?.minify, setting).toBe(true);
    if (build.rolldownOptions) {
      expect(outputs[0]?.comments).toMatchObject(defaultComments);
    }
  }
});

it('minifies the native Worker while keeping function and error names', async () => {
  const { builder, output } = await createWorker();
  await builder.buildApp();
  const modules = collectPrerenderWorkerModules(output, 'index.js');
  const miniflare = new Miniflare(
    convertV4MiniflareOptions({
      modulesRoot: output,
      modules,
      compatibilityDate: '2026-02-24',
      compatibilityFlags: ['nodejs_compat'],
    }),
  );
  try {
    const response = await miniflare.dispatchFetch('http://localhost/api/minify');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      functionName: 'readableWorkerFunction',
      name: 'ReadableWorkerError',
    });
    const routeChunk = findRouteChunk(modules);
    expectMinifiedChunk(routeChunk);
    expect(routeChunk).toContain('@license Worker minify fixture');
  } finally {
    await miniflare.dispose();
  }
});

const customMinify = { compress: false, mangle: true };
const keepNames = { function: true, class: true };

it.each<{
  setting: string;
  config: InlineConfig;
  minifiers: Array<unknown>;
  comments?: { legal: boolean; jsdoc: boolean };
}>([
  { setting: 'root build.minify', config: { build: { minify: false } }, minifiers: ['dce-only'] },
  {
    setting: 'Worker build.minify',
    config: { environments: { [worker]: { build: { minify: true } } } },
    minifiers: [true],
  },
  {
    setting: 'a later hook setting build.minify to false',
    config: { plugins: [laterWorkerBuild({ minify: false })] },
    minifiers: ['dce-only'],
    comments: defaultComments,
  },
  {
    setting: 'a later hook that sets build.minify only if unset',
    config: {
      plugins: [
        {
          name: 'test:default-minify-override',
          configEnvironment: {
            order: 'post',
            handler(name, { build }) {
              if (name === worker && build?.minify === undefined) {
                return { build: { minify: true } };
              }
            },
          },
        },
      ],
    },
    minifiers: [true],
  },
  {
    setting: 'aliased output.minify',
    config: { build: { rollupOptions: { output: { minify: true } } } },
    minifiers: [true],
    comments: defaultComments,
  },
  {
    setting: 'Worker output.minify false and its comments',
    config: {
      environments: { [worker]: { build: { rolldownOptions: { output: { minify: false } } } } },
    },
    minifiers: [false],
    comments: defaultComments,
  },
  {
    setting: 'output.keepNames',
    config: { build: { rolldownOptions: { output: { keepNames: false } } } },
    minifiers: [true],
  },
  {
    setting: 'an output array with an explicit minifier',
    config: { build: { rolldownOptions: { output: [{ minify: false }, {}] } } },
    minifiers: [false, 'dce-only'],
  },
  {
    setting: 'a later hook setting aliased output.minify to false',
    config: { plugins: [laterWorkerBuild({ rollupOptions: { output: { minify: false } } })] },
    minifiers: [false],
    comments: defaultComments,
  },
  {
    setting: 'a later hook setting custom minifier options',
    config: {
      plugins: [laterWorkerBuild({ rolldownOptions: { output: { minify: customMinify } } })],
    },
    minifiers: [customMinify],
    comments: defaultComments,
  },
  {
    setting: 'a later hook setting minify on one output',
    config: {
      plugins: [laterWorkerBuild({ rolldownOptions: { output: [{ minify: false }, {}] } })],
    },
    minifiers: [false, 'dce-only'],
    comments: defaultComments,
  },
  {
    setting: 'an output array with mixed keepNames settings',
    config: {
      plugins: [laterWorkerBuild({ rolldownOptions: { output: [{}, { keepNames: false }] } })],
    },
    minifiers: [{ compress: { keepNames }, mangle: { keepNames } }, true],
  },
  {
    setting: 'a configResolved hook setting output.minify to false',
    config: {
      plugins: [
        {
          name: 'test:resolved-minify-off',
          configResolved(config) {
            config.environments[worker].build.rolldownOptions.output = { minify: false };
          },
        },
      ],
    },
    minifiers: [false],
    comments: defaultComments,
  },
  {
    setting: 'a post-enforced configEnvironment hook setting output.minify to dce-only',
    config: {
      plugins: [
        {
          ...laterWorkerBuild({ rolldownOptions: { output: { minify: 'dce-only' } } }),
          enforce: 'post',
        },
      ],
    },
    minifiers: ['dce-only'],
    comments: defaultComments,
  },
  {
    setting: 'an outputOptions hook setting minify to false',
    config: {
      plugins: [
        {
          name: 'test:output-minify-off',
          outputOptions(options) {
            if (this.environment.name === worker) {
              return { ...options, minify: false };
            }
          },
        },
      ],
    },
    minifiers: [false],
    comments: defaultComments,
  },
])('honors $setting', async ({ config, minifiers, comments }) => {
  const { builder, outputs } = await createWorker({
    ...config,
    build: { ...config.build, write: false },
  });
  await builder.build(builder.environments[worker]);
  expect(outputs.map(({ minify }) => minify)).toEqual(minifiers);
  if (comments) {
    for (const output of outputs) {
      expect(output.comments).toMatchObject(comments);
    }
  }
});

it.each<Plugin>([
  laterWorkerBuild({ rolldownOptions: { output: { keepNames: false } } }),
  {
    name: 'test:early-output-keep-names',
    outputOptions: {
      order: 'pre',
      handler(options) {
        if (this.environment.name === worker) {
          return { ...options, keepNames: false };
        }
      },
    },
  },
])('shortens names when $name sets keepNames to false', async (plugin) => {
  const { builder, output, outputs } = await createWorker({ plugins: [plugin] });
  await builder.buildApp();
  expect(outputs[0]?.minify).toBe(true);
  expect(findRouteChunk(collectPrerenderWorkerModules(output, 'index.js'))).not.toContain(
    'ReadableWorkerError',
  );
});
