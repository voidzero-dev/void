import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getWorkerAssetsDir,
  getWorkerConfigPath,
  readBuildOutput,
  writeContainerConfig,
} from '@cloudflare/build-output-utils';
import { BuildOutputContainerConfigSchema } from '@cloudflare/config';
import { cloudflareAssetHash } from '@void/deploy-cloudflare/api';
import type { CloudflareApiRetryPolicy } from '@void/deploy-cloudflare/api';
import { createHasher } from 'blake3-jit';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { prepareCfStaticBuildOutput } from '../../src/cli/cf-build-output.ts';
import type { CfBuildOutput } from '../../src/cli/cf-build-output.ts';
import {
  cloudflareContainerRegistry,
  runCloudflareWorkerOperation,
} from '../../src/cli/cloudflare-worker-operations.ts';
import type { CloudflareWorkerOperation } from '../../src/cli/cloudflare-worker-operations.ts';
import {
  createActiveSecretPinner,
  exportsFromOutput,
} from '../../src/cli/cloudflare-worker-upload.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { log } from '../../src/cli/output.ts';
import { expectSameJson, output, roots } from '../helpers/cf-version-fixture.ts';
import { cloudflareApiFailure, fakeCloudflareApi } from '../helpers/cloudflare-api-fake.ts';
import type { FakeCloudflareRequest } from '../helpers/cloudflare-api-fake.ts';
import { stubDocker } from '../helpers/docker-stub.ts';

const ACCOUNT = 'account-id';
const ACTIVE = '11111111-1111-4111-8111-111111111111';
const UPLOADED = '22222222-2222-4222-8222-222222222222';
const SCRIPTS = `/accounts/${ACCOUNT}/workers/scripts/void-test`;
const WORKERS = `/accounts/${ACCOUNT}/workers/workers/void-test`;

afterEach(() => {
  vi.unstubAllGlobals();
});

function run(
  route: (request: FakeCloudflareRequest) => unknown,
  operation: CloudflareWorkerOperation,
  buildOutput?: CfBuildOutput,
  extra: {
    root?: string;
    retry?: CloudflareApiRetryPolicy;
  } = {},
) {
  const { api, requests } = fakeCloudflareApi(route, extra.retry);
  const result = runCloudflareWorkerOperation(
    {
      api,
      accountId: ACCOUNT,
      root: extra.root ?? tmpdir(),
      ...(buildOutput ? { buildOutput } : {}),
    },
    operation,
  );
  return { result, requests };
}

const target = { workerName: 'void-test' };

describe('deployments', () => {
  it('reads the latest deployment, and a Worker without one as missing', async () => {
    const deployment = { id: 'live', versions: [{ version_id: ACTIVE, percentage: 100 }] };
    const live = run(() => ({ deployments: [deployment, { id: 'older', versions: [] }] }), {
      type: 'deployments.status',
      ...target,
    });
    expect(await live.result).toEqual({ status: 0, stdout: '', stderr: '', data: deployment });
    expect(live.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      `GET ${SCRIPTS}/deployments`,
    ]);

    const empty = run(() => ({ deployments: [] }), { type: 'deployments.status', ...target });
    expect(await empty.result).toMatchObject({
      status: 1,
      stderr: 'The Worker void-test has no deployments.',
      errorCode: 10_007,
      failure: 'not-found',
    });

    const list = run(() => ({ deployments: [deployment] }), {
      type: 'deployments.list',
      ...target,
    });
    expect((await list.result).data).toEqual([deployment]);
  });

  it('reports a missing Worker with its code, as cf printed it', async () => {
    const { result } = run(() => cloudflareApiFailure(404, 10_007, 'This Worker does not exist'), {
      type: 'deployments.status',
      ...target,
    });
    expect(await result).toMatchObject({
      status: 1,
      stderr: expect.stringMatching(
        /^This Worker does not exist \[code: 10007\]\nGET \S+\/deployments -> HTTP 404$/,
      ),
      errorCode: 10_007,
      failure: 'not-found',
      errors: [{ code: 10_007, message: 'This Worker does not exist [code: 10007]' }],
    });
  });

  it('validates traffic splits and sends the deployment with its annotations', async () => {
    const deferred = { mode: 'deferred', max_delay: 30 } as const;
    const prepared = await output({
      durable_objects: { bindings: [], code_update_strategy: deferred },
    });
    try {
      const invalid = run(() => undefined, {
        type: 'versions.deploy',
        ...target,
        versions: [{ versionId: ACTIVE, percentage: 60 }],
      });
      expect(await invalid.result).toMatchObject({
        status: 1,
        stderr: 'The Cloudflare deployment percentages were invalid.',
      });
      expect(invalid.requests).toEqual([]);

      const versions = [
        { versionId: ACTIVE, percentage: 100 },
        { versionId: UPLOADED, percentage: 0 },
      ];
      const deployed = run(
        ({ method }) => (method === 'POST' ? { id: 'staging' } : undefined),
        {
          type: 'versions.deploy',
          ...target,
          versions,
          message: 'void:metadata',
          bypassDeploymentChecks: true,
        },
        prepared,
      );
      expect(await deployed.result).toMatchObject({ status: 0, data: { id: 'staging' } });
      const [request] = deployed.requests;
      expect(`${request.method} ${request.path}?${request.query}`).toBe(
        `POST ${SCRIPTS}/deployments?force=true`,
      );
      expect(request.json).toEqual({
        strategy: 'percentage',
        versions: [
          { version_id: ACTIVE, percentage: 100 },
          { version_id: UPLOADED, percentage: 0 },
        ],
        code_update_strategy: deferred,
        annotations: { 'workers/message': 'void:metadata' },
      });
    } finally {
      await prepared.dispose();
    }
  });
});

describe('versions', () => {
  const page = (first: number, length = 10) =>
    Array.from({ length }, (_, index) => ({
      id: `v${first + index}`,
      number: first + index,
      annotations: { 'workers/message': `m${first + index}` },
    }));

  it('returns the ten most recent versions oldest first, from either list order', async () => {
    // Oldest first: pages run 1-10, 11-20, 21-23.
    const ascending = run(
      ({ query }) => ({ 1: page(1), 2: page(11), 3: page(21, 3) })[Number(query.get('page'))],
      { type: 'versions.list', ...target },
    );
    const result = await ascending.result;
    expect((result.data as Array<{ number: number }>).map(({ number }) => number)).toEqual([
      14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
    ]);
    expect(ascending.requests.map(({ path, query }) => `${path}?${query}`)).toEqual([
      `${WORKERS}/versions?page=1&per_page=10`,
      `${WORKERS}/versions?page=2&per_page=10`,
      `${WORKERS}/versions?page=3&per_page=10`,
    ]);
    // Newest first: the first page already holds the most recent ten.
    const descending = run(
      ({ query }) => (query.get('page') === '1' ? page(14).reverse() : page(4).reverse()),
      { type: 'versions.list', ...target },
    );
    expect(((await descending.result).data as Array<{ id: string }>)[0]).toMatchObject({
      id: 'v14',
      annotations: { 'workers/message': 'm14' },
    });
  });

  it('marks a version list whose pages overlap as a changed history', async () => {
    // A write between the reads moved page 2 up to overlap page 1.
    const { result } = run(({ query }) => (query.get('page') === '1' ? page(5) : page(10)), {
      type: 'versions.list',
      ...target,
    });
    expect(await result).toMatchObject({
      status: 1,
      stderr: 'The Cloudflare Worker version history changed during inspection.',
      failure: 'version-history-changed',
    });
  });

  it('views a version with its resources and, on request, its modules', async () => {
    const resources = {
      bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }],
      script: { handlers: ['fetch'] },
      script_runtime: { usage_model: 'standard' },
    };
    const { result, requests } = run(
      ({ path }) =>
        path.startsWith(SCRIPTS)
          ? { id: ACTIVE, resources }
          : { id: ACTIVE, number: 3, main_module: 'index.js', modules: [] },
      { type: 'versions.view', ...target, versionId: ACTIVE, includeSource: true },
    );
    expect((await result).data).toEqual({
      id: ACTIVE,
      number: 3,
      main_module: 'index.js',
      modules: [],
      // Cloudflare omits `bindings` for a version that has none.
      bindings: [],
      resources,
    });
    expect(requests.map(({ path, query }) => `${path}?${query}`).sort()).toEqual([
      `${SCRIPTS}/versions/${ACTIVE}?`,
      `${WORKERS}/versions/${ACTIVE}?include=modules`,
    ]);
  });
});

/** A fake Workers API for uploads: assets in one bucket each, then the version. */
function uploadRoute(
  options: { settings?: Array<{ name: string; type: string }>; active?: Array<unknown> } = {},
) {
  return (request: FakeCloudflareRequest) => {
    const { method, path, json } = request;
    if (path.endsWith('/assets-upload-session')) {
      const manifest = (json as { manifest: Record<string, { hash: string }> }).manifest;
      return {
        jwt: 'asset-token',
        buckets: Object.values(manifest).map(({ hash }) => [hash]),
      };
    }
    if (path.endsWith('/workers/assets/upload')) {
      return request.headers.get('authorization') === 'Bearer asset-token'
        ? { jwt: 'completion-token' }
        : undefined;
    }
    if (method === 'GET' && path === `${SCRIPTS}/settings`) {
      return { bindings: options.settings ?? [] };
    }
    if (method === 'GET' && path === `${WORKERS}/versions/${ACTIVE}`) {
      return { id: ACTIVE, bindings: options.active ?? [] };
    }
    if (method === 'POST' && path === `/accounts/${ACCOUNT}/workers/workers`) {
      return cloudflareApiFailure(409, 10_014, 'A Worker with this name already exists');
    }
    if (method === 'POST' && path === `${WORKERS}/versions`) {
      // `urls` lists every URL serving the version; the preview URL is the one named for it.
      return {
        id: UPLOADED,
        urls: [
          'https://void-test.example.workers.dev',
          'https://22222222-void-test.example.workers.dev',
        ],
      };
    }
    return undefined;
  };
}

function uploadBody(requests: Array<FakeCloudflareRequest>) {
  const upload = requests.find(
    ({ method, path }) => method === 'POST' && path === `${WORKERS}/versions`,
  );
  expect(upload).toBeDefined();
  return { request: upload!, body: upload!.json as Record<string, unknown> };
}

describe('uploads', () => {
  it('uploads a version through the Workers API, keeping the latest secrets', async () => {
    const prepared = await output(
      {
        secrets: { required: ['AUTH_SECRET'] },
        vars: { MODE: 'production' },
        keep_vars: true,
        assets: { directory: '../client', binding: 'ASSETS', not_found_handling: 'none' },
      },
      true,
    );
    try {
      const assets = getWorkerAssetsDir(prepared.directory);
      const text = '→ × –';
      await mkdir(join(assets, 'docs/guides'), { recursive: true });
      await writeFile(join(assets, 'llms.txt'), text);
      await writeFile(join(assets, 'docs/guides/start.md'), text);
      await writeFile(join(assets, 'sitemap.xml'), '<urlset/>');
      const { result, requests } = run(
        uploadRoute({
          settings: [
            { name: 'AUTH_SECRET', type: 'secret_text' },
            { name: 'SIGNING_KEY', type: 'secret_key' },
            { name: 'DASHBOARD_VAR', type: 'plain_text' },
            { name: 'MODE', type: 'plain_text' },
          ],
        }),
        { type: 'versions.upload', ...target, message: 'void:metadata' },
        prepared,
      );
      expect(await result).toEqual({
        status: 0,
        stdout: '',
        stderr: '',
        data: {
          versionId: UPLOADED,
          previewUrl: 'https://22222222-void-test.example.workers.dev',
        },
      });
      // An app without paid features makes no Container, Workflow or entitlement request.
      expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
        `GET ${SCRIPTS}/settings`,
        `POST ${SCRIPTS}/assets-upload-session`,
        ...Array(8).fill(`POST /accounts/${ACCOUNT}/workers/assets/upload`),
        `POST ${WORKERS}/versions`,
      ]);
      const { request, body } = uploadBody(requests);
      expect(request.query.get('deploy')).toBeNull();
      expect(body.bindings).toEqual(
        expect.arrayContaining([
          { name: 'MODE', type: 'plain_text', text: 'production' },
          { name: 'ASSETS', type: 'assets' },
          // No version: Cloudflare inherits from the latest version, as cf's keep_bindings did.
          { name: 'AUTH_SECRET', type: 'inherit' },
          { name: 'SIGNING_KEY', type: 'inherit' },
          { name: 'DASHBOARD_VAR', type: 'inherit' },
        ]),
      );
      expect(body.bindings).toHaveLength(5);
      expect(body.annotations).toEqual({ 'workers/message': 'void:metadata' });
      expect(body.assets).toEqual({
        jwt: 'completion-token',
        config: { not_found_handling: 'none' },
      });
      expect(body.modules).toEqual([
        {
          name: 'index.js',
          content_type: 'application/javascript+module',
          content_base64: Buffer.from(
            'export default { fetch: () => new Response("ok") };',
          ).toString('base64'),
        },
      ]);

      // Assets are hashed with BLAKE3, so the first native deploy after this re-uploads them.
      const session = requests.find(({ path }) => path.endsWith('/assets-upload-session'));
      const manifest = (session!.json as { manifest: Record<string, { hash: string }> }).manifest;
      const html = Buffer.from('<h1>Public</h1>');
      expect(manifest['/index.html']).toEqual({
        hash: cloudflareAssetHash(html, '.html', createHasher),
        size: html.byteLength,
      });
      expect(Object.keys(manifest).sort()).toEqual([
        '/docs/guides/start.md',
        '/image.png',
        '/index.html',
        '/llms.txt',
        '/module.js',
        '/opaque.unknown',
        '/sitemap.xml',
        '/style.css',
      ]);
      const files = new Map<string, File>();
      for (const upload of requests) {
        if (!upload.path.endsWith('/assets/upload')) {
          continue;
        }
        for (const [hash, file] of upload.form!.entries()) {
          files.set(hash, file as File);
        }
      }
      for (const [path, type] of [
        ['/llms.txt', 'text/plain; charset=utf-8'],
        ['/docs/guides/start.md', 'text/markdown; charset=utf-8'],
      ]) {
        const file = files.get(manifest[path].hash);
        expect(file?.type, path).toBe(type);
        expect(await file!.text()).toBe(Buffer.from(text).toString('base64'));
      }
      expect(files.get(manifest['/index.html'].hash)?.type).toBe('text/html; charset=utf-8');
      expect(files.get(manifest['/style.css'].hash)?.type).toBe('text/css; charset=utf-8');
      expect(files.get(manifest['/module.js'].hash)?.type).toBe('text/javascript; charset=utf-8');
      expect(files.get(manifest['/sitemap.xml'].hash)?.type).toBe('application/xml');
      expect(files.get(manifest['/image.png'].hash)?.type).toBe('image/png');
      expect(files.get(manifest['/opaque.unknown'].hash)?.type).toBe('application/null');
    } finally {
      await prepared.dispose();
    }
  });

  it('inherits secrets from the live version once they are pinned', async () => {
    const prepared = await output({
      secrets: { required: ['AUTH_SECRET'] },
      keep_vars: true,
    });
    try {
      const pin = createActiveSecretPinner({
        output: prepared,
        handoffPending: false,
        requiredNames: ['AUTH_SECRET'],
      });
      expect(
        await pin!(ACTIVE, [
          { name: 'AUTH_SECRET', type: 'secret_text' },
          { name: 'KEY', type: 'secret_key' },
        ]),
      ).toBe(true);
      const { result, requests } = run(
        uploadRoute({
          active: [
            { name: 'AUTH_SECRET', type: 'secret_text' },
            { name: 'KEY', type: 'secret_key' },
            { name: 'DASHBOARD_VAR', type: 'plain_text' },
            // A secret the deploy did not pin stays out.
            { name: 'UNPINNED', type: 'secret_text' },
          ],
        }),
        { type: 'versions.upload', ...target },
        prepared,
      );
      expect((await result).status).toBe(0);
      expect(requests.some(({ path }) => path.endsWith('/settings'))).toBe(false);
      expect(uploadBody(requests).body.bindings).toEqual([
        { name: 'AUTH_SECRET', type: 'inherit', version_id: ACTIVE },
        { name: 'KEY', type: 'inherit', version_id: ACTIVE },
        { name: 'DASHBOARD_VAR', type: 'inherit', version_id: ACTIVE },
      ]);
    } finally {
      await prepared.dispose();
    }
  });

  it('retries a version upload that a gateway refused, as cf did', async () => {
    const prepared = await output({});
    try {
      const route = uploadRoute();
      let refused = 0;
      const { result, requests } = run(
        (request) => {
          if (request.method === 'POST' && request.path === `${WORKERS}/versions` && refused < 2) {
            refused++;
            return new Response('<html><head><title>502 Bad Gateway</title></head></html>', {
              status: 502,
            });
          }
          return route(request);
        },
        { type: 'versions.upload', ...target },
        prepared,
        { retry: { attempts: 3, baseDelayMs: 1, maxDelayMs: 1 } },
      );
      expect(await result).toMatchObject({ status: 0, data: { versionId: UPLOADED } });
      expect(
        requests.filter(({ method, path }) => method === 'POST' && path === `${WORKERS}/versions`),
      ).toHaveLength(3);
    } finally {
      await prepared.dispose();
    }
  });

  it('fails a version upload to a missing Worker before sending any asset', async () => {
    const prepared = await output(
      { assets: { directory: '../client', binding: 'ASSETS', not_found_handling: 'none' } },
      true,
    );
    try {
      const route = uploadRoute();
      const { result, requests } = run(
        (request) =>
          request.method === 'GET' && request.path === `${SCRIPTS}/settings`
            ? cloudflareApiFailure(404, 10_007, 'This Worker does not exist')
            : route(request),
        { type: 'versions.upload', ...target },
        prepared,
      );
      // The deploy bootstraps a first deployment on this result, which uploads the assets once.
      expect(await result).toMatchObject({ status: 1, errorCode: 10_007, failure: 'not-found' });
      expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
        `GET ${SCRIPTS}/settings`,
      ]);
    } finally {
      await prepared.dispose();
    }
  });

  it('inherits a declared secret that has no value, and explains when Cloudflare has none', async () => {
    const prepared = await output({ secrets: { required: ['AUTH_SECRET'] } });
    try {
      const route = uploadRoute();
      const { result, requests } = run(
        (request) =>
          request.method === 'POST' && request.path === `${WORKERS}/versions`
            ? cloudflareApiFailure(
                400,
                10_057,
                "Uncaught Error: inherit binding 'AUTH_SECRET' is invalid: no binding with this name exists",
              )
            : route(request),
        { type: 'versions.upload', ...target },
        prepared,
      );
      expect(await result).toMatchObject({
        status: 1,
        stderr:
          'The following required secrets have not been set: AUTH_SECRET\nUse `void secret put <NAME>` to set each one, then deploy again.\nSee https://developers.cloudflare.com/workers/configuration/secrets/#secrets-on-deployed-workers for more information.',
      });
      // As cf did, the secret is sent as an inherited binding and Cloudflare decides.
      expect(uploadBody(requests).body.bindings).toEqual([
        { name: 'AUTH_SECRET', type: 'inherit' },
      ]);
    } finally {
      await prepared.dispose();
    }
  });

  async function uploadedRuleFiles(
    assetsIgnore?: string,
    framework = true,
  ): Promise<Array<[string, string]>> {
    const prepared = await output({ assets: { directory: '../client', binding: 'ASSETS' } }, true);
    prepared.forwardAssetRedirects = framework;
    try {
      const assets = getWorkerAssetsDir(prepared.directory);
      await writeFile(join(assets, '_redirects'), '/old /new 301\n');
      await writeFile(join(assets, '_headers'), '/*\n  X-Test: 1\n');
      if (assetsIgnore !== undefined) {
        await writeFile(join(assets, '.assetsignore'), assetsIgnore);
      }
      const { result, requests } = run(
        uploadRoute(),
        { type: 'versions.upload', ...target },
        prepared,
      );
      expect((await result).status).toBe(0);
      const modules = uploadBody(requests).body.modules as Array<{
        name: string;
        content_base64: string;
      }>;
      return modules
        .filter(({ name }) => name.startsWith('_'))
        .map(({ name, content_base64 }) => [
          name,
          Buffer.from(content_base64, 'base64').toString(),
        ]);
    } finally {
      await prepared.dispose();
    }
  }

  it("sends a framework build's asset rule files _headers and _redirects, as cf did", async () => {
    expect(await uploadedRuleFiles()).toEqual([
      ['_headers', '/*\n  X-Test: 1\n'],
      ['_redirects', '/old /new 301\n'],
    ]);
  });

  it("leaves out a plain Void app's _redirects, which its Worker already applies", async () => {
    expect(await uploadedRuleFiles(undefined, false)).toEqual([['_headers', '/*\n  X-Test: 1\n']]);
  });

  it('leaves out a rule file that .assetsignore lists', async () => {
    expect(await uploadedRuleFiles('_redirects\n')).toEqual([['_headers', '/*\n  X-Test: 1\n']]);
  });

  it('creates the Worker before deploying a version to all traffic', async () => {
    const prepared = await output({
      workers_dev: false,
      preview_urls: true,
    });
    try {
      const { result, requests } = run(
        uploadRoute(),
        { type: 'worker.deploy', ...target, message: 'first' },
        prepared,
      );
      expect((await result).status).toBe(0);
      expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
        `POST /accounts/${ACCOUNT}/workers/workers`,
        `GET ${SCRIPTS}/settings`,
        `POST ${WORKERS}/versions`,
      ]);
      // A 409 means the Worker exists, perhaps created by a concurrent deploy.
      expect(requests[0].json).toEqual({
        name: 'void-test',
        subdomain: { enabled: false, previews_enabled: true },
      });
      const { request, body } = uploadBody(requests);
      expect(request.query.get('deploy')).toBe('true');
      expect(body).not.toHaveProperty('code_update_strategy');
    } finally {
      await prepared.dispose();
    }
  });

  it.each([
    { worker: 'existing', strategy: { mode: 'deferred', max_delay: 30 } },
    { worker: 'new', strategy: { mode: 'immediate' } },
  ] as const)(
    'skips the update strategy only on atomic uploads for a $worker Worker',
    async ({ worker, strategy }) => {
      const prepared = await output({
        durable_objects: { bindings: [], code_update_strategy: strategy },
      });
      const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
      try {
        const route = uploadRoute();
        const { result, requests } = run(
          (request) =>
            worker === 'new' && request.path === `/accounts/${ACCOUNT}/workers/workers`
              ? { name: target.workerName }
              : route(request),
          { type: 'worker.deploy', ...target },
          prepared,
        );
        expect((await result).status).toBe(0);
        const { request, body } = uploadBody(requests);
        expect(request.query.get('deploy')).toBe('true');
        expect(body).not.toHaveProperty('code_update_strategy');
        expect(warn).toHaveBeenCalledWith(
          expect.stringMatching(/code_update_strategy.*atomic.*default/i),
          { output: process.stderr },
        );

        const staged = run(
          () => ({ id: 'next' }),
          {
            type: 'versions.deploy',
            ...target,
            versions: [{ versionId: UPLOADED, percentage: 100 }],
          },
          prepared,
        );
        expect((await staged.result).status).toBe(0);
        expect(staged.requests[0].json).toMatchObject({ code_update_strategy: strategy });
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
        await prepared.dispose();
      }
    },
  );

  it('uploads the scope of a rate limiter', async () => {
    const limiter = { namespace_id: '1001', simple: { limit: 10, period: 60 } };
    const prepared = await output({
      ratelimits: [
        { name: 'LIMITER', ...limiter },
        { name: 'GLOBAL_LIMITER', ...limiter, scope: 'global' },
      ],
    });
    try {
      const { result, requests } = run(
        uploadRoute(),
        { type: 'versions.upload', ...target, message: 'void:metadata' },
        prepared,
      );
      expect((await result).status).toBe(0);
      const bindings = uploadBody(requests).body.bindings;
      expect(bindings).toContainEqual({ type: 'ratelimit', name: 'LIMITER', ...limiter });
      expect(bindings).toContainEqual({
        type: 'ratelimit',
        name: 'GLOBAL_LIMITER',
        ...limiter,
        scope: 'global',
      });
    } finally {
      await prepared.dispose();
    }
  });

  it.each([
    [{ binding: 'EVENTS', stream: 'stream-1' }, 0],
    [{ binding: 'EVENTS' }, 1],
  ])('uploads a pipeline only with a stream: %o', async (pipeline, status) => {
    const prepared = await output({ pipelines: [pipeline] });
    try {
      const { result, requests } = run(
        uploadRoute(),
        { type: 'versions.upload', ...target, message: 'void:metadata' },
        prepared,
      );
      const done = await result;
      expect(done.status).toBe(status);
      if (status === 0) {
        expect(uploadBody(requests).body.bindings).toContainEqual({
          type: 'pipelines',
          name: 'EVENTS',
          stream: 'stream-1',
        });
      } else {
        expect(done.stderr).toContain('The EVENTS entry of cloudflare.pipelines');
        expect(requests.some(({ path }) => path === `${WORKERS}/versions`)).toBe(false);
      }
    } finally {
      await prepared.dispose();
    }
  });

  describe('Vectorize indexes', () => {
    const INDEXES = `/accounts/${ACCOUNT}/vectorize/v2/indexes`;
    const settings = {
      dimensions: 768,
      metric: 'cosine',
      metadata_indexes: { category: 'string' },
    };

    /** Uploads a Worker that binds `products` and returns its Vectorize requests, in order. */
    async function upload(
      entry: Record<string, unknown>,
      answer: (request: FakeCloudflareRequest) => unknown,
      others: ReadonlyArray<Record<string, unknown>> = [],
    ) {
      const prepared = await output({
        vectorize: [...others, { binding: 'PRODUCTS', index_name: 'products', ...entry }],
      });
      try {
        const { result, requests } = run(
          (request) =>
            request.path.startsWith(INDEXES) ? answer(request) : uploadRoute()(request),
          { type: 'versions.upload', ...target, message: 'void:metadata' },
          prepared,
        );
        const { status, stderr } = await result;
        const body = requests.find(
          ({ method, path }) => method === 'POST' && path === `${WORKERS}/versions`,
        )?.json as { bindings?: unknown } | undefined;
        return {
          status,
          stderr,
          bindings: body?.bindings,
          asked: requests
            .filter(({ path }) => path.startsWith(INDEXES))
            .map(({ method, path, json }) => [method, path.slice(INDEXES.length), json]),
        };
      } finally {
        await prepared.dispose();
      }
    }

    it('creates a missing index and its metadata indexes before the upload', async () => {
      let created: unknown;
      const sent = await upload(settings, ({ method, path, json }) => {
        if (method === 'POST') {
          created ??= json;
          return { mutationId: 'm' };
        }
        if (path.endsWith('/list')) {
          return { metadataIndexes: [] };
        }
        return created ?? cloudflareApiFailure(404, 3000, 'vectorize.index.not_found');
      });
      expect(sent).toMatchObject({ status: 0 });
      expect(sent.asked.filter(([method]) => method === 'POST')).toEqual([
        ['POST', '', { name: 'products', config: { dimensions: 768, metric: 'cosine' } }],
        [
          'POST',
          '/products/metadata_index/create',
          { propertyName: 'category', indexType: 'string' },
        ],
      ]);
      expect(sent.bindings).toContainEqual({
        type: 'vectorize',
        name: 'PRODUCTS',
        index_name: 'products',
      });
    });

    it('only adds the metadata indexes an existing index lacks', async () => {
      const sent = await upload(
        { ...settings, metadata_indexes: { category: 'string', price: 'number' } },
        ({ method, path }) =>
          path.endsWith('/list')
            ? { metadataIndexes: [{ propertyName: 'category', indexType: 'String' }] }
            : method === 'GET'
              ? { name: 'products', config: { dimensions: 768, metric: 'cosine' } }
              : { mutationId: 'm' },
      );
      expect(sent).toMatchObject({ status: 0 });
      expect(sent.asked.filter(([method]) => method === 'POST')).toEqual([
        ['POST', '/products/metadata_index/create', { propertyName: 'price', indexType: 'number' }],
      ]);
    });

    it('stops when the index was created with other dimensions', async () => {
      const sent = await upload(settings, () => ({
        name: 'products',
        config: { dimensions: 1024, metric: 'cosine' },
      }));
      expect(sent).toMatchObject({ status: 1, bindings: undefined });
      expect(sent.stderr).toContain('created with 1024 dimensions');
      expect(sent.stderr).toContain('Set a new `index_name`');
    });

    it('creates nothing when any index or property conflicts', async () => {
      const missing = { binding: 'NEW', index_name: 'new', dimensions: 768, metric: 'cosine' };
      const sent = await upload(
        { ...settings, metadata_indexes: { price: 'string', category: 'number' } },
        ({ path }) =>
          path.endsWith('/new')
            ? cloudflareApiFailure(404, 3000, 'vectorize.index.not_found')
            : path.endsWith('/list')
              ? { metadataIndexes: [{ propertyName: 'category', indexType: 'String' }] }
              : { name: 'products', config: { dimensions: 768, metric: 'cosine' } },
        [missing],
      );
      expect(sent).toMatchObject({ status: 1, bindings: undefined });
      expect(sent.stderr).toContain('"category" as a string');
      expect(sent.asked.filter(([method]) => method === 'POST')).toEqual([]);
    });

    it('creates an index once for all entries that name it', async () => {
      const sent = await upload(
        { ...settings, metadata_indexes: { price: 'number' } },
        ({ method, path }) =>
          method === 'POST'
            ? { mutationId: 'm' }
            : path.endsWith('/list')
              ? { metadataIndexes: [] }
              : cloudflareApiFailure(404, 3000, 'vectorize.index.not_found'),
        [
          { binding: 'FILTERED', index_name: 'products', ...settings },
          { binding: 'BOUND', index_name: 'products' },
        ],
      );
      expect(sent).toMatchObject({ status: 0 });
      expect(sent.asked).toEqual([
        ['GET', '/products', undefined],
        ['POST', '', { name: 'products', config: { dimensions: 768, metric: 'cosine' } }],
        ...[
          { propertyName: 'category', indexType: 'string' },
          { propertyName: 'price', indexType: 'number' },
        ].map((metadata) => ['POST', '/products/metadata_index/create', metadata]),
      ]);
      const bound = (sent.bindings as Array<{ type: string; name: string }>).filter(
        ({ type }) => type === 'vectorize',
      );
      expect(bound.map(({ name }) => name).sort()).toEqual(['BOUND', 'FILTERED', 'PRODUCTS']);
    });

    it.each([
      ['dimensions', { dimensions: 1024 }],
      ['metric', { metric: 'euclidean' }],
      ['metadata_indexes', { metadata_indexes: { category: 'number' } }],
    ])('refuses two entries for one index with different %s', async (field, other) => {
      await expect(
        upload(settings, () => undefined, [
          { binding: 'OTHER', index_name: 'products', ...settings, ...other },
        ]),
      ).rejects.toThrow(`"products" has entries with different \`${field}\``);
    });

    it.each(['constructor', '__proto__', 'hasOwnProperty'])(
      'leaves an existing metadata index named %s alone',
      async (propertyName) => {
        const sent = await upload(settings, ({ method, path }) =>
          method === 'POST'
            ? { mutationId: 'm' }
            : path.endsWith('/list')
              ? { metadataIndexes: [{ propertyName, indexType: 'String' }] }
              : { name: 'products', config: { dimensions: 768, metric: 'cosine' } },
        );
        expect(sent).toMatchObject({ status: 0 });
        expect(sent.asked.filter(([method]) => method === 'POST')).toHaveLength(1);
      },
    );

    const conflicting = {
      vectorizeIndexes: [
        {
          binding: 'PRODUCTS',
          indexName: 'products',
          settings: { dimensions: 768, metric: 'cosine' as const },
        },
      ],
    };
    const inAnotherSize = { name: 'products', config: { dimensions: 1024, metric: 'cosine' } };

    it('writes nothing before it refuses to deploy a new Worker', async () => {
      const prepared = await output();
      try {
        const { result, requests } = run(
          (request) =>
            request.path.startsWith(INDEXES)
              ? inAnotherSize
              : request.path === `/accounts/${ACCOUNT}/workers/workers`
                ? { name: target.workerName }
                : uploadRoute()(request),
          { type: 'worker.deploy', ...target },
          { ...prepared, ...conflicting },
        );
        expect((await result).stderr).toContain('created with 1024 dimensions');
        expect(requests.filter(({ method }) => method !== 'GET')).toEqual([]);
      } finally {
        await prepared.dispose();
      }
    });

    it('writes nothing before it refuses to deploy a Preview', async () => {
      const root = await mkdtemp(join(tmpdir(), 'void-preview-vectorize-'));
      roots.push(root);
      await mkdir(join(root, 'public'));
      await writeFile(join(root, 'public/index.html'), '<h1>Preview</h1>');
      await writeFile(join(root, 'index.js'), 'export default { fetch: () => new Response() };');
      const configPath = join(root, 'wrangler.json');
      await writeFile(
        configPath,
        JSON.stringify({
          name: target.workerName,
          compatibility_date: '2026-09-29',
          main: 'index.js',
          assets: { binding: 'ASSETS' },
        }),
      );
      const prepared = await prepareCfStaticBuildOutput({
        projectRoot: root,
        configPath,
        assetsDirectory: join(root, 'public'),
        accountId: ACCOUNT,
        isPreview: true,
      });
      try {
        const { result, requests } = run(
          (request) =>
            request.path.startsWith(INDEXES)
              ? inAnotherSize
              : request.method === 'GET'
                ? cloudflareApiFailure(404, 10_025, 'Preview not found')
                : { id: 'preview-id', name: 'feature', urls: [] },
          { type: 'previews.deploy', ...target, previewName: 'feature' },
          { ...prepared!, ...conflicting },
        );
        expect((await result).stderr).toContain('created with 1024 dimensions');
        expect(requests.filter(({ method }) => method !== 'GET')).toEqual([]);
      } finally {
        await prepared!.dispose();
      }
    });

    it('stops for an entry without an index name', async () => {
      await expect(upload({ index_name: undefined }, () => undefined)).rejects.toThrow(
        '"PRODUCTS" needs an `index_name`',
      );
    });

    it('names the permission when the credential cannot reach Vectorize', async () => {
      const sent = await upload(settings, () =>
        cloudflareApiFailure(403, 10_000, 'Authentication error'),
      );
      expect(sent).toMatchObject({ status: 1, bindings: undefined });
      expect(sent.stderr).toContain('Account → Vectorize → Write');
    });

    it('asks nothing when the config leaves the index to the user', async () => {
      const sent = await upload({}, () => undefined);
      expect(sent).toMatchObject({ status: 0, asked: [] });
    });
  });

  describe('AI Search namespaces', () => {
    const NAMESPACES = `/accounts/${ACCOUNT}/ai-search/namespaces`;
    const missing = () => cloudflareApiFailure(404, 7063, 'namespace_not_found');

    /** Uploads a Worker that binds `namespaces` and returns its AI Search requests. */
    async function upload(
      namespaces: ReadonlyArray<string>,
      answer: (request: FakeCloudflareRequest) => unknown,
      version?: () => unknown,
    ) {
      const prepared = await output({
        ai_search_namespaces: namespaces.map((namespace, index) => ({
          binding: `SEARCH_${index}`,
          namespace,
        })),
      });
      try {
        const { result, requests } = run(
          (request) =>
            request.path.startsWith(NAMESPACES)
              ? answer(request)
              : version && request.path === `${WORKERS}/versions`
                ? version()
                : uploadRoute()(request),
          { type: 'versions.upload', ...target, message: 'void:metadata' },
          prepared,
        );
        const { status, stderr } = await result;
        const calls = requests.map(({ method, path }) => `${method} ${path}`);
        return {
          status,
          stderr,
          asked: calls.filter((call) => call.includes('/ai-search/')),
          created: requests
            .filter(({ method, path }) => method === 'POST' && path === NAMESPACES)
            .map(({ json }) => json),
          uploaded: calls.includes(`POST ${WORKERS}/versions`),
        };
      } finally {
        await prepared.dispose();
      }
    }

    it('creates a missing namespace before the upload, and only that one', async () => {
      const sent = await upload(['chat', 'docs', 'default'], ({ method, path }) =>
        method === 'GET' && path.endsWith('/chat') ? missing() : { name: 'any' },
      );
      expect(sent).toMatchObject({ status: 0, uploaded: true, created: [{ name: 'chat' }] });
      // Every account has the default namespace.
      expect(sent.asked).toEqual([
        `GET ${NAMESPACES}/chat`,
        `POST ${NAMESPACES}`,
        `GET ${NAMESPACES}/docs`,
      ]);
    });

    it('accepts a namespace another deploy creates first', async () => {
      const sent = await upload(['chat'], ({ method }) =>
        method === 'GET' ? missing() : cloudflareApiFailure(409, 7064, 'namespace_already_exists'),
      );
      expect(sent).toMatchObject({ status: 0, uploaded: true });
    });

    it('names the permission when the credential cannot create it', async () => {
      const sent = await upload(['chat'], ({ method }) =>
        method === 'GET' ? missing() : cloudflareApiFailure(403, 10_000, 'Authentication error'),
      );
      expect(sent).toMatchObject({ status: 1, uploaded: false });
      expect(sent.stderr).toContain('Account → AI Search → Write');
    });

    it('says when the account has no namespace left, not that a permission is missing', async () => {
      const sent = await upload(['chat'], ({ method }) =>
        method === 'GET' ? missing() : cloudflareApiFailure(403, 7062, 'max_namespaces_reached'),
      );
      expect(sent).toMatchObject({ status: 1, uploaded: false });
      expect(sent.stderr).toContain('100 AI Search namespaces');
      expect(sent.stderr).not.toContain('Write');
    });

    it('explains a refused upload when it could not check the namespace', async () => {
      const sent = await upload(
        ['chat'],
        () => cloudflareApiFailure(403, 10_000, 'Authentication error'),
        () => cloudflareApiFailure(400, 10_021, 'namespace chat not found'),
      );
      expect(sent.status).toBe(1);
      expect(sent.stderr).toContain('namespace chat not found');
      expect(sent.stderr).toContain('Account → AI Search → Write');
    });

    it('still uploads with a credential that cannot read AI Search', async () => {
      const sent = await upload(['chat'], () =>
        cloudflareApiFailure(403, 10_000, 'Authentication error'),
      );
      expect(sent).toMatchObject({ status: 0, uploaded: true, created: [] });
    });

    it('asks nothing for a Worker without the binding', async () => {
      const sent = await upload([], () => undefined);
      expect(sent).toMatchObject({ status: 0, uploaded: true, asked: [] });
    });
  });

  it('refuses an assets directory other than the prepared one', async () => {
    const prepared = await output();
    try {
      const { result } = run(
        uploadRoute(),
        { type: 'versions.upload', ...target, assetsDirectory: '/elsewhere' },
        prepared,
      );
      expect(await result).toMatchObject({
        status: 1,
        stderr: 'The Cloudflare version upload target changed.',
      });
    } finally {
      await prepared.dispose();
    }
  });

  it('stages a prebuilt platform Worker from its config', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-worker-ops-'));
    roots.push(root);
    await writeFile(join(root, 'worker.js'), 'export default { fetch() {} };');
    await writeFile(
      join(root, 'wrangler.json'),
      JSON.stringify({
        name: 'void-test',
        account_id: ACCOUNT,
        main: 'worker.js',
        no_bundle: true,
        compatibility_date: '2026-09-29',
      }),
    );
    const { result, requests } = run(
      uploadRoute(),
      {
        type: 'versions.upload',
        configPath: 'wrangler.json',
      },
      undefined,
      { root },
    );
    expect((await result).status).toBe(0);
    expect(uploadBody(requests).body).toMatchObject({
      main_module: 'index.js',
      compatibility_date: '2026-09-29',
      modules: [
        {
          name: 'index.js',
          content_base64: Buffer.from('export default { fetch() {} };').toString('base64'),
        },
      ],
    });
  });
});

describe('exports', () => {
  it('converts Container and transfer exports as cf does', () => {
    // Order and field names must match cf's wire format, including Workflow settings.
    expectSameJson(
      exportsFromOutput(
        {
          Flow: {
            type: 'workflow',
            name: 'flow',
            defaultRetention: { successRetention: 1, errorRetention: '2 days' },
          },
          Box: { type: 'durable-object', state: 'created', storage: 'sqlite', container: 'box' },
          Incoming: {
            type: 'durable-object',
            state: 'expecting-transfer',
            storage: 'sqlite',
            transferFrom: 'source-worker',
          },
          Entry: { type: 'worker' },
        },
        [],
      ),
      {
        Entry: { type: 'worker' },
        Box: { type: 'durable-object', storage: 'sqlite', container: 'box' },
        Incoming: {
          type: 'durable-object',
          state: 'expecting-transfer',
          storage: 'sqlite',
          transfer_from: 'source-worker',
        },
        Flow: {
          type: 'workflow',
          name: 'flow',
          default_retention: { success_retention: 1, error_retention: '2 days' },
        },
      },
    );
    expect(exportsFromOutput({}, [])).toBeUndefined();
  });
});

it.each([
  ['https://api.cloudflare.com/client/v4', {}, 'registry.cloudflare.com'],
  ['https://api.fed.cloudflare.com/client/v4', {}, 'registry.fed.cloudflare.com'],
  ['https://api.staging.cloudflare.com/client/v4', {}, 'staging.registry.cloudflare.com'],
  ['http://127.0.0.1:8787/client/v4', {}, 'registry.cloudflare.com'],
  [
    'https://api.cloudflare.com/client/v4',
    { CLOUDFLARE_CONTAINER_REGISTRY: 'registry.example.test' },
    'registry.example.test',
  ],
])('pushes images for %s to the registry wrangler uses', (apiBaseUrl, env, registry) => {
  expect(cloudflareContainerRegistry(apiBaseUrl, env)).toBe(registry);
});

it('provisions a sandbox without named images only on a full deploy', async () => {
  const container = { name: 'sandbox', class_name: 'Sandbox' };
  const binding = { name: 'SANDBOX', class_name: 'Sandbox' };
  const prepared = await output({
    durable_objects: { bindings: [binding] },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['Sandbox'] }],
    containers: [{ ...container, scheduling_policy: 'durable_object' }],
  });
  try {
    const candidate = run(uploadRoute(), { type: 'versions.upload', ...target }, prepared);
    expect((await candidate.result).stderr).toContain('cf deploy --prebuilt');
    expect(candidate.requests.some(({ method }) => method === 'POST')).toBe(false);
    const namespace = 'c'.repeat(32);
    const bindings = [{ ...binding, type: 'durable_object_namespace', namespace_id: namespace }];
    let application: Record<string, unknown> | undefined;
    const route = (request: FakeCloudflareRequest) => {
      const { method, path, json } = request;
      if (path === `${SCRIPTS}/versions/${UPLOADED}`) {
        return {
          id: UPLOADED,
          resources: {
            bindings,
            script_runtime: { containers: [container] },
          },
        };
      }
      if (path.endsWith(`/containers/applications/${namespace}`)) {
        return application ?? cloudflareApiFailure(404, 1000, 'not found');
      }
      if (method === 'POST' && path.endsWith('/containers/applications')) {
        application = { ...(json as object), id: namespace };
        return application;
      }
      return uploadRoute({ settings: bindings })(request);
    };
    const { result, requests } = run(route, { type: 'worker.deploy', ...target }, prepared);
    expect(await result).toMatchObject({ status: 0, stderr: '' });
    expect(uploadBody(requests).body.containers).toEqual([container]);
    expect(application).toEqual({
      id: namespace,
      name: 'sandbox',
      scheduling_policy: 'durable_object',
      durable_objects: { namespace_id: namespace },
    });
    const next = run(route, { type: 'versions.upload', ...target }, prepared);
    expect(await next.result).toMatchObject({ status: 0, stderr: '' });
    expect(next.requests.filter(({ method }) => method === 'POST').map(({ path }) => path)).toEqual(
      [`${WORKERS}/versions`],
    );
  } finally {
    await prepared.dispose();
  }
});

// The Docker stand-in is an executable script, which Windows does not launch by path.
describe.skipIf(process.platform === 'win32')('Containers', () => {
  it('pushes a local image with docker push to the account registry, then prepares it', async () => {
    const remote = `registry.cloudflare.com/${ACCOUNT}/sandbox@sha256:${'d'.repeat(64)}`;
    const prepared = await output({
      durable_objects: { bindings: [{ name: 'SANDBOX', class_name: 'Sandbox' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['Sandbox'] }],
      containers: [
        {
          name: 'sandbox',
          class_name: 'Sandbox',
          scheduling_policy: 'durable_object',
          images: { default: { image: remote } },
        },
      ],
    });
    try {
      const built = await readBuildOutput(prepared.directory);
      await writeContainerConfig({
        root: prepared.directory,
        directoryName: 'sandbox',
        config: BuildOutputContainerConfigSchema.parse({
          ...built.containers[0].config,
          images: { default: { localReference: 'void-sandbox:fixture' } },
        }),
      });
      const digest = `sha256:${'e'.repeat(64)}`;
      const docker = await stubDocker({
        'image inspect': JSON.stringify([
          `registry.cloudflare.com/${ACCOUNT}/void-sandbox@${digest}`,
        ]),
      });
      const namespace = 'c'.repeat(32);
      let image = '';
      let application: Record<string, unknown> | undefined;
      const { result, requests } = run(
        (request) => {
          const { method, path, json } = request;
          if (path.endsWith('/registries/registry.cloudflare.com/credentials')) {
            return { username: 'v1', password: 'registry-password' };
          }
          if (path.endsWith('/image-preparations')) {
            image = (json as { image: string }).image;
            return { image, status: 'ready' };
          }
          if (path === `${SCRIPTS}/versions/${UPLOADED}`) {
            return {
              id: UPLOADED,
              resources: {
                bindings: [
                  {
                    name: 'SANDBOX',
                    type: 'durable_object_namespace',
                    class_name: 'Sandbox',
                    namespace_id: namespace,
                  },
                ],
                script_runtime: {
                  containers: [
                    { name: 'sandbox', class_name: 'Sandbox', images: { default: image } },
                  ],
                },
              },
            };
          }
          if (path.endsWith(`/containers/applications/${namespace}`)) {
            return application ?? cloudflareApiFailure(404, 1000, 'not found');
          }
          if (method === 'POST' && path.endsWith('/containers/applications')) {
            application = { ...(json as object), id: namespace };
            return application;
          }
          return uploadRoute()(request);
        },
        { type: 'versions.upload', ...target },
        prepared,
      );
      const outcome = await result;
      expect(outcome.stderr).toBe('');
      expect(outcome).toMatchObject({ status: 0, data: { versionId: UPLOADED } });
      expect(image).toBe(`registry.cloudflare.com/${ACCOUNT}/void-sandbox@${digest}`);
      const tagged = `registry.cloudflare.com/${ACCOUNT}/void-sandbox:fixture`;
      // The password reaches `docker login` on stdin only, never as an argument.
      expect(await docker.calls()).toEqual([
        {
          args: ['login', '--password-stdin', '--username', 'v1', 'registry.cloudflare.com'],
          stdin: 'registry-password',
        },
        { args: ['tag', 'void-sandbox:fixture', tagged], stdin: '' },
        { args: ['push', tagged], stdin: '' },
        { args: ['image', 'inspect', tagged, '--format', '{{ json .RepoDigests }}'], stdin: '' },
      ]);
      expect(uploadBody(requests).body.containers).toEqual([
        { name: 'sandbox', class_name: 'Sandbox', images: { default: image } },
      ]);
      expect(application).toMatchObject({
        name: 'sandbox',
        scheduling_policy: 'durable_object',
        durable_objects: { namespace_id: namespace },
      });
    } finally {
      await prepared.dispose();
    }
  });
});

describe('triggers', () => {
  async function snapshot(config: Record<string, unknown>): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'void-worker-triggers-'));
    roots.push(root);
    const path = join(root, 'wrangler.json');
    await writeFile(path, JSON.stringify({ name: 'void-test', account_id: ACCOUNT, ...config }));
    return path;
  }

  it('applies every trigger kind and the Worker settings, as cf triggers deploy did', async () => {
    const configPath = await snapshot({
      workers_dev: false,
      preview_urls: true,
      routes: [
        'example.com/api/*',
        { pattern: 'app.example.com', custom_domain: true, zone_name: 'example.com' },
      ],
      triggers: { crons: ['0 * * * *'] },
      queues: { consumers: [{ queue: 'jobs', max_batch_size: 5, max_batch_timeout: 2 }] },
      workflows: [{ name: 'bound', binding: 'FLOW', class_name: 'Bound' }],
      exports: { Nightly: { type: 'workflow', name: 'nightly', schedules: ['0 3 * * *'] } },
      observability: { enabled: true },
    });
    const { result, requests } = run(
      ({ method, path, query }) => {
        if (method === 'GET' && path === WORKERS) {
          return { subdomain: { enabled: false, url: 'https://void-test.example.workers.dev' } };
        }
        if (method === 'GET' && path === '/zones') {
          return query.get('name') === 'example.com' ? [{ id: 'zone-id' }] : [];
        }
        if (method === 'GET' && path === '/zones/zone-id/workers/routes') {
          return [{ pattern: 'example.com/api/*', script: 'void-test' }];
        }
        if (method === 'GET' && path === `/accounts/${ACCOUNT}/queues`) {
          return [
            {
              queue_id: 'queue-id',
              consumers: [{ type: 'worker', script: 'void-test', consumer_id: 'consumer-id' }],
            },
          ];
        }
        return method === 'GET' ? undefined : {};
      },
      { type: 'triggers.deploy', configPath, ...target },
    );
    expect(await result).toEqual({ status: 0, stdout: '', stderr: '' });
    const sent = new Map(requests.map((request) => [`${request.method} ${request.path}`, request]));
    expect(sent.get(`POST ${SCRIPTS}/subdomain`)?.json).toEqual({
      enabled: false,
      previews_enabled: true,
    });
    expect(
      sent.get(`POST ${SCRIPTS}/subdomain`)?.headers.get('cloudflare-workers-script-api-date'),
    ).toBe('2025-08-01');
    expect(sent.get(`PUT ${SCRIPTS}/routes`)?.json).toEqual([{ pattern: 'example.com/api/*' }]);
    expect(sent.get(`PUT ${SCRIPTS}/domains/records`)?.json).toMatchObject({
      override_scope: true,
      origins: [{ hostname: 'app.example.com', zone_name: 'example.com' }],
    });
    expect(sent.get(`PUT ${SCRIPTS}/schedules`)?.json).toEqual([{ cron: '0 * * * *' }]);
    expect(
      sent.get(`PUT /accounts/${ACCOUNT}/queues/queue-id/consumers/consumer-id`)?.json,
    ).toEqual({
      type: 'worker',
      script_name: 'void-test',
      settings: { batch_size: 5, max_wait_time_ms: 2000 },
    });
    expect(sent.get(`PUT /accounts/${ACCOUNT}/workflows/bound`)?.json).toEqual({
      script_name: 'void-test',
      class_name: 'Bound',
    });
    expect(sent.get(`PUT /accounts/${ACCOUNT}/workflows/nightly`)?.json).toEqual({
      script_name: 'void-test',
      class_name: 'Nightly',
      schedules: [{ cron: '0 3 * * *' }],
    });
    expect(sent.get(`PATCH ${SCRIPTS}/script-settings`)?.json).toMatchObject({
      observability: { enabled: true },
    });
    // No `addresses`: Email Routing is left as it is.
    expect(requests.some(({ path }) => path.includes('/email/'))).toBe(false);
  });

  it('serves a new Worker without routes on workers.dev and keeps what the snapshot omits, as cf did', async () => {
    const configPath = await snapshot({});
    const { result, requests } = run(
      ({ method, path }) =>
        method === 'GET' && path === WORKERS
          ? { subdomain: { enabled: false, url: 'https://void-test.example.workers.dev' } }
          : {},
      { type: 'triggers.deploy', configPath, ...target },
    );
    expect((await result).status).toBe(0);
    expect(requests.map(({ method, path, json }) => [`${method} ${path}`, json])).toEqual([
      [`GET ${WORKERS}`, undefined],
      [`POST ${SCRIPTS}/subdomain`, { enabled: true }],
    ]);
  });

  it('reports each failed trigger kind and keeps the ones that applied', async () => {
    const configPath = await snapshot({
      routes: [],
      triggers: { crons: [] },
      exports: { Nightly: { type: 'workflow', name: 'nightly', schedules: ['0 3 * * *'] } },
    });
    const { result, requests } = run(
      ({ method, path }) => {
        if (method === 'GET' && path === WORKERS) {
          return { subdomain: { enabled: true, url: 'https://void-test.example.workers.dev' } };
        }
        return path.endsWith('/workflows/nightly')
          ? cloudflareApiFailure(400, 10_208, 'Scheduled Workflows need a paid plan')
          : {};
      },
      { type: 'triggers.deploy', configPath, ...target },
    );
    expect(await result).toMatchObject({
      status: 1,
      stderr: `Trigger configuration for "void-test" was only partially updated:

  Workflows:
    - Workflow "nightly": Workflow "nightly" has "schedules" configured, but scheduled Workflows require a paid Workers plan.

Successful trigger changes were not rolled back.`,
    });
    expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      `GET ${WORKERS}`,
      `POST ${SCRIPTS}/subdomain`,
      `PUT ${SCRIPTS}/schedules`,
      `PUT /accounts/${ACCOUNT}/workflows/nightly`,
    ]);
  });

  /** A Worker already serving workers.dev, on an account with a subdomain. */
  function routedWorker(
    zoneRoutes: Array<{ pattern: string; script?: string }>,
    extra: (request: FakeCloudflareRequest) => unknown = () => undefined,
  ) {
    return (request: FakeCloudflareRequest) => {
      const { method, path } = request;
      if (method === 'GET' && path === WORKERS) {
        return { subdomain: { enabled: false, url: 'https://void-test.example.workers.dev' } };
      }
      if (method === 'GET' && path === '/zones') {
        return request.query.get('name') === 'example.com' ? [{ id: 'zone-id' }] : [];
      }
      if (method === 'GET' && path === '/zones/zone-id/workers/routes') {
        return zoneRoutes;
      }
      return extra(request) ?? (method === 'GET' ? undefined : {});
    };
  }

  it('refuses routes another Worker serves, as cf did', async () => {
    const configPath = await snapshot({ workers_dev: false, routes: ['shop.example.com/*'] });
    const { result, requests } = run(
      routedWorker([{ pattern: 'shop.example.com/*', script: 'legacy-shop' }]),
      { type: 'triggers.deploy', configPath, ...target },
    );
    expect(await result).toMatchObject({
      status: 1,
      stderr: `Can't deploy routes that are assigned to another worker.\n"legacy-shop" is already assigned to routes:\n  - shop.example.com/*\n\nUnassign other workers from the routes you want to deploy to, and then try again.\nVisit https://dash.cloudflare.com/${ACCOUNT}/workers/overview to unassign a worker from a route.`,
    });
    expect(requests.some(({ path }) => path === `${SCRIPTS}/routes`)).toBe(false);
  });

  it('adds routes zone by zone when the token lacks All Zones, as cf did', async () => {
    const configPath = await snapshot({
      workers_dev: false,
      routes: ['example.com/api/*', { pattern: 'example.com/new/*', zone_name: 'example.com' }],
    });
    const { result, requests } = run(
      routedWorker([{ pattern: 'example.com/api/*', script: 'void-test' }], ({ method, path }) =>
        method === 'PUT' && path === `${SCRIPTS}/routes`
          ? cloudflareApiFailure(403, 10_000, 'Authentication error')
          : undefined,
      ),
      { type: 'triggers.deploy', configPath, ...target },
    );
    expect(await result).toMatchObject({ status: 0 });
    // The route the Worker already has stays; only the new one is added.
    expect(
      requests
        .filter(({ method, path }) => method === 'POST' && path.startsWith('/zones/'))
        .map(({ path, json }) => [path, json]),
    ).toEqual([
      ['/zones/zone-id/workers/routes', { pattern: 'example.com/new/*', script: 'void-test' }],
    ]);
  });

  it('refuses, zone by zone, a route another Worker serves', async () => {
    // workers.dev changes, so the account-wide ownership check does not run, as in cf.
    const configPath = await snapshot({ workers_dev: false, routes: ['example.com/api/*'] });
    const { result } = run(
      (request) => {
        if (request.method === 'GET' && request.path === WORKERS) {
          return { subdomain: { enabled: true, url: 'https://void-test.example.workers.dev' } };
        }
        return routedWorker(
          [{ pattern: 'example.com/api/*', script: 'other' }],
          ({ method, path }) =>
            method === 'PUT' && path === `${SCRIPTS}/routes`
              ? cloudflareApiFailure(403, 10_000, 'Authentication error')
              : undefined,
        )(request);
      },
      { type: 'triggers.deploy', configPath, ...target },
    );
    expect(await result).toMatchObject({
      status: 1,
      stderr: expect.stringContaining(
        'Routes:\n    - The route with pattern "example.com/api/*" is already associated with another worker called "other".',
      ),
    });
  });

  it('explains how to register a workers.dev subdomain on a fresh account, as cf did', async () => {
    // Without routes or `workers_dev`, the Worker is served on workers.dev.
    const configPath = await snapshot({});
    const { result, requests } = run(
      ({ method, path }) => {
        if (method === 'GET' && path === WORKERS) {
          return { subdomain: { enabled: false } };
        }
        if (path === `/accounts/${ACCOUNT}/workers/subdomain`) {
          return cloudflareApiFailure(404, 10_007, 'This account does not have a subdomain');
        }
        return undefined;
      },
      { type: 'triggers.deploy', configPath, ...target },
    );
    expect(await result).toMatchObject({
      status: 1,
      stderr: `You need to register a workers.dev subdomain before publishing to workers.dev. You can either deploy your Worker to one or more routes with \`cloudflare.routes\` in void.config.ts, or register a workers.dev subdomain here:\nhttps://dash.cloudflare.com/${ACCOUNT}/workers/onboarding`,
    });
    expect(requests.some(({ method }) => method !== 'GET')).toBe(false);
  });

  it('refuses Workflows on an account without a workers.dev subdomain, as cf did', async () => {
    const configPath = await snapshot({
      workers_dev: false,
      routes: [{ pattern: 'app.example.com', custom_domain: true }],
      exports: { Nightly: { type: 'workflow', name: 'nightly' } },
    });
    const { result, requests } = run(
      ({ method, path }) => {
        if (method === 'GET' && path === WORKERS) {
          return { subdomain: { enabled: false } };
        }
        if (path === `/accounts/${ACCOUNT}/workers/subdomain`) {
          return cloudflareApiFailure(404, 10_007, 'This account does not have a subdomain');
        }
        return method === 'GET' ? undefined : {};
      },
      { type: 'triggers.deploy', configPath, ...target },
    );
    expect(await result).toMatchObject({
      status: 1,
      stderr: `Workflows require your account to have a workers.dev subdomain. Register a workers.dev subdomain here:\nhttps://dash.cloudflare.com/${ACCOUNT}/workers/onboarding`,
    });
    expect(requests.some(({ path }) => path.includes('/workflows/'))).toBe(false);
  });

  it('refuses an Email Routing plan that deletes or takes over rules, naming each one', async () => {
    const configPath = await snapshot({ addresses: ['hello@example.com'] });
    const { result, requests } = run(
      ({ method, path }) => {
        if (method === 'GET' && path === WORKERS) {
          return { subdomain: { enabled: true, url: 'https://void-test.example.workers.dev' } };
        }
        if (path.endsWith('/workers/services/void-test')) {
          return { default_environment: { script: { tag: 'worker-tag' } } };
        }
        if (path.endsWith('/email/routing/rules/plan')) {
          return {
            zones: [
              {
                zone_id: 'zone',
                changes: [
                  { type: 'deleted', target: 'old@example.com', remote: { id: 'old' } },
                  { type: 'conflict', target: 'hello@example.com', remote: { id: 'theirs' } },
                ],
              },
            ],
          };
        }
        return method === 'GET' ? undefined : {};
      },
      { type: 'triggers.deploy', configPath, ...target },
    );
    expect(await result).toMatchObject({
      status: 1,
      stderr: [
        'The Worker is deployed, but Email Routing was not changed. Its plan deletes or takes over rules, which a deploy does not do without confirmation:',
        "  - old@example.com: this Worker's rule would be deleted, because the address is no longer in `cloudflare.addresses`",
        '  - hello@example.com: another rule already routes this address, and would be taken over',
        'Delete those rules in the Cloudflare dashboard (Email > Email Routing > Routing rules), or keep their addresses in `cloudflare.addresses`, then deploy again.',
      ].join('\n'),
    });
    expect(requests.some(({ path }) => path.startsWith('/zones/'))).toBe(false);
  });

  it('plans Email Routing for the deployed Worker and applies the plan', async () => {
    const configPath = await snapshot({ addresses: ['hello@example.com', '*@example.com'] });
    const { result, requests } = run(
      ({ method, path }) => {
        if (method === 'GET' && path === WORKERS) {
          return { subdomain: { enabled: true, url: 'https://void-test.example.workers.dev' } };
        }
        if (path.endsWith('/workers/services/void-test')) {
          return { default_environment: { script: { tag: 'worker-tag' } } };
        }
        if (path.endsWith('/email/routing/rules/plan')) {
          return {
            zones: [
              {
                zone_id: 'zone',
                changes: [
                  { type: 'added', target: 'hello@example.com' },
                  { type: 'updated', target: '*@example.com', remote: { id: 'catch' } },
                ],
              },
            ],
          };
        }
        return {};
      },
      { type: 'triggers.deploy', configPath, ...target },
    );
    expect((await result).status).toBe(0);
    const plan = requests.find(({ path }) => path.endsWith('/plan'));
    expect(plan?.json).toEqual({
      owner_worker_tag: 'worker-tag',
      rules: [
        {
          matchers: [{ type: 'literal', field: 'to', value: 'hello@example.com' }],
          actions: [{ type: 'worker', value: ['void-test'] }],
        },
      ],
      catch_all_rules: [
        {
          target: '*@example.com',
          rule: {
            matchers: [{ type: 'all' }],
            actions: [{ type: 'worker', value: ['void-test'] }],
          },
        },
      ],
    });
    expect(requests.map(({ method, path }) => `${method} ${path}`).slice(-2)).toEqual([
      'POST /zones/zone/email/routing/rules',
      'PUT /zones/zone/email/routing/rules/catch_all',
    ]);
  });
});

describe('Previews', () => {
  it('creates a Preview and deploys the prepared output to it as multipart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-worker-preview-'));
    roots.push(root);
    await mkdir(join(root, 'public'));
    await writeFile(join(root, 'public', 'index.html'), '<h1>Preview</h1>');
    await writeFile(
      join(root, 'index.js'),
      'export default { fetch() { return new Response("") } };',
    );
    const configPath = join(root, 'wrangler.json');
    await writeFile(
      configPath,
      JSON.stringify({
        name: 'void-test',
        main: 'index.js',
        compatibility_date: '2026-09-29',
        assets: { binding: 'ASSETS', html_handling: 'auto-trailing-slash' },
        vars: { MODE: 'preview' },
      }),
    );
    const prepared = await prepareCfStaticBuildOutput({
      projectRoot: root,
      configPath,
      assetsDirectory: join(root, 'public'),
      accountId: ACCOUNT,
      isPreview: true,
    });
    expect(prepared).not.toBeNull();
    try {
      const { result, requests } = run(
        (request) => {
          const { method, path } = request;
          if (method === 'GET' && path === `${WORKERS}/previews/feature`) {
            return cloudflareApiFailure(404, 10_025, 'Preview not found');
          }
          if (method === 'POST' && path === `${WORKERS}/previews`) {
            return {
              id: 'preview-id',
              name: 'feature',
              urls: ['https://feature-void-test.example.workers.dev/'],
            };
          }
          if (method === 'POST' && path === `${WORKERS}/previews/preview-id/deployments`) {
            return { id: 'deployment-id', urls: ['https://abc-void-test.example.workers.dev'] };
          }
          return uploadRoute()(request);
        },
        { type: 'previews.deploy', ...target, previewName: 'feature' },
        prepared!,
      );
      expect(await result).toEqual({
        status: 0,
        stdout: '',
        stderr: '',
        data: {
          previewId: 'preview-id',
          previewName: 'feature',
          deploymentId: 'deployment-id',
          previewUrl: 'https://feature-void-test.example.workers.dev',
          deploymentUrl: 'https://abc-void-test.example.workers.dev',
        },
      });
      const deployment = requests.find(({ path }) => path.endsWith('/deployments'));
      const metadata = JSON.parse(String(deployment!.form!.get('metadata')));
      expect(metadata).toMatchObject({
        main_module: expect.any(String),
        compatibility_date: '2026-09-29',
        assets: { jwt: 'completion-token', config: { html_handling: 'auto-trailing-slash' } },
        env: {
          MODE: { type: 'plain_text', text: 'preview' },
          ASSETS: { type: 'assets' },
        },
      });
      const files = deployment!.form!.getAll('files') as Array<File>;
      expect(files.map(({ name }) => name)).toContain(metadata.main_module);
      // A new Preview has no earlier deployment to inherit secrets from.
      expect(requests.some(({ path }) => path.endsWith('/deployments/latest'))).toBe(false);
    } finally {
      await prepared!.dispose();
    }
  });

  it('refuses output that was not built for a Preview', async () => {
    const prepared = await output();
    try {
      const { result, requests } = run(
        () => ({}),
        {
          type: 'previews.deploy',
          ...target,
          previewName: 'feature',
        },
        prepared,
      );
      expect(await result).toMatchObject({
        status: 1,
        stderr: 'Build Output was not created by a Preview build.',
      });
      expect(requests).toEqual([]);
    } finally {
      await prepared.dispose();
    }
  });
});

it('keeps the Build Output config unchanged by an upload', async () => {
  const prepared = await output({ secrets: { required: ['AUTH_SECRET'] } });
  try {
    const before = await readFile(getWorkerConfigPath(prepared.directory), 'utf8');
    const { result } = run(
      uploadRoute({ settings: [{ name: 'AUTH_SECRET', type: 'secret_text' }] }),
      { type: 'versions.upload', ...target, message: 'x'.repeat(5000) },
      prepared,
    );
    expect((await result).status).toBe(0);
    expect(await readFile(getWorkerConfigPath(prepared.directory), 'utf8')).toBe(before);
  } finally {
    await prepared.dispose();
  }
});
