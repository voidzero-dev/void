import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readBuildOutput } from '@cloudflare/build-output-utils';
import { expect, it, onTestFinished, vi } from 'vite-plus/test';
import { execFileAsync, spawnAsync } from '../../../../test/child-process.ts';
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
import { prepareDeployArtifact } from '../../src/deploy.ts';
import { CLOUDFLARE_DEPLOY_BUILD_ENV } from '../../src/shared/env.ts';

async function workerFixture() {
  const fixture = await createIsolatedPlayground(
    join(import.meta.dirname, '../../../..'),
    'playground/websockets',
  );
  onTestFinished(() => fixture.cleanup());
  const { root } = fixture;
  await Promise.all(
    ['routes', 'pages', 'middleware', 'void.lock.json', 'tsconfig.json'].map(async (name) => {
      await rm(join(root, name), { recursive: true, force: true });
    }),
  );
  return root;
}

it('deploys an existing module Worker with its own handlers, bindings and module rules', async () => {
  const root = await workerFixture();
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
  await writeFile(
    join(root, 'void.config.ts'),
    'export default ' + JSON.stringify({ cloudflare, worker: { vars: { MESSAGE: 'hello' } } }),
  );
  await writeFile(
    join(root, 'vite.config.ts'),
    "import {voidPlugin} from 'void'; export default {plugins:[voidPlugin()]};",
  );
  await writeFile(join(root, 'style.min.css'), 'body{}');
  const text = 'plain text'.repeat(100_000);
  await writeFile(join(root, 'hello.min.js'), text);
  await mkdir(join(root, 'more'));
  await writeFile(join(root, 'more/FONT.min.woff2'), new Uint8Array([4]));
  await writeFile(join(root, 'font.min.woff2'), new Uint8Array([0, 255, 1]));
  await writeFile(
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
  await execFileAsync('vp', ['build'], {
    cwd: root,
    env: { ...process.env, [CLOUDFLARE_DEPLOY_BUILD_ENV]: '1' },
    stdio: 'pipe',
  });
  const emitted = JSON.parse(await readFile(join(root, 'dist/ssr/wrangler.json'), 'utf8'));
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
  const contents = async (type: string) =>
    await Promise.all(
      modules
        .filter(([, file]) => file.type === type)
        .map(async ([name]) => await readFile(join(bundleDir, name))),
    );
  expect(
    (await contents('text')).map((bytes) => bytes.toString().length).sort((a, b) => a - b),
  ).toEqual([6, text.length]);
  const names = modules.map(([name]) => name.toLowerCase());
  expect(new Set(names).size).toBe(names.length);
  expect(
    (await contents('data')).map((bytes) => [...bytes]).sort((a, b) => a.length - b.length),
  ).toEqual([[4], [0, 255, 1]]);
  expect((await readFile(join(bundleDir, manifest.mainModule))).length).toBeLessThan(
    text.length / 10,
  );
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

// `void/_env` needs `node:async_hooks`, which a Worker without a Node.js flag doesn't have.
it.each([
  { flags: ['nodejs_als'], begun: 'a request local', kept: 'kept' },
  { flags: [], begun: expect.stringContaining("needs Void's server runtime") as string },
])(
  'runs the helpers of void in an existing Worker with flags $flags',
  async ({ flags, begun, kept }) => {
    const root = await workerFixture();
    const cloudflare = {
      name: 'module-worker',
      main: 'worker.ts',
      compatibility_date: '2026-02-24',
      compatibility_flags: flags,
      durable_objects: { bindings: [{ name: 'ROOM', class_name: 'Room' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['Room'] }],
    };
    await writeFile(
      join(root, 'void.config.ts'),
      'export default ' + JSON.stringify({ cloudflare }),
    );
    await writeFile(
      join(root, 'vite.config.ts'),
      "import {voidPlugin} from 'void'; export default {plugins:[voidPlugin()]};",
    );
    await writeFile(
      join(root, 'worker.ts'),
      `import { DurableObject } from 'cloudflare:workers';
import { beginRequest, requestLocal, waitUntil } from 'void';
const greeting = requestLocal(() => 'a request local');
export class Room extends DurableObject {
  begin() {
    try { return beginRequest(() => greeting.get()); } catch (error) { return error.message; }
  }
  keep() { waitUntil(scheduler.wait(20).then(() => this.ctx.storage.put('work', 'kept'))); }
  kept() { return this.ctx.storage.get('work'); }
}
export default {
  async fetch(request, env) {
    const room = env.ROOM.get(env.ROOM.idFromName('a'));
    return Response.json((await room[new URL(request.url).pathname.slice(1)]()) ?? null);
  },
};`,
    );
    await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
    for (const mode of ['dev', 'preview']) {
      const { base, child } = await startServer(
        (port) => spawnFixtureServer(root, mode, port),
        30_000,
      );
      onTestFinished(() => killChild(child));
      const call = async (method: string) => (await fetch(`${base}/${method}`)).json();
      expect(await call('begin'), mode).toEqual(begun);
      if (kept) {
        await call('keep');
        await vi.waitFor(async () => expect(await call('kept'), mode).toBe(kept), 5000);
      }
    }
  },
  60_000,
);

// Neither Cloudflare's plugin nor cf's build format knows these fields.
it('carries the settings of a Vectorize index through the build to both deploys', async () => {
  const root = await workerFixture();
  const accountId = 'a'.repeat(32);
  const cloudflare = {
    name: 'vector-worker',
    account_id: accountId,
    vectorize: [
      {
        binding: 'PRODUCTS',
        index_name: 'products',
        dimensions: 768,
        metric: 'cosine',
        metadata_indexes: { category: 'string' },
      },
    ],
  };
  await writeFile(join(root, 'void.config.ts'), 'export default ' + JSON.stringify({ cloudflare }));
  await writeFile(
    join(root, 'vite.config.ts'),
    "import {voidPlugin} from 'void'; export default {plugins:[voidPlugin()]};",
  );
  await mkdir(join(root, 'routes'));
  await writeFile(join(root, 'routes/index.ts'), "export const GET = () => new Response('ok');");
  const build = await spawnAsync('vp', ['build'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, [CLOUDFLARE_DEPLOY_BUILD_ENV]: '1' },
  });
  expect(build.status, build.stderr).toBe(0);
  expect(build.stdout + build.stderr).not.toMatch(/unexpected fields/i);
  const settings = {
    dimensions: 768,
    metric: 'cosine',
    metadataIndexes: { category: 'string' },
  };

  const { output } = await prepareNativeWorkerDeploy(
    root,
    join(root, 'dist/ssr/wrangler.json'),
    accountId,
  );
  onTestFinished(() => output.dispose());
  expect(output.vectorizeIndexes).toEqual([
    { binding: 'PRODUCTS', indexName: 'products', settings },
  ]);
  const { config } = (await readBuildOutput(output.directory)).workers.default;
  expect(config.env?.PRODUCTS).toEqual({ type: 'vectorize', name: 'products' });

  const { artifact } = await prepareDeployArtifact(root);
  expect(artifact.manifest.bindings.vectorize).toEqual([
    { name: 'PRODUCTS', indexName: 'products', ...settings },
  ]);
}, 60_000);

// A platform fills in the stream, so an app that only deploys to one has none to name.
it('builds an app whose pipeline has no stream for a Void platform', async () => {
  const root = await workerFixture();
  await writeFile(
    join(root, 'void.config.ts'),
    "export default { cloudflare: { pipelines: [{ binding: 'EVENTS' }] } };",
  );
  await writeFile(
    join(root, 'vite.config.ts'),
    "import {voidPlugin} from 'void'; export default {plugins:[voidPlugin()]};",
  );
  await mkdir(join(root, 'routes'));
  await writeFile(
    join(root, 'routes/index.ts'),
    "import { storage } from 'void/storage'; export const GET = async () => Response.json(await storage.list());",
  );
  const build = await spawnAsync('vp', ['build'], { cwd: root, encoding: 'utf8' });
  expect(build.status, build.stdout + build.stderr).toBe(0);

  const { artifact } = await prepareDeployArtifact(root);
  expect(artifact.manifest.bindings).toMatchObject({ pipeline: 'EVENTS', r2: ['STORAGE'] });
}, 60_000);

// These two hand Void's generated config to Wrangler, which refuses a pipeline without a stream.
it.each([
  ['astro', 'node_modules/astro/bin/astro.mjs'],
  ['sveltekit', 'node_modules/vite-plus/bin/vp'],
])(
  'builds the %s app whose pipeline has no stream',
  async (name, bin) => {
    const { root, cleanup } = await createIsolatedPlayground(
      join(import.meta.dirname, '../../../..'),
      `playground/${name}`,
    );
    onTestFinished(cleanup);
    const path = join(root, 'void.config.ts');
    const config = await readFile(path, 'utf8');
    const pipelines = "cloudflare: { pipelines: [{ binding: 'EVENTS' }],";
    await writeFile(path, config.replace('cloudflare: {', pipelines));
    const build = await spawnAsync(process.execPath, [join(root, bin), 'build'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, ASTRO_TELEMETRY_DISABLED: '1' },
    });
    expect(build.status, build.stdout + build.stderr).toBe(0);
    expect(await readFile(join(root, '.void-wrangler.jsonc'), 'utf8')).toContain('"EVENTS"');
  },
  120_000,
);

async function assetFixture(directory = './prebuilt') {
  const root = await workerFixture();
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
  await writeFile(join(root, 'void.config.ts'), 'export default ' + JSON.stringify({ cloudflare }));
  await writeFile(
    join(root, 'vite.config.ts'),
    "import {voidPlugin} from 'void'; export default {plugins:[voidPlugin()]};",
  );
  await writeFile(
    join(root, 'worker.ts'),
    'export default {fetch(req, env) {return env.SITE.fetch(req)}}',
  );
  const build = async () =>
    await execFileAsync('vp', ['build'], {
      cwd: root,
      env: { ...process.env, [CLOUDFLARE_DEPLOY_BUILD_ENV]: '1' },
      stdio: 'pipe',
    });
  return { root, build, cloudflare };
}

it('stages prebuilt assets for an existing Worker and rejects a missing source', async () => {
  const { root, build, cloudflare } = await assetFixture();
  await mkdir(join(root, 'prebuilt/nested'), { recursive: true });
  await writeFile(join(root, 'prebuilt/nested/file.txt'), 'prebuilt content');
  await build();
  const prepare = () =>
    prepareNativeWorkerDeploy(root, join(root, 'dist/ssr/wrangler.json'), cloudflare.account_id);
  const { output } = await prepare();
  onTestFinished(() => output.dispose());
  if (!output.assetsDirectory) {
    throw new Error('Missing assets');
  }
  expect(await readFile(join(output.assetsDirectory, 'nested/file.txt'), 'utf8')).toBe(
    'prebuilt content',
  );
  expect(await readFile(join(root, 'dist/client/nested/file.txt'), 'utf8')).toBe(
    'prebuilt content',
  );
  const built = (await readBuildOutput(root)).workers.default;
  expect(built.config.assets?.runWorkerFirst).toBe(true);
  await rm(join(root, 'prebuilt/nested/file.txt'));
  await writeFile(join(root, 'prebuilt/.DS_Store'), 'ignored');
  await expect(build()).rejects.toThrow(/empty/i);
  await rm(join(root, 'prebuilt'), { recursive: true });
  await expect(build()).rejects.toThrow(/prebuilt/);
}, 60_000);

it('rejects a public input directory that contains previous Worker output', async () => {
  const { root, build } = await assetFixture('dist');
  await mkdir(join(root, 'dist/ssr'), { recursive: true });
  await writeFile(join(root, 'dist/ssr/index.js'), 'previous build');
  await expect(build()).rejects.toThrow(/overlap/i);
}, 60_000);

it('lets Vite build its client from a clean checkout', async () => {
  const { root, build } = await assetFixture('dist/client');
  await writeFile(join(root, 'index.html'), '<main>From Vite</main>');
  await build();
  expect(await readFile(join(root, 'dist/client/index.html'), 'utf8')).toContain('From Vite');
}, 60_000);

it('checks the real path of a prebuilt directory', async () => {
  const { root, build } = await assetFixture('alias');
  await mkdir(join(root, 'dist/ssr'), { recursive: true });
  await writeFile(join(root, 'dist/ssr/index.js'), 'previous build');
  await symlink(join(root, 'dist'), join(root, 'alias'), 'junction');
  await expect(build()).rejects.toThrow(/overlap/i);
}, 60_000);

it('keeps the Vite fallback build for a public directory without HTML', async () => {
  const { root, build } = await assetFixture('dist/client');
  await mkdir(join(root, 'public'), { recursive: true });
  await writeFile(join(root, 'public/readme.txt'), 'public file');
  await build();
  expect(await readFile(join(root, 'dist/client/readme.txt'), 'utf8')).toBe('public file');
}, 60_000);

it('rejects a nested link from prebuilt assets to previous Worker output', async () => {
  const { root, build } = await assetFixture();
  await mkdir(join(root, 'dist/ssr'), { recursive: true });
  await mkdir(join(root, 'prebuilt'));
  await writeFile(join(root, 'dist/ssr/index.js'), 'previous build');
  await symlink(join(root, 'dist/ssr'), join(root, 'prebuilt/old'), 'junction');
  await expect(build()).rejects.toThrow(/symlink outside/i);
}, 60_000);
