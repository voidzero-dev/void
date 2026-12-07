import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vite-plus/test';
import { killChild, startServer } from '../../../../test/integration-helpers.ts';

const packageRoot = join(import.meta.dirname, '../..');
const vite = join(packageRoot, 'node_modules/vite-plus/bin/vp');
const cli = join(packageRoot, 'dist/cli/cli.mjs');
const route = [
  "import { defineFlags } from 'void/flags';",
  'const flags = defineFlags({ checkout: false });',
  "export const GET = async (c) => c.text(String(await flags.getBoolean('checkout')) + ':' + Reflect.get(c.env, 'K' + 'V'));",
].join('\n');

function app(remote: boolean, devOnly = false): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'void-flags-app-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const directory of ['node_modules', 'routes', '.void']) {
    mkdirSync(join(root, directory));
  }
  symlinkSync(packageRoot, join(root, 'node_modules/void'), 'junction');
  writeFileSync(join(root, 'package.json'), '{"type":"module","name":"flagship-fixture"}');
  writeFileSync(
    join(root, 'vite.config.mjs'),
    "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
  );
  writeFileSync(
    join(root, 'void.config.ts'),
    'export default ' +
      JSON.stringify({
        remote,
        inference: { appType: 'void' },
        worker: { vars: { KV: 'authored' } },
      }),
  );
  writeFileSync(join(root, devOnly ? 'routes/index.dev.ts' : 'routes/index.ts'), route);
  return root;
}

async function serve(root: string, command: 'dev' | 'preview', env: NodeJS.ProcessEnv = {}) {
  const started = await startServer(
    (port) =>
      spawn(
        process.execPath,
        [vite, command, '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
        {
          cwd: root,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, VOID_INSPECTOR_PORT: 'false', ...env },
        },
      ),
    25_000,
    { expectStatus: 200 },
  );
  onTestFinished(() => killChild(started.child));
  return started;
}

function run(root: string, entry: string, command: string, env: NodeJS.ProcessEnv = {}): void {
  const result = spawnSync(process.execPath, [entry, command], {
    cwd: root,
    encoding: 'utf8',
    timeout: 40_000,
    env: { ...process.env, ...env },
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
}

it('uses the opted-in proxy in native dev and keeps authored KV and preview fallbacks', async () => {
  const root = app(true);
  const calls: Array<{ path: string | undefined; body: unknown }> = [];
  let enabled = true;
  const proxy = createServer(async (request, response) => {
    request.setEncoding('utf8');
    let data = '';
    for await (const chunk of request) {
      data += String(chunk);
    }
    calls.push({ path: request.url, body: JSON.parse(data) });
    response
      .writeHead(enabled ? 200 : 501, { 'content-type': 'application/json' })
      .end(
        JSON.stringify(
          enabled
            ? { value: true }
            : { capability: 'flagship', error: 'platform capability unavailable' },
        ),
      );
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  onTestFinished(() => {
    proxy.closeAllConnections();
    return new Promise<void>((done) => {
      proxy.close(() => done());
    });
  });
  const apiUrl = 'http://127.0.0.1:' + (proxy.address() as AddressInfo).port;
  const id = createHash('sha256').update(apiUrl).digest('hex').slice(0, 20);
  writeFileSync(
    join(root, '.void/registry.json'),
    JSON.stringify({
      schemaVersion: 1,
      activeConnectionId: id,
      connections: [
        { id, apiUrl, proxyUrl: apiUrl, kind: 'connected', lastUsedAt: '2026-01-01T00:00:00Z' },
      ],
    }),
  );
  writeFileSync(
    join(root, '.void/project.json'),
    JSON.stringify({
      projectId: 'proj_fixture',
      slug: 'fixture',
      platform: 'void',
      platformUrl: apiUrl,
    }),
  );
  const env = {
    VOID_API_URL: apiUrl,
    VOID_TOKEN: 'fixture-token',
    VOID_PLATFORM_REGISTRY_DIR: join(root, '.void'),
    VOID_PROXY_URL: undefined,
  };
  const dev = await serve(root, 'dev', env);
  expect(await (await fetch(dev.base)).text()).toBe('true:authored');
  expect(calls).toContainEqual({
    path: '/flags/evaluate',
    body: { flagKey: 'checkout', projectId: 'proj_fixture' },
  });
  enabled = false;
  expect(await (await fetch(dev.base)).text()).toBe('false:authored');
  await killChild(dev.child);

  const beforePreview = calls.length;
  run(root, vite, 'build', { ...env, NODE_ENV: 'development' });
  const preview = await serve(root, 'preview', env);
  expect(await (await fetch(preview.base)).text()).toBe('false:authored');
  expect(calls).toHaveLength(beforePreview);
});

it('includes dev-only types in dev and prepare and filters them out of production types', async () => {
  const root = app(false, true);
  const bindings = join(root, '.void/bindings.d.ts');
  const types = join(root, '.void/tsconfig.json');
  run(root, cli, 'prepare');
  expect(readFileSync(bindings, 'utf8')).toContain('"FLAGS"?: Flagship;');
  run(root, vite, 'build');
  expect(existsSync(bindings)).toBe(false);
  expect(JSON.parse(readFileSync(types, 'utf8')).files).not.toContain('bindings.d.ts');
  const dev = await serve(root, 'dev');
  expect(await (await fetch(dev.base)).text()).toBe('false:authored');
  expect(readFileSync(bindings, 'utf8')).toContain('"FLAGS"?: Flagship;');
  expect(JSON.parse(readFileSync(types, 'utf8')).files).toContain('bindings.d.ts');
});
