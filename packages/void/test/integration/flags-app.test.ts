import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagValue } from '@void/deploy-cloudflare/flags';
import type { FlagInput } from 'miniflare';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { expect, it, onTestFinished } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { killChild, startServer } from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { envContext } from '../../src/runtime/env/raw.ts';
import { defineFlags } from '../../src/runtime/flags/index.ts';

const packageRoot = join(import.meta.dirname, '../..');
const vite = join(packageRoot, 'node_modules/vite-plus/bin/vp');
const cli = join(packageRoot, 'dist/cli/cli.mjs');
const route = [
  "import { defineFlags } from 'void/flags';",
  'const flags = defineFlags({ checkout: false, theme: "light" });',
  "export const GET = async (c) => c.text(String(await flags.getBoolean('checkout')) + ':' + Reflect.get(c.env, 'K' + 'V') + ':' + (await flags.getDetails('theme')).value);",
].join('\n');

async function app(remote: boolean, devOnly = false): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'void-flags-app-')));
  onTestFinished(
    async () => await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
  );
  await Promise.all(
    ['node_modules', 'routes', '.void'].map((directory) => mkdir(join(root, directory))),
  );
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await writeFile(join(root, 'package.json'), '{"type":"module","name":"flags-fixture"}');
  await writeFile(
    join(root, 'vite.config.mjs'),
    "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
  );
  await writeFile(
    join(root, 'void.config.ts'),
    'export default ' +
      JSON.stringify({
        remote,
        inference: { appType: 'void' },
        worker: { vars: { KV: 'authored' } },
      }),
  );
  await writeFile(join(root, devOnly ? 'routes/index.dev.ts' : 'routes/index.ts'), route);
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

async function run(
  root: string,
  entry: string,
  command: string,
  env: NodeJS.ProcessEnv = {},
): Promise<void> {
  const result = await spawnAsync(process.execPath, [entry, command], {
    cwd: root,
    encoding: 'utf8',
    timeout: 40_000,
    env: { ...process.env, ...env },
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
}

it('uses the opted-in proxy in native dev and keeps authored KV and preview fallbacks', async () => {
  const root = await app(true);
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
            ? JSON.parse(data).flagKey === 'theme'
              ? { flagKey: 'theme', value: 'dark', reason: 'DEFAULT', variant: 'night' }
              : { value: true }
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
  await writeFile(
    join(root, '.void/registry.json'),
    JSON.stringify({
      schemaVersion: 1,
      activeConnectionId: id,
      connections: [
        { id, apiUrl, proxyUrl: apiUrl, kind: 'connected', lastUsedAt: '2026-01-01T00:00:00Z' },
      ],
    }),
  );
  await writeFile(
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
  expect(await (await fetch(dev.base)).text()).toBe('true:authored:dark');
  expect(calls).toContainEqual({
    path: '/flags/evaluate',
    body: { flagKey: 'checkout', projectId: 'proj_fixture' },
  });
  enabled = false;
  expect(await (await fetch(dev.base)).text()).toBe('false:authored:light');
  await killChild(dev.child);

  const beforePreview = calls.length;
  await run(root, vite, 'build', { ...env, NODE_ENV: 'development' });
  const preview = await serve(root, 'preview', env);
  expect(await (await fetch(preview.base)).text()).toBe('false:authored:light');
  expect(calls).toHaveLength(beforePreview);
});

it('includes dev-only types in dev and prepare and filters them out of production types', async () => {
  const root = await app(false, true);
  const bindings = join(root, '.void/bindings.d.ts');
  const types = join(root, '.void/tsconfig.json');
  await run(root, cli, 'prepare');
  expect(await readFile(bindings, 'utf8')).toContain('"FLAGS"?: Flagship;');
  await run(root, vite, 'build');
  expect(await pathExists(bindings)).toBe(false);
  expect(JSON.parse(await readFile(types, 'utf8')).files).not.toContain('bindings.d.ts');
  const dev = await serve(root, 'dev');
  expect(await (await fetch(dev.base)).text()).toBe('false:authored:light');
  expect(await readFile(bindings, 'utf8')).toContain('"FLAGS"?: Flagship;');
  expect(JSON.parse(await readFile(types, 'utf8')).files).toContain('bindings.d.ts');
});

it('evaluates seeded typed flags and targeting details through a real Flagship binding', async () => {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default {fetch(){return new Response("ok")}}',
      compatibilityDate: '2026-04-30',
      flagship: { FLAGS: { app_id: '00000000-0000-4000-8000-000000000001' } },
    }),
  );
  onTestFinished(() => mf.dispose());
  const admin = (await mf.getFlagshipBindingAPI('FLAGS'))();
  const flags = defineFlags({
    theme: 'light',
    quota: 5,
    policy: { limit: 2 },
    tags: ['fallback'],
    missing: 'fallback',
  });
  for (const [key, value] of Object.entries({
    theme: 'dark',
    quota: 0,
    policy: { limit: 7 },
    tags: ['a', 'b'],
  })) {
    await admin.createFlag({
      key,
      enabled: true,
      rules:
        key === 'policy'
          ? [
              {
                priority: 1,
                conditions: [{ attribute: 'plan', operator: 'equals', value: 'legacy' }],
                serve_variation: 'active',
              },
            ]
          : [],
      variations: { active: value },
      default_variation: 'active',
      metadata: { team: 'checkout' },
    });
  }
  // Exercise the same read/replace provider contract used by both CLI destinations.
  await setFlagValue(
    async (path, init) => {
      expect(path).toBe('/flags/policy');
      if (!init) {
        return admin.getFlag('policy');
      }
      expect(init.method).toBe('PUT');
      return admin.updateFlag('policy', JSON.parse(String(init.body)) as FlagInput);
    },
    'policy',
    { limit: 10 },
    { replaceDefinition: true },
  );
  const binding = await mf.getFlagshipBinding('FLAGS');
  await envContext.run({ FLAGS: binding }, async () => {
    expect(await flags.getValue('theme')).toBe('dark');
    expect(await flags.getValue('quota')).toBe(0);
    expect(await flags.getValue('policy')).toEqual({ limit: 10 });
    expect(await flags.getValue('tags')).toEqual(['a', 'b']);
    expect(await flags.getDetails('policy')).toMatchObject({
      flagKey: 'policy',
      value: { limit: 10 },
      variant: 'v1',
      reason: 'DEFAULT',
      metadata: { team: 'checkout' },
    });
    expect(await flags.getDetails('policy', { plan: 'legacy' })).toMatchObject({
      value: { limit: 7 },
      variant: 'active',
      reason: 'TARGETING_MATCH',
    });
    expect(await flags.getDetails('missing')).toMatchObject({
      flagKey: 'missing',
      value: 'fallback',
      errorCode: 'FLAG_NOT_FOUND',
    });
  });
});
