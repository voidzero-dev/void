import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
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

it('deploys an existing module Worker with its own handlers, bindings and module rules', async () => {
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
  await writeFile(join(root, 'hello.min.js'), 'plain text');
  await writeFile(join(root, 'font.min.woff2'), new Uint8Array([0, 255, 1]));
  await writeFile(
    join(root, 'worker.ts'),
    `
    import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
    import css from './style.min.css';
    import text from './hello.min.js';
    import font from './font.min.woff2';
    export class Room extends DurableObject {}
    export class Greeting extends WorkerEntrypoint { hello() { return text } }
    export default {
      async fetch(req,env,ctx) {
        if (new URL(req.url).pathname === '/__void/ready') {
          return Response.json({ ready: true, versionId: env.VERSION.id, owner: 'app' });
        }
        return Response.json([env.MESSAGE, css, await ctx.exports.Greeting.hello(), font instanceof ArrayBuffer, ...new Uint8Array(font), typeof env.ASSETS.get]);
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
  const server = await startServer((port) => spawnFixtureServer(root, 'preview', port), 30_000);
  onTestFinished(() => killChild(server.child));
  expect(await (await fetch(server.base + '/')).json()).toEqual([
    'hello',
    'body{}',
    'plain text',
    true,
    0,
    255,
    1,
    'function',
  ]);
  expect(await (await fetch(server.base + '/__void/ready')).json()).toMatchObject({
    ready: true,
    owner: 'app',
  });
}, 60_000);
