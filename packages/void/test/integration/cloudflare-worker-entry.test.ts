import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readBuildOutput } from '@cloudflare/build-output-utils';
import { expect, it, onTestFinished } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import { prepareNativeWorkerDeploy } from '../../src/cli/cf-worker-deploy-output.ts';
import { verifyGeneratedDeployConfig } from '../../src/cli/deploy-artifact-validation.ts';
import { prepareCloudflareDeploySource } from '../../src/cli/deploy-cloudflare-preflight.ts';
import { resolveCloudflareStaticPreset } from '../../src/cli/deploy-cloudflare-static.ts';
import { readConfig } from '../../src/config.ts';
import { CLOUDFLARE_DEPLOY_BUILD_ENV } from '../../src/shared/env.ts';

function workerFixture() {
  const fixture = createIsolatedPlayground(
    join(import.meta.dirname, '../../../..'),
    'playground/websockets',
  );
  onTestFinished(() => fixture.cleanup());
  const { root } = fixture;
  for (const name of ['routes', 'pages', 'middleware', 'void.lock.json', 'tsconfig.json']) {
    rmSync(join(root, name), { recursive: true, force: true });
  }
  return root;
}

it('deploys an existing module Worker with its own handlers, bindings and module rules', async () => {
  const root = workerFixture();
  const cloudflare = {
    name: 'module-worker',
    account_id: 'a'.repeat(32),
    main: 'worker.ts',
    compatibility_date: '2026-02-24',
    queues: {
      producers: [{ binding: 'OUT', queue: 'outgoing' }],
    },
    triggers: { crons: ['* * * * *'] },
    r2_buckets: [{ binding: 'ASSETS', bucket_name: 'files' }],
    durable_objects: {
      bindings: [{ name: 'ROOM', class_name: 'Room' }],
      code_update_strategy: { mode: 'deferred', max_delay: 3600 },
    },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['Room'] }],
    version_metadata: { binding: 'VERSION' },
    rules: [
      { type: 'Text', globs: ['**/*.min.css', '**/*.min.js'], fallthrough: true },
      { type: 'Data', globs: ['**/*.min.woff2'], fallthrough: true },
    ],
  };
  writeFileSync(
    join(root, 'void.config.ts'),
    'export default ' + JSON.stringify({ cloudflare, worker: { vars: { MESSAGE: 'hello' } } }),
  );
  writeFileSync(
    join(root, 'vite.config.ts'),
    "import {voidPlugin} from 'void'; export default {plugins:[voidPlugin()]};",
  );
  writeFileSync(join(root, 'style.min.css'), 'body{}');
  const text = 'plain text'.repeat(100_000);
  writeFileSync(join(root, 'hello.min.js'), text);
  mkdirSync(join(root, 'more'));
  writeFileSync(join(root, 'more/FONT.min.woff2'), new Uint8Array([4]));
  writeFileSync(join(root, 'font.min.woff2'), new Uint8Array([0, 255, 1]));
  writeFileSync(
    join(root, 'worker.ts'),
    `
    import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
    import css from './style.min.css';
    import text from './hello.min.js';
    import font from './font.min.woff2';
    import other from './more/FONT.min.woff2';
    export class Room extends DurableObject {}
    export class Greeting extends WorkerEntrypoint { hello() { return text.length } }
    export default {
      async fetch(req,env,ctx) {
        if (new URL(req.url).pathname === '/__void/ready') {
          return Response.json({ ready: true, versionId: env.VERSION.id, owner: 'app' });
        }
        return Response.json([env.MESSAGE, css, await ctx.exports.Greeting.hello(), font instanceof ArrayBuffer, ...new Uint8Array(font), ...new Uint8Array(other), typeof env.ASSETS.get]);
      },
      scheduled() {},
      queue() {}
    };`,
  );
  const config = readConfig(root);
  expect(resolveCloudflareStaticPreset(root, config, {})).toBeNull();
  const source = await prepareCloudflareDeploySource(root, { seedConfig: false }, config);
  expect(source?.expectedCrons).toEqual(cloudflare.triggers.crons);
  execFileSync('vp', ['build'], {
    cwd: root,
    env: { ...process.env, [CLOUDFLARE_DEPLOY_BUILD_ENV]: '1' },
    stdio: 'pipe',
  });
  const emitted = JSON.parse(readFileSync(join(root, 'dist/ssr/wrangler.json'), 'utf8'));
  expect(emitted).toMatchObject({
    r2_buckets: cloudflare.r2_buckets,
    durable_objects: cloudflare.durable_objects,
    migrations: cloudflare.migrations,
    triggers: cloudflare.triggers,
  });
  expect(emitted.queues).toEqual(cloudflare.queues);
  expect(emitted.assets?.binding).toBeUndefined();
  const expected = {
    accountId: cloudflare.account_id,
    workerName: cloudflare.name,
    desired: source?.desired,
    expectedCrons: source?.expectedCrons,
    expectedQueues: source?.expectedQueues,
  };
  expect(verifyGeneratedDeployConfig(root, expected)).toMatchObject({ ok: true });
  expect(
    verifyGeneratedDeployConfig(root, {
      ...expected,
      expectedQueues: { ...cloudflare.queues, consumers: [{ queue: 'incoming' }] },
    }),
  ).toMatchObject({ ok: false, reason: expect.stringContaining('queue') });
  const { output } = await prepareNativeWorkerDeploy(
    root,
    join(root, 'dist/ssr/wrangler.json'),
    cloudflare.account_id,
  );
  onTestFinished(() => output.dispose());
  await output.verifySettings?.();
  const worker = (await readBuildOutput(output.directory)).workers.default;
  const {
    bundleDir,
    config: { manifest },
  } = worker;
  if (!bundleDir || !manifest) {
    throw new Error('Missing Worker bundle');
  }
  const modules = Object.entries(manifest.modules);
  const contents = (type: string) =>
    modules
      .filter(([, file]) => file.type === type)
      .map(([name]) => readFileSync(join(bundleDir, name)));
  expect(
    contents('text')
      .map((bytes) => bytes.toString().length)
      .sort((a, b) => a - b),
  ).toEqual([6, text.length]);
  const names = modules.map(([name]) => name.toLowerCase());
  expect(new Set(names).size).toBe(names.length);
  expect(
    contents('data')
      .map((bytes) => [...bytes])
      .sort((a, b) => a.length - b.length),
  ).toEqual([[4], [0, 255, 1]]);
  expect(readFileSync(join(bundleDir, manifest.mainModule)).length).toBeLessThan(text.length / 10);
  const server = await startServer((port) => spawnFixtureServer(root, 'preview', port), 30_000);
  onTestFinished(() => killChild(server.child));
  expect(await (await fetch(server.base + '/')).json()).toEqual([
    'hello',
    'body{}',
    text.length,
    true,
    0,
    255,
    1,
    4,
    'function',
  ]);
  expect(await (await fetch(server.base + '/__void/ready')).json()).toMatchObject({
    ready: true,
    owner: 'app',
  });
}, 60_000);

function assetFixture(directory = './prebuilt') {
  const root = workerFixture();
  const cloudflare = {
    name: 'prebuilt-worker',
    account_id: 'a'.repeat(32),
    main: 'worker.ts',
    compatibility_date: '2026-02-24',
    assets: {
      directory,
      binding: 'SITE',
      run_worker_first: true,
      html_handling: 'none',
    },
  };
  writeFileSync(join(root, 'void.config.ts'), 'export default ' + JSON.stringify({ cloudflare }));
  writeFileSync(
    join(root, 'vite.config.ts'),
    "import {voidPlugin} from 'void'; export default {plugins:[voidPlugin()]};",
  );
  writeFileSync(
    join(root, 'worker.ts'),
    'export default {fetch(req, env) {return env.SITE.fetch(req)}}',
  );
  const build = () =>
    execFileSync('vp', ['build'], {
      cwd: root,
      env: { ...process.env, [CLOUDFLARE_DEPLOY_BUILD_ENV]: '1' },
      stdio: 'pipe',
    });
  return { root, build, cloudflare };
}

it('stages prebuilt assets for an existing Worker and rejects a missing source', async () => {
  const { root, build, cloudflare } = assetFixture();
  mkdirSync(join(root, 'prebuilt/nested'), { recursive: true });
  writeFileSync(join(root, 'prebuilt/nested/file.txt'), 'prebuilt content');
  build();
  const prepare = () =>
    prepareNativeWorkerDeploy(root, join(root, 'dist/ssr/wrangler.json'), cloudflare.account_id);
  const { output } = await prepare();
  onTestFinished(() => output.dispose());
  if (!output.assetsDirectory) {
    throw new Error('Missing assets');
  }
  expect(readFileSync(join(output.assetsDirectory, 'nested/file.txt'), 'utf8')).toBe(
    'prebuilt content',
  );
  expect(readFileSync(join(root, 'dist/client/nested/file.txt'), 'utf8')).toBe('prebuilt content');
  const built = (await readBuildOutput(root)).workers.default;
  expect(built.config.assets?.runWorkerFirst).toBe(true);
  if (!built.assetsDir) {
    throw new Error('Missing asset directory');
  }
  writeFileSync(join(built.assetsDir, '.DS_Store'), 'ignored');
  rmSync(join(built.assetsDir, 'nested/file.txt'));
  await expect(prepare().then(({ output }) => output.dispose())).rejects.toThrow(/empty/i);
  rmSync(join(root, 'prebuilt/nested/file.txt'));
  expect(build).toThrow(/empty/i);
  rmSync(join(root, 'prebuilt'), { recursive: true });
  expect(build).toThrow(/prebuilt/);
}, 60_000);

it('rejects a public input directory that contains previous Worker output', () => {
  const { root, build } = assetFixture('dist');
  mkdirSync(join(root, 'dist/ssr'), { recursive: true });
  writeFileSync(join(root, 'dist/ssr/index.js'), 'previous build');
  expect(build).toThrow(/overlap/i);
}, 60_000);

it('lets Vite build its client from a clean checkout', () => {
  const { root, build } = assetFixture('dist/client');
  writeFileSync(join(root, 'index.html'), '<main>From Vite</main>');
  build();
  expect(readFileSync(join(root, 'dist/client/index.html'), 'utf8')).toContain('From Vite');
}, 60_000);

it('checks the real path of a prebuilt directory', () => {
  const { root, build } = assetFixture('alias');
  mkdirSync(join(root, 'dist/ssr'), { recursive: true });
  writeFileSync(join(root, 'dist/ssr/index.js'), 'previous build');
  symlinkSync(join(root, 'dist'), join(root, 'alias'), 'junction');
  expect(build).toThrow(/overlap/i);
}, 60_000);

it('keeps the Vite fallback build for a public directory without HTML', () => {
  const { root, build } = assetFixture('dist/client');
  mkdirSync(join(root, 'public'), { recursive: true });
  writeFileSync(join(root, 'public/readme.txt'), 'public file');
  build();
  expect(readFileSync(join(root, 'dist/client/readme.txt'), 'utf8')).toBe('public file');
}, 60_000);

it('rejects a nested link from prebuilt assets to previous Worker output', () => {
  const { root, build } = assetFixture();
  mkdirSync(join(root, 'dist/ssr'), { recursive: true });
  mkdirSync(join(root, 'prebuilt'));
  writeFileSync(join(root, 'dist/ssr/index.js'), 'previous build');
  symlinkSync(join(root, 'dist/ssr'), join(root, 'prebuilt/old'), 'junction');
  expect(build).toThrow(/symlink outside/i);
}, 60_000);
