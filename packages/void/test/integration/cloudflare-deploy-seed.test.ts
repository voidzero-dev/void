import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { delimiter, dirname, join } from 'node:path';
import { buffer, text } from 'node:stream/consumers';
import { afterEach, expect, it } from 'vite-plus/test';
import {
  collectServerOutput,
  createPackageFixtureDir,
  killChild,
} from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { readGeneratedDeployConfig } from '../../src/cli/deploy-artifact-validation.ts';
import { LATEST_KNOWN_COMPAT_DATE } from '../../src/cli/wrangler.ts';
import { readConfig } from '../../src/config.ts';

const packageRoot = join(import.meta.dirname, '../..');
const cli = join(packageRoot, 'dist/cli/cli.mjs');
const account = '11111111111111111111111111111111';
const kvId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const namespacesPath = `/client/v4/accounts/${account}/storage/kv/namespaces`;
const migrations = [
  { tag: 'void-durable-counter-v1', new_sqlite_classes: ['CounterDurableObject'] },
  { tag: 'void-ws-v1', new_sqlite_classes: ['ChatWs'] },
];
const roots: Array<string> = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }),
  );
});

async function project(parent: string, name: string): Promise<string> {
  const root = join(parent, name);
  await mkdir(join(root, 'routes'), { recursive: true });
  await mkdir(join(root, 'durable-objects'));
  await mkdir(join(root, 'node_modules'));
  await symlink(
    packageRoot,
    join(root, 'node_modules/void'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  await writeFile(
    join(root, 'package.json'),
    '{"private":true,"type":"module","devDependencies":{"void":"*","vite-plus":"*"}}',
  );
  await writeFile(
    join(root, 'vite.config.ts'),
    "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
  );
  await writeFile(join(root, 'routes/index.ts'), "export const GET = () => new Response('ok');");
  await writeFile(
    join(root, 'routes/chat.ws.ts'),
    "import { defineWebSocket } from 'void/ws'; export default defineWebSocket({});",
  );
  await writeFile(
    join(root, 'durable-objects/counter.ts'),
    "import { defineDurableState } from 'void/durable'; export default defineDurableState({ initialState: { count: 0 }, methods: { increment(ctx) { return ++ctx.state.count; } } });",
  );
  return root;
}

async function withProvider(
  run: (api: string, requests: Array<string>, titles: Array<string>) => Promise<void>,
  /** Answers a request the fake would otherwise fail. */
  answer?: (request: Request) => Promise<Response | undefined>,
): Promise<void> {
  const requests: Array<string> = [];
  const titles: Array<string> = [];
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    requests.push(`${req.method} ${path}`);
    res.setHeader('content-type', 'application/json');
    if (path === namespacesPath && req.method === 'GET') {
      res.end(
        JSON.stringify({ success: true, result: titles.map((title) => ({ title, id: kvId })) }),
      );
      return;
    }
    if (path === namespacesPath && req.method === 'POST') {
      // The namespace exists even though the create response reports failure.
      const { title } = JSON.parse(await text(req)) as { title: string };
      titles.push(title);
    } else {
      const response = await answer?.(
        new Request(new URL(path, 'http://127.0.0.1'), {
          method: req.method,
          headers: { 'content-type': req.headers['content-type'] ?? '' },
          ...(req.method !== 'GET' && { body: new Uint8Array(await buffer(req)) }),
        }),
      );
      if (response) {
        res.statusCode = response.status;
        res.end(await response.text());
        return;
      }
    }
    res.statusCode = 503;
    res.end(
      JSON.stringify({
        success: false,
        errors: [{ code: 10_000, message: 'Mock Cloudflare stop' }],
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${port}/client/v4`, requests, titles);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}

async function deploy(
  root: string,
  api: string,
  { args = ['deploy', '--platform', 'cloudflare'], accountId = account } = {},
): Promise<string> {
  const child = spawn(process.execPath, [cli, ...args], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: [join(packageRoot, 'node_modules/.bin'), process.env.PATH].join(delimiter),
      SystemRoot: process.env.SystemRoot,
      HOME: root,
      USERPROFILE: root,
      CI: 'true',
      NO_COLOR: '1',
      VOID_API_URL: new URL(api).origin,
      CF_SEND_TELEMETRY: 'false',
      CLOUDFLARE_CF_FETCH_ENABLED: 'false',
      CLOUDFLARE_API_TOKEN: 'synthetic-loopback-token',
      CLOUDFLARE_ACCOUNT_ID: accountId,
      CLOUDFLARE_API_BASE_URL: api,
    },
  });
  const output = collectServerOutput(child);
  try {
    const [status] = await once(child, 'close', { signal: AbortSignal.timeout(40_000) });
    expect(status, output()).toBe(1);
    return output();
  } finally {
    await killChild(child);
  }
}

async function readJson(root: string, path: string) {
  return JSON.parse(await readFile(join(root, path), 'utf8')) as Record<string, unknown>;
}

it('builds a Worker with a plain directory guard and no Containers probe', async () => {
  const parent = await createPackageFixtureDir(packageRoot, 'cloudflare-directory-guard-');
  roots.push(parent);
  const name = 'directory-guard';
  const root = await project(parent, name);
  await writeFile(join(root, 'routes/_middleware.ts'), 'export default (_c, next) => next();');

  await withProvider(async (api, requests) => {
    const output = await deploy(root, api);
    expect(
      requests.filter((request) => request.includes('/containers/')),
      output,
    ).toEqual([]);
    expect(output).toContain(`Could not verify existing Cloudflare Worker "${name}"`);
    const { config } = readGeneratedDeployConfig(root);
    expect(config.containers ?? []).toEqual([]);
    expect(config.durable_objects).toHaveProperty('bindings', [
      { name: 'COUNTER', class_name: 'CounterDurableObject' },
      { name: 'ChatWs', class_name: 'ChatWs' },
    ]);
  });
});

it('reuses a committed KV create after the first deploy loses its reply and the project moves', async () => {
  const parent = await createPackageFixtureDir(packageRoot, 'cloudflare-seed-');
  roots.push(parent);
  const original = await project(parent, 'first-worker');
  const copy = await project(parent, 'relocated');
  const route =
    "import { kv } from 'void/kv'; export const GET = async () => new Response(await kv.get('key'));";
  await Promise.all(
    [original, copy].map(async (root) => {
      await writeFile(join(root, 'routes/index.ts'), route);
    }),
  );

  await withProvider(async (api, requests, titles) => {
    const output = await deploy(original, api);
    expect(output.replaceAll(/\s+/g, ' ')).toContain(
      'Created void.config.ts. Commit it, the .gitignore change, and void.lock.json when present.',
    );
    expect(output).toContain('provisioning failed');
    expect(readConfig(original)).toEqual({
      cloudflare: { name: 'first-worker' },
      worker: { compatibility_date: LATEST_KNOWN_COMPAT_DATE },
    });
    expect((await readFile(join(original, '.gitignore'), 'utf8')).split(/\r?\n/)).toContain(
      '.void-wrangler.jsonc',
    );
    expect((await readJson(original, 'void.lock.json')).resolved).toMatchObject({
      account_id: account,
      migrations,
    });
    expect((await readJson(original, 'void.lock.json')).resolved).not.toHaveProperty(
      'kv_namespaces',
    );
    expect(await pathExists(join(original, 'wrangler.jsonc'))).toBe(false);

    await Promise.all(
      ['void.config.ts', 'void.lock.json', '.gitignore'].map(async (name) => {
        await cp(join(original, name), join(copy, name));
      }),
    );
    expect(await deploy(copy, api)).toContain(
      'Could not verify existing Cloudflare Worker "first-worker"',
    );
    expect(titles).toEqual(['first-worker-kv']);
    expect(requests).toContain(
      `GET /client/v4/accounts/${account}/workers/scripts/first-worker/deployments`,
    );
    const expected = {
      name: 'first-worker',
      account_id: account,
      kv_namespaces: [{ binding: 'KV', id: kvId }],
      migrations,
    };
    expect((await readJson(copy, 'void.lock.json')).resolved).toMatchObject(expected);
    expect(readGeneratedDeployConfig(copy).config).toMatchObject(expected);
  });
});

it('migrates an authored Wrangler config before deploying its Worker', async () => {
  const parent = await createPackageFixtureDir(packageRoot, 'cloudflare-migrate-');
  roots.push(parent);
  const root = await project(parent, 'authored');
  const cloudflare = {
    name: 'legacy-worker',
    account_id: account,
    compatibility_date: LATEST_KNOWN_COMPAT_DATE,
    vars: { LEGACY: 'preserved' },
    durable_objects: {
      bindings: [
        { name: 'COUNTER', class_name: 'CounterDurableObject' },
        { name: 'ChatWs', class_name: 'ChatWs' },
      ],
    },
    migrations,
  };
  const original = `// Authored configuration\n${JSON.stringify(cloudflare, null, 2)}\n`;
  await writeFile(join(root, 'wrangler.jsonc'), original);

  await withProvider(async (api, requests) => {
    const output = await deploy(root, api);
    expect(output).toContain('Migrated project configuration to void.config.ts');
    expect(output).toContain('Could not verify existing Cloudflare Worker "legacy-worker"');
    // The pre-build access check, then the existing-Worker check; both read the deployments.
    // The mock answers 503, and a read is tried four times on a server error.
    expect(requests).toEqual(
      Array(8).fill(`GET /client/v4/accounts/${account}/workers/scripts/legacy-worker/deployments`),
    );
    expect(await readFile(join(root, '.void/config-migration/wrangler.jsonc'), 'utf8')).toBe(
      original,
    );
    expect(await pathExists(join(root, 'wrangler.jsonc'))).toBe(false);
    expect(readConfig(root).cloudflare).toEqual(cloudflare);
    expect((await readJson(root, 'void.lock.json')).resolved).toMatchObject(cloudflare);
    expect(readGeneratedDeployConfig(root).config).toMatchObject(cloudflare);
  });
});

it.each([
  ['void.lock.json', '{"preserve":"me"}\n'],
  ['.void-wrangler.jsonc', '{"preserve":"me"}\n'],
  [
    '.void/cloudflare-candidate.json',
    JSON.stringify({
      accountId: account,
      workerName: 'previous-worker',
      parentVersionId: 'previous-version',
      versionIds: ['candidate-version'],
    }),
  ],
])('stops before provisioning when only %s exists', async (file, contents) => {
  const parent = await createPackageFixtureDir(packageRoot, 'cloudflare-orphan-');
  roots.push(parent);
  const root = await project(parent, 'orphan');
  const path = join(root, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents);

  await withProvider(async (api, requests) => {
    expect(await deploy(root, api)).toContain(
      'Restore void.config.ts from version control or a backup.',
    );
    expect(requests).toEqual([]);
    expect(await readFile(path, 'utf8')).toBe(contents);
    expect(await pathExists(join(root, 'void.config.ts'))).toBe(false);
  });
});

it('uses the managed fallback only while the seed from a failed deploy is unchanged', async () => {
  const parent = await createPackageFixtureDir(packageRoot, 'cloudflare-account-failure-');
  roots.push(parent);
  const root = await project(parent, 'account-failure');
  await rm(join(root, 'routes/chat.ws.ts'));
  await rm(join(root, 'durable-objects'), { recursive: true });

  await withProvider(async (api, requests) => {
    // The deploy runs with CLOUDFLARE_API_TOKEN set, which browser sign-in can't replace.
    expect(await deploy(root, api, { accountId: '' })).toContain(
      'The Cloudflare credentials in CLOUDFLARE_API_TOKEN were rejected',
    );
    expect(readConfig(root).cloudflare?.name).toBe('account-failure');
    expect(await pathExists(join(root, 'void.lock.json'))).toBe(false);
    const calls = requests.length;
    const configPath = join(root, 'void.config.ts');
    const source = (await readFile(configPath, 'utf8')).replaceAll('\n', '\r\n');
    await writeFile(configPath, source);
    expect(await deploy(root, api, { args: ['deploy'] })).toContain('platform: No connection to');

    await writeFile(configPath, source.replace('"account-failure"', '"existing-worker"'));
    expect(await deploy(root, api, { args: ['deploy'] })).toContain(
      'without a deployment destination',
    );
    expect(requests).toHaveLength(calls);
  });
});

it('uploads the service bindings `apps` adds beside the ones the project declares', async () => {
  const parent = await createPackageFixtureDir(packageRoot, 'cloudflare-app-calls-');
  roots.push(parent);
  const root = await project(parent, 'dashboard');
  await writeFile(
    join(root, 'void.config.ts'),
    `export default {
      cloudflare: { name: 'dashboard-prod', services: [{ binding: 'AUDIT', service: 'audit-prod' }] },
      apps: { inbox: { project: 'inbox-prod' } },
    };`,
  );

  const uploaded: Array<{ type: string; name: string }> = [];
  await withProvider(
    async (api) => {
      const output = await deploy(root, api);
      expect(
        uploaded.filter(({ type }) => type === 'service'),
        output,
      ).toEqual([
        {
          type: 'service',
          name: '__VOID_APP_INBOX',
          service: 'inbox-prod',
          entrypoint: 'VoidAppCall',
          props: { caller: 'dashboard-prod' },
        },
        { type: 'service', name: 'AUDIT', service: 'audit-prod' },
      ]);
    },
    async (request) => {
      // The account has no such Worker, and lets the deploy create it.
      if (request.method === 'GET') {
        return Response.json(
          { success: false, errors: [{ code: 10_007, message: 'This Worker does not exist' }] },
          { status: 404 },
        );
      }
      if (new URL(request.url).pathname.endsWith('/versions')) {
        const upload = await request.json<{ bindings: typeof uploaded }>();
        uploaded.push(...upload.bindings);
        // Refused once it's recorded: the rest of the deploy isn't what this test is about.
        return Response.json(
          { success: false, errors: [{ code: 10_001, message: 'Mock Cloudflare stop' }] },
          { status: 400 },
        );
      }
      // The create, then the asset session, which has every asset already.
      return Response.json({ success: true, result: { jwt: 'assets-token', buckets: [] } });
    },
  );
});
