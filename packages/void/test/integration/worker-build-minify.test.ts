import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createBuilder } from 'vite';
import type { InlineConfig, Plugin } from 'vite';
import { afterEach, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { voidPlugin } from '../../src/index.ts';
import { DEFAULT_WORKER_ENVIRONMENT_NAME as worker } from '../../src/plugin-worker-environment.ts';
import { collectPrerenderWorkerModules } from '../../src/prerender.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

async function createWorker({ plugins, ...config }: InlineConfig = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'void-worker-minify-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  mkdirSync(join(root, 'routes', 'api'), { recursive: true });
  writeFileSync(
    join(root, 'routes', 'api', 'minify.ts'),
    `/*! @license fixture-license */
/** fixture jsdoc */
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

  const outputs: Array<{ minify: unknown; comments: unknown }> = [];
  // Listed after Void with enforce: 'post', so it sees the options Rolldown gets.
  const probe: Plugin = {
    name: 'test:worker-output-minify',
    enforce: 'post',
    outputOptions: {
      order: 'post',
      handler(options) {
        if (this.environment.name === worker) {
          outputs.push({ minify: options.minify, comments: options.comments });
        }
      },
    },
  };
  const builder = await createBuilder(
    {
      root,
      configFile: false,
      logLevel: 'silent',
      ...config,
      plugins: [voidPlugin(), plugins, probe],
    },
    null,
  );
  return { builder, output: join(root, 'dist', 'ssr'), outputs };
}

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
    const routeChunk = modules
      .map(({ contents }) => contents)
      .find(
        (code): code is string => typeof code === 'string' && code.includes('worker fixture error'),
      );
    expect(
      routeChunk?.split('\n').filter((line) => line.trim() && !line.startsWith('//#')),
    ).toHaveLength(1);
    const code = modules.map(({ contents }) => String(contents)).join('\n');
    expect(code).not.toContain('fixture-license');
    expect(code).not.toContain('fixture jsdoc');
  } finally {
    await miniflare.dispose();
  }
});

it.each<{
  setting: string;
  config: InlineConfig;
  minifiers: Array<unknown>;
  comments?: { legal: boolean; jsdoc: boolean } | boolean;
}>([
  { setting: 'root build.minify', config: { build: { minify: false } }, minifiers: ['dce-only'] },
  {
    setting: 'Worker build.minify',
    config: { environments: { [worker]: { build: { minify: true } } } },
    minifiers: [true],
  },
  {
    setting: 'a later hook setting build.minify to false',
    config: {
      plugins: [
        {
          name: 'test:later-minify-override',
          configEnvironment: {
            order: 'post',
            handler(name) {
              if (name === worker) {
                return { build: { minify: false } };
              }
            },
          },
        },
      ],
    },
    minifiers: ['dce-only'],
  },
  {
    setting: 'a post hook after Void setting output.minify to false',
    config: {
      plugins: [
        {
          name: 'test:post-hook-after-void',
          enforce: 'post',
          configEnvironment: {
            order: 'post',
            handler(name) {
              if (name === worker) {
                return { build: { rolldownOptions: { output: { minify: false } } } };
              }
            },
          },
        },
      ],
    },
    minifiers: [false],
    comments: { legal: true, jsdoc: true },
  },
  {
    setting: 'a post hook after Void setting build.minify to true',
    config: {
      plugins: [
        {
          name: 'test:post-hook-after-void',
          enforce: 'post',
          configEnvironment: {
            order: 'post',
            handler(name) {
              if (name === worker) {
                return { build: { minify: true } };
              }
            },
          },
        },
      ],
    },
    minifiers: [true],
    comments: { legal: false, jsdoc: false },
  },
  {
    setting: 'an outputOptions hook setting minify and comments',
    config: {
      plugins: [
        {
          name: 'test:output-options-override',
          outputOptions(options) {
            return { ...options, minify: false, comments: true };
          },
        },
      ],
    },
    minifiers: [false],
    comments: true,
  },
  {
    setting: 'output.comments with the default minifier',
    config: { build: { rolldownOptions: { output: { comments: { legal: true } } } } },
    minifiers: [
      {
        compress: { keepNames: { function: true, class: true } },
        mangle: { keepNames: { function: true, class: true } },
      },
    ],
    comments: { legal: true, jsdoc: false },
  },
  {
    setting: 'an outputOptions hook keeping legal comments',
    config: {
      plugins: [
        {
          name: 'test:keep-legal',
          outputOptions(options) {
            const comments = typeof options.comments === 'object' ? options.comments : {};
            return { ...options, comments: { ...comments, legal: true } };
          },
        },
      ],
    },
    minifiers: [
      {
        compress: { keepNames: { function: true, class: true } },
        mangle: { keepNames: { function: true, class: true } },
      },
    ],
    comments: { legal: true, jsdoc: true },
  },
  {
    setting: 'a post outputOptions hook setting minify to false',
    config: {
      plugins: [
        {
          name: 'test:post-output-minify',
          outputOptions: {
            order: 'post',
            handler(options) {
              return { ...options, minify: false };
            },
          },
        },
      ],
    },
    minifiers: [false],
    comments: { legal: true, jsdoc: true },
  },
  {
    setting: 'an output array without a minifier',
    config: { build: { rolldownOptions: { output: [{}, { comments: true }] } } },
    minifiers: ['dce-only', 'dce-only'],
  },
  {
    setting: 'aliased output.minify',
    config: { build: { rollupOptions: { output: { minify: true } } } },
    minifiers: [true],
    comments: { legal: true, jsdoc: true },
  },
  {
    setting: 'Worker output.minify false and its comments',
    config: {
      environments: { [worker]: { build: { rolldownOptions: { output: { minify: false } } } } },
    },
    minifiers: [false],
    comments: { legal: true, jsdoc: true },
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
])('honors $setting', async ({ config, minifiers, comments }) => {
  const { builder, outputs } = await createWorker({
    ...config,
    build: { ...config.build, write: false },
  });
  await builder.build(builder.environments[worker]);
  expect(outputs.map(({ minify }) => minify)).toEqual(minifiers);
  if (typeof comments === 'boolean') {
    expect(outputs[0]?.comments).toBe(comments);
  } else if (comments) {
    expect(outputs[0]?.comments).toMatchObject(comments);
  }
});
