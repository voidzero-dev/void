import type { execFile } from 'node:child_process';
import childProcess from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import timers from 'node:timers/promises';
import {
  getWorkerAssetsDir,
  getWorkerBundleDir,
  getWorkerConfigPath,
  readBuildOutput,
  writeContainerConfig,
} from '@cloudflare/build-output-utils';
import { BuildOutputContainerConfigSchema } from '@cloudflare/config';
import type { CloudflareCommandResult } from '@void/deploy-cloudflare';
import { describe, expect, it as serialIt, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import { cloudflareCommandDiagnostic } from '../../../deploy-cloudflare/src/diagnostics.ts';
import {
  activateCloudflareVersion,
  cloudflareVersionMessageModule,
  cloudflareVersionMessageReference,
  deployCloudflareVersionTriggers,
  encodeCloudflareVersionMessage,
  readCloudflareTriggerConfig,
} from '../../../deploy-cloudflare/src/version.ts';
import { operationFixture } from '../../../deploy-cloudflare/test/operation-fixture.ts';
import { GENERATED_ASSET_HEADERS_MARKER } from '../../src/asset-worker-bypass.ts';
import { prepareCfBuildOutput } from '../../src/cli/cf-build-output.ts';
import { exportsFromOutput, uploadPinnedCloudflareVersion } from '../../src/cli/cf-version-api.ts';
import {
  createActiveSecretPinner,
  createCfCommand,
  createCfResourceVerifier,
  createCfVersionRunner,
  pinActiveWorkerSecrets,
} from '../../src/cli/cf-version-runner.ts';
import { readWranglerAuthToken } from '../../src/cli/deploy-cloudflare-auth.ts';
import { formatCloudflareActivationError } from '../../src/cli/deploy-cloudflare-helpers.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';
import {
  cleanups,
  expectSameJson,
  listen,
  output,
  outputRoot,
  pinnedCf,
  pinnedCfVersion,
  REAL_CF_TIMEOUT_MS,
  roots,
  voidVersion,
} from '../helpers/cf-version-fixture.ts';

// Most tests here wait for a real cf child process with their own directory and local API
// server, so they run concurrently. Tests that use `vi` run alone through serialIt: they patch
// globals, and Vitest clears every mock's call history whenever another test starts.
const it = serialIt.concurrent;

serialIt(
  'shares the prebuilt operation deadline across commands and starts a fresh one per operation',
  async () => {
    const prepared = await output();
    const minute = 60_000;
    let now = 0;
    const timeouts: Array<number | undefined> = [];
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const runner = createCfVersionRunner({
      output: prepared,
      workerName: 'void-test',
      runCf: (args, options) => {
        timeouts.push(options.timeoutMs);
        now += 2 * minute;
        const versions = Array.from({ length: 10 }, (_, i) => ({ id: String(i), number: i }));
        return { status: 0, stdout: '', stderr: '', data: args.at(-1) === '1' ? versions : [] };
      },
      verifyResources: async () => {
        now += minute;
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    try {
      await runner({ type: 'versions.list', workerName: 'void-test' }, { capture: true });
      await runner(
        { type: 'previews.deploy', workerName: 'void-test', previewName: 'feature' },
        { capture: true },
      );
      expect(timeouts).toEqual([10 * minute, 8 * minute, 29 * minute]);
    } finally {
      await prepared.dispose();
    }
  },
);

serialIt.each([false, true])(
  'does not start a prebuilt upload after verification uses its entire deadline (pinned secrets=%s)',
  async (pinned) => {
    const prepared = await output();
    if (pinned) {
      prepared.activeSecrets = { versionId: '11111111-1111-4111-8111-111111111111', bindings: [] };
    }
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected HTTP request'));
    const runCf = vi.fn(() => ({ status: 0, stdout: '', stderr: '' }));
    const runner = createCfVersionRunner({
      output: prepared,
      workerName: 'void-test',
      runCf,
      pinnedUpload: {
        accountId: 'account-id',
        apiBaseUrl: 'http://127.0.0.1:9/client/v4',
        getToken: async () => ({ ok: true, token: 'test-token' }),
        verifyUploader: () => true,
      },
      verifyResources: async () => {
        now += 30 * 60_000;
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    try {
      const result = await runner(
        { type: 'versions.upload', workerName: 'void-test' },
        { capture: true },
      );
      expect(runCf).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('versions.upload');
      expect(result.stderr).toContain('30 minutes');
    } finally {
      await prepared.dispose();
    }
  },
);

serialIt.each([false, true])(
  'matches cf package versions and honors the opt-out when preserving secrets (atomic=%s)',
  async (atomic) => {
    const activeVersionId = '11111111-1111-4111-8111-111111111111';
    const root = await mkdtemp(join(tmpdir(), 'void-cf-package-context-'));
    roots.push(root);
    const worker = join(root, 'dist/ssr');
    const dependency = join(root, 'node_modules/example-framework');
    await mkdir(worker, { recursive: true });
    await mkdir(dependency, { recursive: true });
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'example-app',
        dependencies: {
          'example-framework': '^1.2.0',
          '@example/esm-framework': '^2.0.0',
          'example-tool': '^3.0.0',
          'missing-framework': '^4.0.0',
          'local-workspace': 'workspace:*',
          'local-catalog': 'catalog:',
          'local-file': 'file:../source',
          'local-link': 'link:../source',
        },
        devDependencies: { 'example-tool': '~3.2.0' },
      }),
    );
    await writeFile(
      join(dependency, 'package.json'),
      '{"name":"example-framework","version":"1.2.3","exports":"./index.cjs"}',
    );
    await writeFile(join(dependency, 'index.cjs'), '');
    await Promise.all(
      Object.entries({
        '@example/esm-framework': { version: '2.0.1', exports: { '.': { import: './index.js' } } },
        'example-tool': {
          name: 'example-toolchain',
          version: '8.0.0',
          bundledVersions: { 'example-tool': '3.2.1' },
        },
        'local-workspace': { version: '1.0.0' },
        'local-catalog': { version: '1.0.0' },
        'local-file': { version: '1.0.0' },
        'local-link': { version: '1.0.0' },
      }).map(async ([name, pkg]) => {
        const path = join(root, 'node_modules', name);
        await mkdir(path, { recursive: true });
        await writeFile(join(path, 'package.json'), JSON.stringify({ name, ...pkg }));
        await writeFile(join(path, 'index.js'), '');
      }),
    );
    const extraPackages = atomic
      ? Array.from({ length: 201 }, (_, index) => `example-extra-${index}`)
      : [];
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    await Promise.all(
      extraPackages.map(async (name) => {
        pkg.dependencies[name] = '^1.0.0';
        const path = join(root, 'node_modules', name);
        await mkdir(path, { recursive: true });
        await writeFile(join(path, 'package.json'), JSON.stringify({ name, version: '1.0.1' }));
      }),
    );
    await writeFile(join(root, 'package.json'), JSON.stringify(pkg));
    await writeFile(
      join(worker, 'index.js'),
      'export default { fetch: () => new Response("ok") };',
    );
    await writeFile(
      join(worker, 'wrangler.json'),
      JSON.stringify({
        name: 'void-test',
        main: 'index.js',
        compatibility_date: '2026-10-12',
      }),
    );
    const prepared = await prepareCfBuildOutput(worker, 'account-id', undefined, root);
    expect(prepared).not.toBeNull();
    const uploads: Array<Record<string, unknown>> = [];
    const server = createServer(async (request, response) => {
      const chunks: Array<Buffer> = [];
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }
      let result: unknown = {};
      const path = new URL(request.url!, 'http://localhost').pathname;
      if (request.method === 'POST' && path.endsWith('/workers/scripts/void-test/versions')) {
        const form = await new Request('http://localhost', {
          method: 'POST',
          headers: { 'content-type': request.headers['content-type']! },
          body: Buffer.concat(chunks),
        }).formData();
        uploads.push(JSON.parse(String(form.get('metadata'))));
        expect([...form.keys()]).not.toContain('package.json');
        result = { id: '33333333-3333-4333-8333-333333333333', number: 1 };
      } else if (
        request.method === 'POST' &&
        path.endsWith('/workers/workers/void-test/versions')
      ) {
        uploads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        result = { id: '22222222-2222-4222-8222-222222222222', urls: [] };
      } else if (path.endsWith(`/versions/${activeVersionId}`)) {
        result = { id: activeVersionId, bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }] };
      } else if (path.endsWith('/services/void-test')) {
        result = {
          default_environment: {
            environment: 'production',
            script: { id: 'void-test', last_deployed_from: 'wrangler' },
          },
        };
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ success: true, errors: [], messages: [], result }));
    });
    const instrumentationEnv = 'CLOUDFLARE_DEPENDENCIES_INSTRUMENTATION';
    try {
      vi.stubEnv(instrumentationEnv, undefined);
      const apiBaseUrl = await listen(server);
      // The fake response need only acknowledge the upload, not cf's subsequent presentation.
      const result = await pinnedCf(apiBaseUrl)(['workers', 'versions', 'create', '--prebuilt'], {
        cwd: prepared!.directory,
        capture: true,
        timeoutMs: REAL_CF_TIMEOUT_MS,
      });
      expect(uploads, `${result.stdout}\n${result.stderr}`).toHaveLength(1);
      expect(uploads[0].package_dependencies).toEqual([
        { name: 'example-framework', packageJsonVersion: '^1.2.0', installedVersion: '1.2.3' },
        { name: '@example/esm-framework', packageJsonVersion: '^2.0.0', installedVersion: '2.0.1' },
        { name: 'example-tool', packageJsonVersion: '~3.2.0', installedVersion: '3.2.1' },
        ...extraPackages
          .slice(0, 197)
          .map((name) => ({ name, packageJsonVersion: '^1.0.0', installedVersion: '1.0.1' })),
      ]);
      expect(
        await createActiveSecretPinner({
          output: prepared,
          handoffPending: false,
          requiredNames: [],
        })!(activeVersionId, [{ name: 'AUTH_SECRET', type: 'secret_text' }]),
      ).toBe(true);
      const uploadOptions = {
        output: prepared!,
        accountId: 'account-id',
        apiBaseUrl,
        workerName: 'void-test',
        token: 'synthetic-token',
        atomic,
        verifyUploader: () => true,
      };
      await uploadPinnedCloudflareVersion(uploadOptions);
      expect(uploads).toHaveLength(2);
      expect(uploads[1].package_dependencies).toEqual(uploads[0].package_dependencies);
      expect(uploads[1].bindings).toContainEqual({
        name: 'AUTH_SECRET',
        type: 'inherit',
        version_id: activeVersionId,
      });
      expect(uploads[1].modules).toEqual([expect.objectContaining({ name: 'index.js' })]);

      vi.stubEnv(instrumentationEnv, atomic ? 'FaLsE' : 'false');
      await uploadPinnedCloudflareVersion(uploadOptions);
      expect(uploads).toHaveLength(3);
      expect(uploads[2]).not.toHaveProperty('package_dependencies');
      const optOutBody = { ...uploads[1] };
      delete optOutBody.package_dependencies;
      expect(uploads[2]).toEqual(optOutBody);

      vi.stubEnv(instrumentationEnv, 'TrUe');
      await uploadPinnedCloudflareVersion(uploadOptions);
      expect(uploads).toHaveLength(4);
      expect(uploads[3]).toEqual(uploads[1]);
    } finally {
      vi.unstubAllEnvs();
      await prepared!.dispose();
    }
  },
  REAL_CF_TIMEOUT_MS,
);

it(
  'keeps secret bindings in an unpinned cf upload when only keep_vars is set',
  async () => {
    const prepared = await output({ keep_vars: true });
    const uploads: Array<Record<string, unknown>> = [];
    const apiBaseUrl = await listen(
      createServer(async (request, response) => {
        const chunks: Array<Buffer> = [];
        for await (const chunk of request) {
          chunks.push(Buffer.from(chunk));
        }
        const path = new URL(request.url!, 'http://localhost').pathname;
        let result: unknown = {};
        if (request.method === 'POST' && path.endsWith('/workers/scripts/void-test/versions')) {
          const form = await new Request('http://localhost', {
            method: 'POST',
            headers: { 'content-type': request.headers['content-type']! },
            body: Buffer.concat(chunks),
          }).formData();
          uploads.push(JSON.parse(String(form.get('metadata'))));
          result = { id: '33333333-3333-4333-8333-333333333333', number: 1 };
        } else if (
          request.method === 'POST' &&
          path.endsWith('/workers/workers/void-test/versions')
        ) {
          uploads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          result = { id: '22222222-2222-4222-8222-222222222222', urls: [] };
        } else if (path.endsWith('/services/void-test')) {
          result = {
            default_environment: {
              environment: 'production',
              script: { id: 'void-test', last_deployed_from: 'wrangler' },
            },
          };
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ success: true, errors: [], messages: [], result }));
      }),
    );
    try {
      const result = await pinnedCf(apiBaseUrl)(['workers', 'versions', 'create', '--prebuilt'], {
        cwd: prepared.directory,
        capture: true,
        timeoutMs: REAL_CF_TIMEOUT_MS,
      });
      expect(uploads, `${result.stdout}\n${result.stderr}`).toHaveLength(1);
      // A keep_bindings without the secret types would make Cloudflare drop the live secrets.
      expect(uploads[0].keep_bindings).toEqual(['plain_text', 'json', 'secret_text', 'secret_key']);
    } finally {
      await prepared.dispose();
    }
  },
  REAL_CF_TIMEOUT_MS,
);

const deferred = { mode: 'deferred', max_delay: 45.678 };

it.each([deferred, { mode: 'immediate' }])(
  'applies $mode updates only when switching traffic',
  async (strategy) => {
    const prepared = await output({
      durable_objects: { bindings: [], code_update_strategy: strategy },
    });
    try {
      const calls: Array<Array<string>> = [];
      const runner = createCfVersionRunner({
        output: prepared,
        workerName: 'void-test',
        verifyResources: async () => ({ status: 0, stdout: '', stderr: '' }),
        runCf(args) {
          calls.push(args);
          return { status: 0, stdout: '', stderr: '' };
        },
      });
      const target = { configPath: 'generated.json', workerName: 'void-test' };
      await runner({ type: 'versions.upload', ...target }, { capture: true });
      expect(calls.at(-1)).toEqual(['workers', 'versions', 'create', '--prebuilt']);
      await runner({ type: 'worker.deploy', ...target }, { capture: true });
      expect(calls.at(-1)).toEqual([
        'deploy',
        '--prebuilt',
        '--durable-objects-code-update-mode',
        strategy.mode,
        ...('max_delay' in strategy
          ? ['--durable-objects-code-update-max-delay', String(strategy.max_delay)]
          : []),
      ]);
      for (const message of ['rollout', undefined]) {
        await runner(
          {
            type: 'versions.deploy',
            ...target,
            message,
            versions: [{ versionId: '00000000-0000-0000-0000-000000000001', percentage: 100 }],
          },
          { capture: true },
        );
        const args = calls.at(-1)!;
        expect(JSON.parse(args[args.indexOf('--body') + 1])).toMatchObject({
          code_update_strategy: strategy,
          ...(message && { annotations: { 'workers/message': message } }),
        });
      }
    } finally {
      await prepared.dispose();
    }
  },
);

async function verifyPinnedUpload(atomic: boolean): Promise<void> {
  const prepared = await output(
    {
      durable_objects: { bindings: [], code_update_strategy: deferred },
      secrets: { required: ['AUTH_SECRET'] },
      version_metadata: { binding: 'APP_VERSION' },
      keep_secrets: true,
      keep_vars: true,
      assets: { directory: '../client', binding: 'ASSETS', not_found_handling: 'none' },
      queues: { producers: [{ binding: 'JOBS', queue: 'jobs', delivery_delay: 7 }] },
      ratelimits: [
        { name: 'FAST_LIMIT', namespace_id: '1001', simple: { limit: 5, period: 10 } },
        { name: 'MINUTE_LIMIT', namespace_id: '1002', simple: { limit: 30, period: 60 } },
      ],
      ai: { binding: 'AI' },
      hyperdrive: [{ binding: 'POSTGRES', id: 'a'.repeat(32) }],
      services: [
        {
          binding: 'SERVICE',
          service: 'utility-worker',
          entrypoint: 'Rpc',
          props: { enabled: true },
        },
      ],
      send_email: [
        {
          name: 'MAIL',
          allowed_destination_addresses: ['fixture@example.test'],
          allowed_sender_addresses: ['sender@example.test'],
        },
      ],
      analytics_engine_datasets: [{ binding: 'METRICS', dataset: 'metrics' }],
      vectorize: [{ binding: 'VECTORS', index_name: 'vectors' }],
      browser: { binding: 'BROWSER' },
      images: { binding: 'IMAGES' },
      flagship: [{ binding: 'FLAGS', app_id: 'flagship-app', remote: true }],
      ai_search: [{ binding: 'SEARCH', instance_name: 'my-search' }],
      ai_search_namespaces: [{ binding: 'SEARCHES', namespace: 'my-searches' }],
      artifacts: [{ binding: 'ARTIFACTS', namespace: 'my-artifacts' }],
      k2: [{ binding: 'EVENTS', stream: 'k2-stream' }],
      media: { binding: 'MEDIA' },
      mtls_certificates: [{ binding: 'CERTIFICATE', certificate_id: 'certificate-id' }],
      secrets_store_secrets: [
        { binding: 'STORED_SECRET', store_id: 'store-id', secret_name: 'shared-secret' },
      ],
      vpc_services: [{ binding: 'PRIVATE_API', service_id: 'service-id' }],
      worker_loaders: [{ binding: 'LOADER' }],
      dispatch_namespaces: [
        {
          binding: 'DISPATCH',
          namespace: 'dispatch',
          outbound: { service: 'outbound-worker', parameters: ['tenant'] },
        },
      ],
      workflows: [
        {
          name: 'local-workflow',
          binding: 'LOCAL_WORKFLOW',
          class_name: 'LocalJob',
          limits: { steps: 7 },
          concurrency: { limit: 2 },
          schedules: ['0 * * * *'],
          default_retention: { success_retention: '1 day', error_retention: '3 days' },
        },
        {
          name: 'external-workflow',
          binding: 'WORKFLOW',
          class_name: 'ExternalJob',
          script_name: 'external-worker',
        },
      ],
    },
    true,
  );
  try {
    const activeVersionId = '11111111-1111-4111-8111-111111111111';
    const pinActiveSecrets = createActiveSecretPinner({
      output: prepared,
      handoffPending: false,
      requiredNames: ['AUTH_SECRET'],
    });
    expect(pinActiveSecrets).toBeDefined();
    expect(
      await pinActiveSecrets!(activeVersionId, [
        { name: 'AUTH_SECRET', type: 'secret_text' },
        { name: 'KEY', type: 'secret_key' },
      ]),
    ).toBe(true);
    const worker = JSON.parse(await readFile(getWorkerConfigPath(prepared.directory), 'utf8'));
    expect(worker.env.AUTH_SECRET).toEqual({ type: 'secret' });
    worker.exports = {
      ...worker.exports,
      ExportOnlyJob: { type: 'workflow', name: 'export-only-workflow', limits: { steps: 3 } },
      Rpc: { type: 'worker', cache: { enabled: false } },
      Departed: { type: 'durable-object', state: 'transferred', transferredTo: 'target-worker' },
      Arriving: {
        type: 'durable-object',
        state: 'expecting-transfer',
        storage: 'sqlite',
        transferFrom: 'source-worker',
      },
    };
    await writeFile(getWorkerConfigPath(prepared.directory), JSON.stringify(worker));
    const originalWorkerConfig = await readFile(getWorkerConfigPath(prepared.directory), 'utf8');
    expect(prepared.activeSecrets).toEqual({
      versionId: activeVersionId,
      bindings: [
        { name: 'AUTH_SECRET', type: 'secret_text' },
        { name: 'KEY', type: 'secret_key' },
      ],
    });
    const requests: Array<{
      url: string;
      body: string;
      authorization: string | undefined;
      userAgent: string | undefined;
    }> = [];
    let uploadedBatches = 0;
    const server = createServer(async (request, response) => {
      const chunks: Array<Buffer> = [];
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }
      requests.push({
        url: request.url ?? '',
        body: Buffer.concat(chunks).toString('utf8'),
        authorization: request.headers.authorization,
        userAgent: request.headers['user-agent'],
      });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      const path = request.url ?? '';
      const result = path.endsWith('/assets-upload-session')
        ? {
            jwt: 'asset-token',
            buckets: Object.values(JSON.parse(requests.at(-1)!.body).manifest).map((entry) => [
              (entry as { hash: string }).hash,
            ]),
          }
        : path.includes('/assets/upload')
          ? ++uploadedBatches === 5
            ? { jwt: 'completion-token' }
            : {}
          : path.includes('/workflows/')
            ? {
                name: path.endsWith('/local-workflow') ? 'local-workflow' : 'export-only-workflow',
                script_name: 'void-test',
                class_name: path.endsWith('/local-workflow') ? 'LocalJob' : 'ExportOnlyJob',
              }
            : request.method === 'GET'
              ? {
                  id: activeVersionId,
                  bindings: [
                    { name: 'AUTH_SECRET', type: 'secret_text' },
                    { name: 'KEY', type: 'secret_key' },
                    { name: 'DASHBOARD_VAR', type: 'plain_text' },
                  ],
                }
              : { id: '22222222-2222-4222-8222-222222222222', urls: [] };
      response.end(
        JSON.stringify({
          success: true,
          errors: [],
          result,
        }),
      );
    });
    const uploaded = await uploadPinnedCloudflareVersion({
      output: prepared,
      accountId: 'account-id',
      apiBaseUrl: await listen(server),
      workerName: 'void-test',
      token: 'synthetic-token',
      atomic,
      verifyUploader: () => true,
    });
    expect(uploaded.id).toBe('22222222-2222-4222-8222-222222222222');
    expect(requests.map(({ userAgent }) => userAgent)).toEqual(
      requests.map(() => `void/${voidVersion}`),
    );
    const upload = requests.find(({ url }) =>
      url.endsWith(atomic ? '/versions?deploy=true' : '/versions'),
    );
    expect(upload).toBeDefined();
    const body = JSON.parse(upload!.body);
    expect(body.code_update_strategy).toEqual(atomic ? deferred : undefined);
    expect(body.package_dependencies).toBeUndefined();
    expect(body.bindings).toEqual(
      expect.arrayContaining([
        { name: 'AUTH_SECRET', type: 'inherit', version_id: activeVersionId },
        { name: 'KEY', type: 'inherit', version_id: activeVersionId },
        { name: 'DASHBOARD_VAR', type: 'inherit', version_id: activeVersionId },
        { name: 'APP_VERSION', type: 'version_metadata' },
        { name: 'JOBS', type: 'queue', queue_name: 'jobs', delivery_delay: 7 },
        {
          name: 'FAST_LIMIT',
          type: 'ratelimit',
          namespace_id: '1001',
          simple: { limit: 5, period: 10 },
        },
        {
          name: 'MINUTE_LIMIT',
          type: 'ratelimit',
          namespace_id: '1002',
          simple: { limit: 30, period: 60 },
        },
        { name: 'AI', type: 'ai' },
        { name: 'POSTGRES', type: 'hyperdrive', id: 'a'.repeat(32) },
        {
          name: 'SERVICE',
          type: 'service',
          service: 'utility-worker',
          entrypoint: 'Rpc',
          props: { enabled: true },
        },
        {
          name: 'MAIL',
          type: 'send_email',
          allowed_destination_addresses: ['fixture@example.test'],
          allowed_sender_addresses: ['sender@example.test'],
        },
        { name: 'METRICS', type: 'analytics_engine', dataset: 'metrics' },
        { name: 'VECTORS', type: 'vectorize', index_name: 'vectors' },
        { name: 'BROWSER', type: 'browser' },
        { name: 'IMAGES', type: 'images' },
        { name: 'FLAGS', type: 'flagship', app_id: 'flagship-app' },
        { name: 'SEARCH', type: 'ai_search', instance_name: 'my-search' },
        { name: 'SEARCHES', type: 'ai_search_namespace', namespace: 'my-searches' },
        { name: 'ARTIFACTS', type: 'artifacts', namespace: 'my-artifacts' },
        { name: 'EVENTS', type: 'k2', stream: 'k2-stream' },
        { name: 'MEDIA', type: 'media' },
        { name: 'CERTIFICATE', type: 'mtls_certificate', certificate_id: 'certificate-id' },
        {
          name: 'STORED_SECRET',
          type: 'secrets_store_secret',
          store_id: 'store-id',
          secret_name: 'shared-secret',
        },
        { name: 'PRIVATE_API', type: 'vpc_service', service_id: 'service-id' },
        { name: 'LOADER', type: 'worker_loader' },
        {
          name: 'DISPATCH',
          type: 'dispatch_namespace',
          namespace: 'dispatch',
          outbound: { worker: { service: 'outbound-worker' }, params: [{ name: 'tenant' }] },
        },
        {
          name: 'WORKFLOW',
          type: 'workflow',
          workflow_name: 'external-workflow',
          script_name: 'external-worker',
        },
        {
          name: 'LOCAL_WORKFLOW',
          type: 'workflow',
          workflow_name: 'local-workflow',
          class_name: 'LocalJob',
        },
      ]),
    );
    expect(body.modules).toEqual([expect.objectContaining({ name: 'index.js' })]);
    // cf's key order: Worker entrypoints, Durable Objects, then Workflows.
    expectSameJson(body.exports, {
      Rpc: { type: 'worker', cache: { enabled: false } },
      Departed: { type: 'durable-object', state: 'transferred', transferred_to: 'target-worker' },
      Arriving: {
        type: 'durable-object',
        state: 'expecting-transfer',
        storage: 'sqlite',
        transfer_from: 'source-worker',
      },
      LocalJob: {
        type: 'workflow',
        name: 'local-workflow',
        limits: { steps: 7 },
        concurrency: { limit: 2 },
        schedules: ['0 * * * *'],
        default_retention: { success_retention: '1 day', error_retention: '3 days' },
      },
      ExportOnlyJob: { type: 'workflow', name: 'export-only-workflow', limits: { steps: 3 } },
    });
    expect(await readFile(getWorkerConfigPath(prepared.directory), 'utf8')).toBe(
      originalWorkerConfig,
    );
    expect(worker.exports.LocalJob).toEqual({
      type: 'workflow',
      name: 'local-workflow',
      limits: { steps: 7 },
      concurrency: { limit: 2 },
      schedules: ['0 * * * *'],
      defaultRetention: { successRetention: '1 day', errorRetention: '3 days' },
    });
    expect(body.assets).toEqual({
      jwt: 'completion-token',
      config: { not_found_handling: 'none' },
    });
    expect(body.bindings).toContainEqual({ name: 'ASSETS', type: 'assets' });
    expect(body.containers).toBeUndefined();
    expect(requests.some(({ url }) => url.includes('/containers/'))).toBe(false);
    const session = requests.find(({ url }) => url.endsWith('/assets-upload-session'));
    const manifest = JSON.parse(session!.body).manifest as Record<string, { hash: string }>;
    expect(Object.keys(manifest)).toEqual(
      expect.arrayContaining([
        '/index.html',
        '/module.js',
        '/style.css',
        '/image.png',
        '/opaque.unknown',
      ]),
    );
    expect(Object.keys(manifest)).toHaveLength(5);
    const assetUploads = requests.filter(({ url }) => url.includes('/assets/upload'));
    for (const [name, contentType, contents] of [
      ['index.html', 'text/html', Buffer.from('<h1>Public</h1>')],
      ['module.js', 'text/javascript', Buffer.from('export const ready = true;')],
      ['style.css', 'text/css', Buffer.from('body { color: red; }')],
      ['image.png', 'image/png', Buffer.from([137, 80, 78, 71])],
      ['opaque.unknown', 'application/null', Buffer.from('opaque')],
    ] as const) {
      const hash = manifest[`/${name}`].hash;
      const upload = assetUploads.find(({ body }) => body.includes(`name="${hash}"`));
      expect(upload?.body).toContain(`filename="${hash}"`);
      expect(upload?.body).toContain(`Content-Type: ${contentType}`);
      expect(upload?.body).toContain(contents.toString('base64'));
    }
    expect(assetUploads.map(({ authorization }) => authorization)).toEqual(
      Array(5).fill('Bearer asset-token'),
    );
  } finally {
    await prepared.dispose();
  }
}

it('uploads live secrets, rate limits and multiple asset batches when the latest upload is inactive', () =>
  verifyPinnedUpload(false));

it('uploads live secrets, rate limits and multiple asset batches for atomic publication', () =>
  verifyPinnedUpload(true));

it('converts Container and transfer exports as cf does', () => {
  const exports = {
    Flow: {
      type: 'workflow',
      name: 'flow',
      defaultRetention: { successRetention: 1, errorRetention: '2 days' },
    },
    Box: { type: 'durable-object', state: 'created', storage: 'sqlite', container: 'box' },
    LegacyBox: { type: 'durable-object', storage: 'legacy-kv', container: 'legacy-box' },
    Incoming: {
      type: 'durable-object',
      state: 'expecting-transfer',
      storage: 'sqlite',
      transferFrom: 'source-worker',
      container: 'incoming',
    },
    LegacyIncoming: {
      type: 'durable-object',
      state: 'expecting-transfer',
      storage: 'legacy-kv',
      transferFrom: 'source-worker',
      container: 'legacy-incoming',
    },
    Entry: { type: 'worker' },
  };
  // Order and field names must match cf's wire format, including Workflow settings.
  expectSameJson(exportsFromOutput(exports, []), {
    Entry: { type: 'worker' },
    Box: { type: 'durable-object', storage: 'sqlite', container: 'box' },
    LegacyBox: { type: 'durable-object', storage: 'legacy-kv' },
    Incoming: {
      type: 'durable-object',
      state: 'expecting-transfer',
      storage: 'sqlite',
      transfer_from: 'source-worker',
      container: 'incoming',
    },
    LegacyIncoming: {
      type: 'durable-object',
      state: 'expecting-transfer',
      storage: 'legacy-kv',
      transfer_from: 'source-worker',
    },
    Flow: {
      type: 'workflow',
      name: 'flow',
      default_retention: { success_retention: 1, error_retention: '2 days' },
    },
  });
  expect(exportsFromOutput({}, [])).toBeUndefined();
  expect(() =>
    exportsFromOutput({ Room: { type: 'durable-object', state: 'paused', storage: 'sqlite' } }, []),
  ).toThrow('has an unsupported state');
});

// Cloudflare stages a 0% candidate only when its exports equal the live version's,
// and the live version may come from cf. Compare against the real pinned cf upload.
it(
  'uploads the same exports as cf for the same Build Output',
  async () => {
    const activeVersionId = '11111111-1111-4111-8111-111111111111';
    const prepared = await output({ secrets: { required: ['AUTH_SECRET'] } });
    const worker = JSON.parse(await readFile(getWorkerConfigPath(prepared.directory), 'utf8'));
    worker.exports = {
      Job: {
        type: 'workflow',
        name: 'jobs',
        concurrency: { limit: 2 },
        schedules: ['0 * * * *'],
        limits: { steps: 3 },
        defaultRetention: { successRetention: '1 day' },
      },
      Room: { type: 'durable-object', storage: 'sqlite' },
      Legacy: { type: 'durable-object', state: 'created', storage: 'legacy-kv' },
      Rpc: { type: 'worker', cache: { enabled: false } },
      Removed: { type: 'durable-object', state: 'deleted' },
      OldRoom: { type: 'durable-object', state: 'renamed', renamedTo: 'Room' },
      Departed: { type: 'durable-object', state: 'transferred', transferredTo: 'target-worker' },
      Arriving: {
        type: 'durable-object',
        state: 'expecting-transfer',
        storage: 'sqlite',
        transferFrom: 'source-worker',
      },
    };
    await writeFile(getWorkerConfigPath(prepared.directory), JSON.stringify(worker));
    const uploads: Array<{ path: string; exports: unknown; apiDate: string | undefined }> = [];
    const server = createServer(async (request, response) => {
      const chunks: Array<Buffer> = [];
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }
      const body = Buffer.concat(chunks);
      const path = new URL(request.url!, 'http://localhost').pathname;
      let result: unknown = {};
      if (request.method === 'POST' && path.endsWith('/workers/scripts/void-test/versions')) {
        const form = await new Request('http://localhost', {
          method: 'POST',
          headers: { 'content-type': request.headers['content-type']! },
          body,
        }).formData();
        uploads.push({
          path,
          exports: JSON.parse(String(form.get('metadata'))).exports,
          apiDate: request.headers['cloudflare-workers-script-api-date'] as string | undefined,
        });
        result = { id: '33333333-3333-4333-8333-333333333333', number: 2 };
      } else if (
        request.method === 'POST' &&
        path.endsWith('/workers/workers/void-test/versions')
      ) {
        uploads.push({
          path,
          exports: JSON.parse(body.toString('utf8')).exports,
          apiDate: request.headers['cloudflare-workers-script-api-date'] as string | undefined,
        });
        result = { id: '22222222-2222-4222-8222-222222222222', urls: [] };
      } else if (path.endsWith('/services/void-test')) {
        result = {
          default_environment: {
            environment: 'production',
            script: { id: 'void-test', last_deployed_from: 'wrangler' },
          },
        };
      } else if (path.endsWith('/workflows/jobs')) {
        result = { name: 'jobs', script_name: 'void-test', class_name: 'Job' };
      } else if (path.endsWith(`/versions/${activeVersionId}`)) {
        result = { id: activeVersionId, bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }] };
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ success: true, errors: [], messages: [], result }));
    });
    const apiBaseUrl = await listen(server);
    try {
      // cf reports a local error after this upload because the fake result is incomplete.
      await pinnedCf(apiBaseUrl)(['workers', 'versions', 'create', '--prebuilt'], {
        cwd: prepared.directory,
        capture: true,
        timeoutMs: REAL_CF_TIMEOUT_MS,
      });
      expect(
        await createActiveSecretPinner({
          output: prepared,
          handoffPending: false,
          requiredNames: ['AUTH_SECRET'],
        })!(activeVersionId, [{ name: 'AUTH_SECRET', type: 'secret_text' }]),
      ).toBe(true);
      await uploadPinnedCloudflareVersion({
        output: prepared,
        accountId: 'account-id',
        apiBaseUrl,
        workerName: 'void-test',
        token: 'synthetic-token',
        atomic: false,
        verifyUploader: () => true,
      });
      expect(uploads.map(({ path }) => path.split('/').at(-3))).toEqual(['scripts', 'workers']);
      expect(uploads.map(({ apiDate }) => apiDate)).toEqual(['2026-11-09', '2026-11-09']);
      const [cf, pinned] = uploads.map(({ exports }) => JSON.stringify(exports, null, 2));
      expect(pinned).toBe(cf);
      expect(JSON.parse(pinned)).toEqual({
        Rpc: { type: 'worker', cache: { enabled: false } },
        Room: { type: 'durable-object', storage: 'sqlite' },
        Legacy: { type: 'durable-object', storage: 'legacy-kv' },
        Removed: { type: 'durable-object', state: 'deleted' },
        OldRoom: { type: 'durable-object', state: 'renamed', renamed_to: 'Room' },
        Departed: { type: 'durable-object', state: 'transferred', transferred_to: 'target-worker' },
        Arriving: {
          type: 'durable-object',
          state: 'expecting-transfer',
          storage: 'sqlite',
          transfer_from: 'source-worker',
        },
        Job: {
          type: 'workflow',
          name: 'jobs',
          concurrency: { limit: 2 },
          schedules: ['0 * * * *'],
          limits: { steps: 3 },
          default_retention: { success_retention: '1 day' },
        },
      });
    } finally {
      await prepared.dispose();
    }
  },
  REAL_CF_TIMEOUT_MS,
);

const authoredAssetHeaders =
  '# Déploiement headers\n\n/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n  X-Frame-Options: DENY\n';

it.each(
  (
    [
      [
        'Void-generated',
        `${GENERATED_ASSET_HEADERS_MARKER}\n/assets/a-12345678.js\n  Cache-Control: public, max-age=31536000, immutable\n`,
      ],
      ['user-authored', authoredAssetHeaders],
      ['empty', ''],
      ['framework redirects', authoredAssetHeaders],
      ['plain Worker redirects', authoredAssetHeaders],
      ['missing', undefined],
    ] as const
  ).flatMap(([kind, headers]) =>
    [false, true].map((workerFirst) => ({ kind, headers, workerFirst })),
  ),
)(
  'uploads asset routing files with pinned secrets ($kind, worker-first=$workerFirst)',
  async ({ kind, headers, workerFirst }) => {
    const forwardAssetRedirects = kind === 'framework redirects';
    const redirects = '/old /new 302\n';
    const runWorkerFirst = workerFirst ? ['/**', '!/assets/*'] : undefined;
    const prepared = await output({
      secrets: { required: ['AUTH_SECRET'] },
      assets: {
        directory: '../client',
        binding: 'ASSETS',
        not_found_handling: 'none',
        ...(runWorkerFirst === undefined ? {} : { run_worker_first: runWorkerFirst }),
      },
    });
    try {
      if (forwardAssetRedirects) {
        prepared.forwardAssetRedirects = true;
      }
      if (headers !== undefined) {
        await writeFile(join(getWorkerAssetsDir(prepared.directory), '_headers'), headers);
      }
      if (forwardAssetRedirects || kind === 'plain Worker redirects') {
        await writeFile(
          join(getWorkerAssetsDir(prepared.directory), '.assetsignore'),
          'private.txt\n!/_headers\n!/_redirects\n!/.assetsignore\n',
        );
        await writeFile(join(getWorkerAssetsDir(prepared.directory), '_redirects'), redirects);
      }
      await pinActiveWorkerSecrets({
        output: prepared,
        activeVersionId: '11111111-1111-4111-8111-111111111111',
        bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }],
        requiredNames: ['AUTH_SECRET'],
      });
      const posts: Array<{ url: string; body: string }> = [];
      const server = createServer(async (request, response) => {
        const chunks: Array<Buffer> = [];
        for await (const chunk of request) {
          chunks.push(Buffer.from(chunk));
        }
        const url = request.url ?? '';
        if (request.method === 'POST') {
          posts.push({ url, body: Buffer.concat(chunks).toString('utf8') });
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            success: true,
            errors: [],
            result: url.endsWith('/assets-upload-session')
              ? { jwt: 'asset-token', buckets: [] }
              : request.method === 'GET'
                ? {
                    id: '11111111-1111-4111-8111-111111111111',
                    bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }],
                  }
                : { id: '22222222-2222-4222-8222-222222222222', urls: [] },
          }),
        );
      });
      await uploadPinnedCloudflareVersion({
        output: prepared,
        accountId: 'account-id',
        apiBaseUrl: await listen(server),
        workerName: 'void-test',
        token: 'synthetic-token',
        atomic: false,
        verifyUploader: () => true,
      });
      const session = posts.find(({ url }) => url.endsWith('/assets-upload-session'));
      expect(Object.keys(JSON.parse(session!.body).manifest)).toEqual(['/index.html']);
      const body = JSON.parse(posts.find(({ url }) => url.endsWith('/versions'))!.body);
      expect(body.assets).toEqual({
        jwt: 'asset-token',
        config: {
          not_found_handling: 'none',
          ...(runWorkerFirst === undefined ? {} : { run_worker_first: runWorkerFirst }),
        },
      });
      const modules = (
        body.modules as Array<{ name: string; content_type: string; content_base64: string }>
      )
        .filter(({ name }) => ['_headers', '_redirects', '.assetsignore'].includes(name))
        .map(({ name, content_type, content_base64 }) => ({
          name,
          content_type,
          content: Buffer.from(content_base64, 'base64').toString('utf8'),
        }));
      expect(modules).toEqual([
        ...(headers === undefined
          ? []
          : [{ name: '_headers', content_type: 'text/plain', content: headers }]),
        ...(forwardAssetRedirects
          ? [{ name: '_redirects', content_type: 'text/plain', content: redirects }]
          : []),
      ]);
    } finally {
      await prepared.dispose();
    }
  },
);

it('fails a pinned upload when prepared _headers cannot be read', async () => {
  const prepared = await output({
    secrets: { required: ['AUTH_SECRET'] },
    assets: { directory: '../client', binding: 'ASSETS' },
  });
  try {
    await mkdir(join(getWorkerAssetsDir(prepared.directory), '_headers'));
    await pinActiveWorkerSecrets({
      output: prepared,
      activeVersionId: '11111111-1111-4111-8111-111111111111',
      bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }],
      requiredNames: ['AUTH_SECRET'],
    });
    const posts: Array<string> = [];
    const server = createServer((request, response) => {
      request.resume();
      const url = request.url ?? '';
      if (request.method === 'POST') {
        posts.push(url);
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          success: true,
          errors: [],
          result: url.endsWith('/assets-upload-session')
            ? { jwt: 'asset-token', buckets: [] }
            : {
                id: '11111111-1111-4111-8111-111111111111',
                bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }],
              },
        }),
      );
    });
    await expect(
      uploadPinnedCloudflareVersion({
        output: prepared,
        accountId: 'account-id',
        apiBaseUrl: await listen(server),
        workerName: 'void-test',
        token: 'synthetic-token',
        atomic: false,
        verifyUploader: () => true,
      }),
    ).rejects.toMatchObject({ code: 'EISDIR' });
    expect(posts.some((url) => url.endsWith('/versions'))).toBe(false);
  } finally {
    await prepared.dispose();
  }
});

it('uploads Worker limits, placement and cache with pinned secrets', async () => {
  const prepared = await output({
    secrets: { required: ['AUTH_SECRET'] },
    limits: { cpu_ms: 30_000 },
    placement: { mode: 'smart' },
    cache: { enabled: true, cross_version_cache: true },
    logpush: true,
    tail_consumers: [{ service: 'tail-worker' }],
  });
  try {
    await pinActiveWorkerSecrets({
      output: prepared,
      activeVersionId: '11111111-1111-4111-8111-111111111111',
      bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }],
      requiredNames: ['AUTH_SECRET'],
    });
    const uploads: Array<Record<string, unknown>> = [];
    const server = createServer(async (request, response) => {
      const chunks: Array<Buffer> = [];
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }
      if (request.method === 'POST') {
        uploads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          success: true,
          errors: [],
          result:
            request.method === 'GET'
              ? {
                  id: '11111111-1111-4111-8111-111111111111',
                  bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }],
                }
              : { id: '22222222-2222-4222-8222-222222222222', urls: [] },
        }),
      );
    });
    const message = encodeCloudflareVersionMessage(['migration-例'.repeat(200)]);
    const reference = cloudflareVersionMessageReference(message)!;
    const name = cloudflareVersionMessageModule(reference);
    const runner = createCfVersionRunner({
      output: prepared,
      workerName: 'void-test',
      runCf: () => {
        throw new Error('Expected pinned API upload');
      },
      verifyResources: async () => ({ status: 0, stdout: '', stderr: '' }),
      pinnedUpload: {
        accountId: 'account-id',
        apiBaseUrl: await listen(server),
        verifyUploader: () => true,
        getToken: async () => ({ ok: true, token: 'synthetic-token' }),
      },
    });
    const uploaded = await runner(
      { type: 'versions.upload', workerName: 'void-test', message },
      { capture: true },
    );
    expect(uploaded.status, uploaded.stderr).toBe(0);
    expect(await pathExists(join(getWorkerBundleDir(prepared.directory), name))).toBe(false);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({
      annotations: { 'workers/message': reference },
      modules: expect.arrayContaining([
        {
          name,
          content_type: 'text/plain',
          content_base64: Buffer.from(message).toString('base64'),
        },
      ]),
      limits: { cpu_ms: 30_000 },
      placement: { mode: 'smart' },
      cache_options: { enabled: true, cross_version_cache: true },
      bindings: [
        {
          name: 'AUTH_SECRET',
          type: 'inherit',
          version_id: '11111111-1111-4111-8111-111111111111',
        },
      ],
    });
    expect(uploads[0]).not.toHaveProperty('logpush');
    expect(uploads[0]).not.toHaveProperty('tail_consumers');
  } finally {
    await prepared.dispose();
  }
});

it('keeps every Build Output binding when uploading with pinned secrets', async () => {
  const prepared = await output({ secrets: { required: ['AUTH_SECRET'] } });
  try {
    await pinActiveWorkerSecrets({
      output: prepared,
      activeVersionId: '11111111-1111-4111-8111-111111111111',
      bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }],
      requiredNames: ['AUTH_SECRET'],
    });
    const workerPath = getWorkerConfigPath(prepared.directory);
    const worker = JSON.parse(await readFile(workerPath, 'utf8'));
    worker.env = {
      ...worker.env,
      EVENTS: { type: 'pipeline', streamId: 'stream-id' },
      NETWORK: { type: 'vpc-network', tunnelId: 'tunnel-id' },
      VIDEOS: { type: 'stream' },
      LOGS: { type: 'logfwdr', destination: 'audit' },
      TELEMETRY: { type: 'otlp' },
      TOKEN: { type: 'oidc-token', audience: 'https://api.example.test', alg: 'ES256' },
      AWS: {
        type: 'federated-credential',
        provider: 'aws',
        roleArn: 'arn:aws:iam::123456789012:role/app',
        region: 'us-east-1',
      },
      CALLS: { type: 'realtime-kit', id: 'app-id' },
      MEMORY: { type: 'agent-memory', namespace: 'memories' },
      SQL: { type: 'analytics-sql' },
      FUTURE: {
        type: 'unsafe:future_product',
        setting: { level: 2 },
        dev: { plugin: { package: 'future-dev', name: 'FutureProduct' } },
      },
    };
    await writeFile(workerPath, JSON.stringify(worker));
    const uploads: Array<Record<string, unknown>> = [];
    const server = createServer(async (request, response) => {
      const chunks: Array<Buffer> = [];
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }
      if (request.method === 'POST') {
        uploads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          success: true,
          errors: [],
          result:
            request.method === 'GET'
              ? {
                  id: '11111111-1111-4111-8111-111111111111',
                  bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }],
                }
              : { id: '22222222-2222-4222-8222-222222222222', urls: [] },
        }),
      );
    });
    await uploadPinnedCloudflareVersion({
      output: prepared,
      accountId: 'account-id',
      apiBaseUrl: await listen(server),
      workerName: 'void-test',
      token: 'synthetic-token',
      atomic: false,
      verifyUploader: () => true,
    });
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.bindings).toEqual(
      expect.arrayContaining([
        {
          name: 'AUTH_SECRET',
          type: 'inherit',
          version_id: '11111111-1111-4111-8111-111111111111',
        },
        { name: 'EVENTS', type: 'pipelines', stream: 'stream-id' },
        { name: 'NETWORK', type: 'vpc_network', tunnel_id: 'tunnel-id' },
        { name: 'VIDEOS', type: 'stream' },
        { name: 'LOGS', type: 'logfwdr', destination: 'audit' },
        { name: 'TELEMETRY', type: 'otlp' },
        {
          name: 'TOKEN',
          type: 'oidc_token',
          audience: 'https://api.example.test',
          alg: 'ES256',
        },
        {
          name: 'AWS',
          type: 'federated_credential',
          provider: 'aws',
          role_arn: 'arn:aws:iam::123456789012:role/app',
          region: 'us-east-1',
        },
        { name: 'CALLS', type: 'realtimekit', app_id: 'app-id' },
        { name: 'MEMORY', type: 'agent_memory', namespace: 'memories' },
        { name: 'SQL', type: 'analytics' },
        { name: 'FUTURE', type: 'future_product', setting: { level: 2 } },
      ]),
    );
    expect(uploads[0]?.bindings).toHaveLength(12);
  } finally {
    await prepared.dispose();
  }
});

/** Upload with pinned secrets to a fake API whose upload reply carries `replyPlacement`. */
async function uploadTargeted(
  placement: Record<string, string>,
  replyPlacement: unknown,
  atomic = false,
) {
  const prepared = await output({ secrets: { required: ['AUTH_SECRET'] }, placement });
  try {
    await pinActiveWorkerSecrets({
      output: prepared,
      activeVersionId: '11111111-1111-4111-8111-111111111111',
      bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }],
      requiredNames: ['AUTH_SECRET'],
    });
    const uploads: Array<{ url: string; body: Record<string, unknown> }> = [];
    const server = createServer(async (request, response) => {
      const chunks: Array<Buffer> = [];
      for await (const chunk of request) {
        chunks.push(Buffer.from(chunk));
      }
      if (request.method === 'POST') {
        uploads.push({
          url: request.url ?? '',
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        });
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          success: true,
          errors: [],
          result:
            request.method === 'GET'
              ? {
                  id: '11111111-1111-4111-8111-111111111111',
                  bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }],
                }
              : {
                  id: '22222222-2222-4222-8222-222222222222',
                  urls: [],
                  ...(replyPlacement === undefined ? {} : { placement: replyPlacement }),
                },
        }),
      );
    });
    const upload = uploadPinnedCloudflareVersion({
      output: prepared,
      accountId: 'account-id',
      apiBaseUrl: await listen(server),
      workerName: 'void-test',
      token: 'synthetic-token',
      atomic,
      verifyUploader: () => true,
    });
    let result: { value: Awaited<typeof upload>; error?: undefined } | { error: unknown };
    try {
      result = { value: await upload };
    } catch (error) {
      result = { error };
    }
    return { result, uploads };
  } finally {
    await prepared.dispose();
  }
}

it.each([
  [{ region: 'aws:us-east-1' }, false],
  [{ region: 'aws:us-east-1' }, true],
  [{ host: 'db.example.test:5432' }, false],
  [{ hostname: 'api.example.test' }, true],
])('uploads targeted placement %j with pinned secrets (atomic=%s)', async (placement, atomic) => {
  // Cloudflare replies with the target alone, as observed on the live API.
  const { result, uploads } = await uploadTargeted(placement, placement, atomic);

  expect(result).toEqual({ value: { id: '22222222-2222-4222-8222-222222222222', urls: [] } });
  expect(uploads).toHaveLength(1);
  expect(uploads[0].url.endsWith(atomic ? '/versions?deploy=true' : '/versions')).toBe(true);
  expectSameJson(uploads[0].body.placement, { mode: 'targeted', ...placement });
});

it('accepts an upload reply that lists the target', async () => {
  const { result } = await uploadTargeted(
    { region: 'aws:us-east-1' },
    { mode: 'targeted', target: [{ id: 1, region: 'aws:us-east-1', type: 'region' }] },
  );

  expect(result).toHaveProperty('value.id', '22222222-2222-4222-8222-222222222222');
});

it.each([
  ['no placement', undefined],
  ['an empty placement', {}],
  ['a targeted mode without a target', { mode: 'targeted' }],
  ['smart placement', { mode: 'smart' }],
  ['another region', { region: 'aws:eu-west-1' }],
  ['the target under another kind', { hostname: 'aws:us-east-1' }],
  [
    'two targets',
    { mode: 'targeted', target: [{ region: 'aws:us-east-1' }, { region: 'aws:eu-west-1' }] },
  ],
])('stops before deploying when the upload reply has %s', async (_case, replyPlacement) => {
  const { result } = await uploadTargeted({ region: 'aws:us-east-1' }, replyPlacement);

  expect(result).toEqual({
    error: new Error(
      `Cloudflare did not keep placement.region "aws:us-east-1" on Worker version 22222222-2222-4222-8222-222222222222, so it was not deployed. Deploy again, or set cloudflare.placement to { mode: 'smart' } in void.config.ts.`,
    ),
  });
});

it('reports a live version whose atomic upload lost its target', async () => {
  const { result } = await uploadTargeted({ hostname: 'api.example.test' }, {}, true);

  expect(result).toEqual({
    error: new Error(
      `Cloudflare did not keep placement.hostname "api.example.test" on Worker version 22222222-2222-4222-8222-222222222222, which is already live. Deploy again, or set cloudflare.placement to { mode: 'smart' } in void.config.ts.`,
    ),
  });
});

serialIt.each(['missing name', 'duplicate name', 'external collision', 'class collision'] as const)(
  'rejects an invalid local Workflow declaration before any provider request: %s',
  async (mode) => {
    const prepared = await output({ secrets: { required: ['AUTH_SECRET'] } });
    try {
      await pinActiveWorkerSecrets({
        output: prepared,
        activeVersionId: '11111111-1111-4111-8111-111111111111',
        bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }],
        requiredNames: ['AUTH_SECRET'],
      });
      const path = getWorkerConfigPath(prepared.directory);
      const worker = JSON.parse(await readFile(path, 'utf8'));
      worker.exports = { Job: { type: 'workflow', name: mode === 'missing name' ? '' : 'jobs' } };
      if (mode === 'duplicate name') {
        worker.exports.OtherJob = { type: 'workflow', name: 'jobs' };
      }
      if (mode === 'external collision' || mode === 'class collision') {
        worker.env.JOB = {
          type: 'workflow',
          name: 'jobs',
          worker: mode === 'external collision' ? 'foreign-worker' : 'void-test',
          exportName: mode === 'external collision' ? 'Job' : 'OtherJob',
        };
      }
      await writeFile(path, JSON.stringify(worker));
      const fetch = vi.spyOn(globalThis, 'fetch');
      await expect(
        uploadPinnedCloudflareVersion({
          output: prepared,
          accountId: 'account-id',
          apiBaseUrl: 'http://127.0.0.1:1',
          workerName: 'void-test',
          token: 'synthetic-token',
          atomic: true,
          verifyUploader: () => true,
        }),
      ).rejects.toThrow(
        mode === 'missing name'
          ? 'Workflow export Job name'
          : mode === 'duplicate name'
            ? 'multiple local exports'
            : 'conflicts with its local export',
      );
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await prepared.dispose();
    }
  },
);

it.each(['missing', 'owned', 'foreign', 'malformed', 'unrelated 404'] as const)(
  'checks local Workflow ownership before uploading assets or a version: %s',
  async (mode) => {
    const prepared = await output({
      secrets: { required: ['AUTH_SECRET'] },
      assets: { directory: '../client', binding: 'ASSETS' },
      workflows: [{ name: 'jobs', binding: 'JOB', class_name: 'Job' }],
    });
    await pinActiveWorkerSecrets({
      output: prepared,
      activeVersionId: '11111111-1111-4111-8111-111111111111',
      bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }],
      requiredNames: ['AUTH_SECRET'],
    });
    const requests: Array<{ method: string; path: string }> = [];
    const server = createServer((request, response) => {
      request.resume();
      const path = request.url ?? '';
      requests.push({ method: request.method ?? '', path });
      const missing =
        path.endsWith('/workflows/jobs') && ['missing', 'unrelated 404'].includes(mode);
      response.writeHead(missing ? 404 : 200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          success: !missing,
          errors: missing ? [{ code: mode === 'missing' ? 10_200 : 10_000 }] : [],
          result: path.endsWith('/workflows/jobs')
            ? {
                name: mode === 'malformed' ? 'another-workflow' : 'jobs',
                script_name: mode === 'foreign' ? 'foreign-worker' : 'void-test',
                class_name: 'PreviousJob',
              }
            : path.endsWith('/assets-upload-session')
              ? { jwt: 'asset-completion', buckets: [] }
              : request.method === 'GET'
                ? {
                    id: '11111111-1111-4111-8111-111111111111',
                    bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }],
                  }
                : { id: '22222222-2222-4222-8222-222222222222', urls: [] },
        }),
      );
    });
    const apiBaseUrl = await listen(server);
    try {
      const upload = uploadPinnedCloudflareVersion({
        output: prepared,
        accountId: 'account-id',
        apiBaseUrl,
        workerName: 'void-test',
        token: 'synthetic-token',
        atomic: true,
        verifyUploader: () => true,
      });
      if (mode === 'missing' || mode === 'owned') {
        await expect(upload).resolves.toMatchObject({ id: '22222222-2222-4222-8222-222222222222' });
        expect(requests.map(({ method }) => method)).toEqual(['GET', 'GET', 'POST', 'POST']);
      } else {
        await expect(upload).rejects.toThrow(
          mode === 'unrelated 404'
            ? 'Cloudflare version upload failed'
            : 'not owned by this Worker',
        );
        expect(requests.map(({ method }) => method)).toEqual(['GET', 'GET']);
      }
      expect(requests[1]?.path).toBe('/client/v4/accounts/account-id/workflows/jobs');
    } finally {
      await prepared.dispose();
    }
  },
);

serialIt.each([
  'streaming tail consumers',
  'image URL transformations',
  'unknown export',
  'scheduler Container',
  'explicit secret collision',
] as const)(
  'refuses unsupported pinned output before provider or image mutations: %s',
  async (mode) => {
    const prepared = await output({ secrets: { required: ['AUTH_SECRET'] } });
    try {
      expect(
        await pinActiveWorkerSecrets({
          output: prepared,
          activeVersionId: '11111111-1111-4111-8111-111111111111',
          bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }],
          requiredNames: ['AUTH_SECRET'],
        }),
      ).toBe(true);
      const workerPath = getWorkerConfigPath(prepared.directory);
      const worker = JSON.parse(await readFile(workerPath, 'utf8'));
      if (mode === 'streaming tail consumers') {
        worker.experimental = { streamingTailConsumers: [{ worker: 'streaming-tail-worker' }] };
      }
      if (mode === 'image URL transformations') {
        worker.images = { urlTransformations: { enabled: true } };
      }
      if (mode === 'unknown export') {
        worker.exports = { Job: { type: 'unapproved', name: 'jobs' } };
      }
      if (mode === 'explicit secret collision') {
        worker.env.AUTH_SECRET = { type: 'ai' };
      }
      await writeFile(workerPath, JSON.stringify(worker));
      if (mode === 'scheduler Container') {
        await writeContainerConfig({
          root: prepared.directory,
          directoryName: 'scheduler',
          config: BuildOutputContainerConfigSchema.parse({
            name: 'scheduler',
            image: { reference: 'example.test/image:tag' },
          }),
        });
      }
      const secretsFilePath =
        mode === 'explicit secret collision'
          ? join(outputRoot(prepared), 'secrets.json')
          : undefined;
      if (secretsFilePath) {
        await writeFile(secretsFilePath, JSON.stringify({ AUTH_SECRET: 'private-secret' }));
      }
      const fetch = vi.spyOn(globalThis, 'fetch');
      const runCf = vi.fn();
      await expect(
        uploadPinnedCloudflareVersion({
          output: prepared,
          accountId: 'account-id',
          apiBaseUrl: 'http://127.0.0.1:1',
          workerName: 'void-test',
          token: 'synthetic-token',
          atomic: true,
          verifyUploader: () => true,
          secretsFilePath,
          runCf,
        }),
      ).rejects.toThrow(
        mode === 'streaming tail consumers'
          ? 'Cloudflare Worker setting experimental cannot be uploaded with pinned secrets'
          : mode === 'image URL transformations'
            ? 'Cloudflare Worker setting images cannot be uploaded with pinned secrets'
            : mode === 'unknown export'
              ? 'invalid Worker config'
              : mode === 'scheduler Container'
                ? 'Scheduler-managed'
                : 'invalid explicit value or binding',
      );
      expect(fetch).not.toHaveBeenCalled();
      expect(runCf).not.toHaveBeenCalled();
    } finally {
      await prepared.dispose();
    }
  },
);

serialIt('refuses a new imageless Container before version publication', async () => {
  const prepared = await containerOutput();
  try {
    const built = await readBuildOutput(prepared.directory);
    await writeContainerConfig({
      root: prepared.directory,
      directoryName: 'sandbox',
      config: BuildOutputContainerConfigSchema.parse({ ...built.containers[0].config, images: {} }),
    });
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        success: true,
        result: {
          id: activePinnedVersion,
          bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }],
        },
      }),
    );
    const runCf = vi.fn();
    await expect(
      uploadPinnedCloudflareVersion({
        output: prepared,
        accountId: 'account-id',
        apiBaseUrl: 'http://127.0.0.1:1',
        workerName: 'void-test',
        token: 'synthetic-token',
        atomic: true,
        verifyUploader: () => true,
        runCf,
      }),
    ).rejects.toThrow('no images and no verified existing namespace application');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1]?.method).toBe('GET');
    expect(runCf).not.toHaveBeenCalled();
  } finally {
    await prepared.dispose();
  }
});

serialIt(
  'bounds pending Container image preparation before uploading a Worker version',
  async () => {
    const prepared = await containerOutput();
    try {
      let pending = false;
      vi.spyOn(Date, 'now').mockImplementation(() => (pending ? 900_001 : 0));
      const requests: Array<string> = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        requests.push(String(url));
        if (String(url).endsWith('/image-preparations')) {
          pending = true;
          return Response.json({
            success: true,
            result: { image: containerImage, status: 'pending' },
          });
        }
        return Response.json({
          success: true,
          result: {
            id: activePinnedVersion,
            bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }],
          },
        });
      });
      await expect(
        uploadPinnedCloudflareVersion({
          output: prepared,
          accountId: 'account-id',
          apiBaseUrl: 'http://127.0.0.1:1',
          workerName: 'void-test',
          token: 'synthetic-token',
          atomic: true,
          verifyUploader: () => true,
        }),
      ).rejects.toThrow('image preparation timed out');
      expect(requests).toHaveLength(2);
      expect(requests.at(-1)).toContain('/image-preparations');
    } finally {
      await prepared.dispose();
    }
  },
);

const activePinnedVersion = '11111111-1111-4111-8111-111111111111';
const uploadedPinnedVersion = '22222222-2222-4222-8222-222222222222';
const containerNamespace = 'c'.repeat(32);
const containerImage = `registry.cloudflare.com/account-id/sandbox@sha256:${'d'.repeat(64)}`;

async function containerOutput() {
  const prepared = await output({
    secrets: { required: ['AUTH_SECRET'] },
    durable_objects: { bindings: [{ name: 'SANDBOX', class_name: 'Sandbox' }] },
    migrations: [
      { tag: 'history', new_sqlite_classes: ['OldRoom', 'Removed'] },
      {
        tag: 'current',
        new_sqlite_classes: ['Sandbox'],
        renamed_classes: [{ from: 'OldRoom', to: 'Room' }],
        deleted_classes: ['Removed'],
      },
    ],
    containers: [
      {
        name: 'sandbox',
        class_name: 'Sandbox',
        scheduling_policy: 'durable_object',
        images: { default: { image: containerImage } },
      },
    ],
  });
  expect(
    await pinActiveWorkerSecrets({
      output: prepared,
      activeVersionId: activePinnedVersion,
      bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }],
      requiredNames: ['AUTH_SECRET'],
    }),
  ).toBe(true);
  return prepared;
}

type ContainerMode =
  | 'create'
  | 'existing'
  | 'pending'
  | 'image-error'
  | 'foreign'
  | 'lost-readback'
  | 'local'
  | 'lost-image-metadata'
  | 'foreign-namespace'
  | 'settings-change'
  | 'keys-change'
  | 'omitted-defaults'
  | 'readiness-failure'
  | 'key-order';

/** A pinned Sandbox output and a fake Containers and Workers API that records each request. */
async function containerApi(mode: ContainerMode) {
  const prepared = await containerOutput();
  const built = await readBuildOutput(prepared.directory);
  const existing = [
    'existing',
    'foreign',
    'lost-readback',
    'settings-change',
    'keys-change',
    'omitted-defaults',
    'readiness-failure',
    'key-order',
  ].includes(mode);
  const expectedImages =
    mode === 'key-order'
      ? { first: containerImage, second: containerImage }
      : { default: containerImage };
  await writeContainerConfig({
    root: prepared.directory,
    directoryName: 'sandbox',
    config: BuildOutputContainerConfigSchema.parse({
      ...built.containers[0].config,
      observability: { logs: { enabled: true } },
      ...(mode === 'keys-change'
        ? { authorizedKeys: [{ name: 'new-key', publicKey: 'ssh-ed25519 new' }] }
        : {}),
      ...(mode === 'omitted-defaults'
        ? {
            observability: { logs: { enabled: false } },
            ssh: { enabled: false, port: 22 },
            authorizedKeys: [],
            unsafe: { configuration: { experimental_flags: [] } },
          }
        : {}),
      ...(mode === 'key-order'
        ? {
            ssh: { enabled: true, port: 2222 },
            unsafe: { configuration: { experimental_flags: ['fixture-b', 'fixture-a'] } },
            images: { first: { reference: containerImage }, second: { reference: containerImage } },
          }
        : {}),
      ...(mode === 'local'
        ? { images: { default: { localReference: 'void-sandbox-build:fixture' } } }
        : {}),
    }),
  });
  const requests: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
  let application: Record<string, unknown> | undefined = existing
    ? {
        id: containerNamespace,
        name: mode === 'foreign' ? 'foreign-app' : 'sandbox',
        scheduling_policy: 'durable_object',
        durable_objects: { namespace_id: containerNamespace },
        ...(mode === 'omitted-defaults'
          ? {}
          : { observability: { logs: { enabled: mode !== 'settings-change' } } }),
        ...(mode === 'keys-change'
          ? {
              configuration: {
                authorized_keys: [{ name: 'old-key', public_key: 'ssh-ed25519 old' }],
              },
            }
          : {}),
        ...(mode === 'key-order'
          ? {
              configuration: {
                wrangler_ssh: { port: 2222, enabled: true },
                authorized_keys: [],
                experimental_flags: ['fixture-a', 'fixture-b'],
              },
            }
          : {}),
      }
    : undefined;
  const counts = { imageAttempts: 0, versionVisibleAttempts: 0 };
  let applicationReads = 0;
  const originalApplication = structuredClone(application);
  const server = createServer(async (request, response) => {
    const chunks: Array<Buffer> = [];
    for await (const chunk of request) {
      chunks.push(Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString('utf8');
    const row = { method: request.method!, url: request.url!, body: text ? JSON.parse(text) : {} };
    requests.push(row);
    let status = 200;
    let result: unknown;
    let code = 0;
    const binding = {
      name: 'SANDBOX',
      type: 'durable_object_namespace',
      class_name: 'Sandbox',
      namespace_id: containerNamespace,
    };
    if (row.url.endsWith(`/versions/${activePinnedVersion}`)) {
      result = {
        id: activePinnedVersion,
        bindings: [
          { name: 'AUTH_SECRET', type: 'secret_text' },
          ...(existing ? [{ ...binding, script_name: 'void-test' }] : []),
        ],
      };
    } else if (row.url.endsWith('/image-preparations')) {
      result = {
        image: row.body.image,
        status:
          mode === 'image-error'
            ? 'error'
            : mode === 'pending' && ++counts.imageAttempts === 1
              ? 'pending'
              : 'ready',
      };
    } else if (row.method === 'POST' && row.url.includes('/workers/workers/void-test/versions')) {
      result = {
        id: uploadedPinnedVersion,
        urls: ['https://22222222-void-test.account.workers.dev'],
      };
    } else if (row.url.endsWith(`/scripts/void-test/versions/${uploadedPinnedVersion}`)) {
      if (mode === 'pending' && ++counts.versionVisibleAttempts === 1) {
        status = 404;
        code = 100_146;
      } else {
        result = {
          id: uploadedPinnedVersion,
          resources: {
            bindings:
              mode === 'foreign-namespace'
                ? [{ ...binding, script_name: 'foreign-worker' }]
                : [binding],
            script_runtime: {
              containers:
                mode === 'lost-image-metadata'
                  ? [{ class_name: 'Sandbox' }]
                  : [
                      {
                        name: 'sandbox',
                        class_name: 'Sandbox',
                        images:
                          mode === 'key-order'
                            ? { second: containerImage, first: containerImage }
                            : expectedImages,
                      },
                    ],
            },
          },
        };
      }
    } else if (row.url.endsWith(`/applications/${containerNamespace}`)) {
      if (!application) {
        status = 404;
      } else if (row.method === 'PATCH') {
        application = { ...application, ...row.body };
        result = application;
      } else {
        result =
          mode === 'lost-readback' && ++applicationReads > 1
            ? { ...application, durable_objects: { namespace_id: 'f'.repeat(32) } }
            : application;
      }
    } else if (row.url.endsWith('/applications') && row.method === 'POST') {
      application = { ...row.body, id: containerNamespace };
      result = application;
    } else {
      status = 500;
    }
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(
      JSON.stringify({
        success: status === 200,
        result: result ?? null,
        errors: status === 200 ? [] : [{ code, message: 'private-provider-detail' }],
      }),
    );
  });
  return {
    prepared,
    existing,
    expectedImages,
    requests,
    counts,
    originalApplication,
    application: () => application,
    apiBaseUrl: await listen(server),
  };
}

serialIt.each(['settings-change', 'keys-change', 'readiness-failure'] as const)(
  'leaves the live Sandbox application unchanged when activation stops: %s',
  async (mode) => {
    const api = await containerApi(mode);
    try {
      const changedSettings = mode !== 'readiness-failure';
      const commands: Array<Array<string>> = [];
      const runner = createCfVersionRunner({
        output: api.prepared,
        workerName: 'void-test',
        verifyResources: async () => ({ status: 0, stdout: '', stderr: '' }),
        runCf: (args) => {
          commands.push(args);
          if (args.slice(0, 3).join(' ') === 'workers deployments list') {
            return {
              status: 0,
              stdout: JSON.stringify({
                deployments: [{ versions: [{ version_id: activePinnedVersion, percentage: 100 }] }],
              }),
              stderr: '',
            };
          }
          expect(args.slice(0, 3)).toEqual(['workers', 'versions', 'get']);
          return {
            status: 0,
            stdout: JSON.stringify({ id: activePinnedVersion, bindings: [] }),
            stderr: '',
          };
        },
        pinnedUpload: {
          accountId: 'account-id',
          apiBaseUrl: api.apiBaseUrl,
          getToken: async () => ({ ok: true, token: 'synthetic-token' }),
          verifyUploader: () => true,
        },
      });
      const readiness = vi.fn(async () => Response.json({ ready: false }, { status: 503 }));
      const result = await activateCloudflareVersion({
        runWrangler: runner,
        workerName: 'void-test',
        configPath: join(outputRoot(api.prepared), 'dist/ssr/wrangler.json'),
        verifyUploader: () => true,
        message: 'Verify Container candidate isolation.',
        readinessAttempts: 1,
        fetch: readiness,
      });
      expect(result).toMatchObject({
        ok: false,
        reason: changedSettings ? 'upload-failed' : 'readiness-failed',
      });
      expect(readiness).toHaveBeenCalledTimes(changedSettings ? 0 : 1);
      expect(api.requests.filter((row) => row.method === 'PATCH')).toEqual([]);
      expect(api.application()).toEqual(api.originalApplication);
      expect(
        commands.some((args) => args.slice(0, 3).join(' ') === 'workers deployments create'),
      ).toBe(false);
      if (changedSettings) {
        expect(result).toHaveProperty(
          'diagnostic',
          expect.stringContaining('settings differ from the live application'),
        );
        expect(api.requests.every((row) => row.method === 'GET')).toBe(true);
      }
    } finally {
      await api.prepared.dispose();
    }
  },
);

serialIt.each([
  'create',
  'existing',
  'pending',
  'image-error',
  'foreign',
  'lost-readback',
  'local',
  'lost-image-metadata',
  'foreign-namespace',
  'omitted-defaults',
  'key-order',
] as const)('preserves pinned Sandbox image and application lifecycle: %s', async (mode) => {
  const { prepared, requests, counts, existing, expectedImages, apiBaseUrl } =
    await containerApi(mode);
  // Only this fake API's two fixed polling waits are scheduled immediately.
  // Real HTTP, subprocess deadlines and the separate timeout regressions retain
  // their clocks. Assert the requested waits as well as both polling attempts.
  const delay = timers.setTimeout;
  const polling =
    mode === 'pending'
      ? vi.spyOn(timers, 'setTimeout').mockImplementation((ms, value, options) => {
          expect(ms).toBe(2000);
          return delay(0, value, options);
        })
      : undefined;
  // cf 1.0.0-beta.21 and later print the pushed image on stderr.
  const runCf = vi.fn(() => ({
    status: 0,
    stdout: '',
    stderr: '│  Pushed image: registry.cloudflare.com/account-id/sandbox:fixture\n',
  }));
  const inspect =
    mode === 'local'
      ? vi
          .spyOn(childProcess, 'execFile')
          .mockImplementation((_file, _args, _options, callback) => {
            (callback as (error: null, stdout: string, stderr: string) => void)(
              null,
              JSON.stringify([containerImage]),
              '',
            );
            return {} as ReturnType<typeof execFile>;
          })
      : undefined;
  syncBuiltinESMExports();
  try {
    const upload = uploadPinnedCloudflareVersion({
      output: prepared,
      accountId: 'account-id',
      apiBaseUrl,
      workerName: 'void-test',
      token: 'synthetic-token',
      atomic: true,
      verifyUploader: () => true,
      runCf,
    });
    if (mode === 'image-error' || mode === 'foreign') {
      await expect(upload).rejects.toThrow(
        mode === 'image-error' ? 'image preparation failed' : 'application identity',
      );
      expect(
        requests.some(
          (row) => row.method === 'POST' && row.url.includes('/workers/workers/void-test/versions'),
        ),
      ).toBe(false);
    } else if (['lost-readback', 'lost-image-metadata', 'foreign-namespace'].includes(mode)) {
      await expect(upload).rejects.toThrow(
        `version ${uploadedPinnedVersion} was uploaded and may already be published`,
      );
      expect(requests.filter((row) => row.method === 'PATCH')).toHaveLength(0);
      if (mode !== 'lost-readback') {
        expect(requests.some((row) => row.url.includes('/applications'))).toBe(false);
      }
    } else {
      expect((await upload).id).toBe(uploadedPinnedVersion);
      const post = requests.find(
        (row) => row.method === 'POST' && row.url.includes('/workers/workers/void-test/versions'),
      )!;
      expect(post.body.bindings).toContainEqual({
        name: 'AUTH_SECRET',
        type: 'inherit',
        version_id: activePinnedVersion,
      });
      expect(post.body.bindings).toContainEqual({
        name: 'SANDBOX',
        type: 'durable_object_namespace',
        class_name: 'Sandbox',
      });
      expect(post.body.containers).toEqual([
        { name: 'sandbox', class_name: 'Sandbox', images: expectedImages },
      ]);
      // Live classes carry no state, as in cf's upload of the same Build Output.
      expectSameJson(post.body.exports, {
        OldRoom: { type: 'durable-object', state: 'renamed', renamed_to: 'Room' },
        Removed: { type: 'durable-object', state: 'deleted' },
        Room: { type: 'durable-object', storage: 'sqlite' },
        Sandbox: { type: 'durable-object', storage: 'sqlite', container: 'sandbox' },
      });
      expect(requests.findIndex((row) => row.url.endsWith('/image-preparations'))).toBeLessThan(
        requests.indexOf(post),
      );
      const creates = requests.filter(
        (row) => row.method === 'POST' && row.url.endsWith('/applications'),
      );
      expect(creates).toHaveLength(existing ? 0 : 1);
      if (!existing) {
        expect(creates[0].body).toEqual({
          name: 'sandbox',
          scheduling_policy: 'durable_object',
          durable_objects: { namespace_id: containerNamespace },
          observability: { logs: { enabled: true } },
        });
      } else {
        expect(requests.filter((row) => row.method === 'PATCH')).toHaveLength(0);
      }
      expect(requests.at(-1)?.method).toBe('GET');
      if (mode === 'pending') {
        expect(polling).toHaveBeenCalledTimes(2);
        expect(counts.imageAttempts).toBe(2);
        expect(counts.versionVisibleAttempts).toBe(2);
      }
      if (mode === 'local') {
        expect(runCf).toHaveBeenCalledWith(
          ['containers', 'push', '--tag', 'void-sandbox-build:fixture'],
          expect.objectContaining({
            cwd: prepared.directory,
            capture: true,
            timeoutMs: expect.any(Number),
            maxOutputBytes: 16 * 1024 * 1024,
          }),
        );
        expect(inspect).toHaveBeenCalledWith(
          expect.any(String),
          [
            'image',
            'inspect',
            '--format',
            '{{json .RepoDigests}}',
            'registry.cloudflare.com/account-id/sandbox:fixture',
          ],
          expect.objectContaining({ timeout: expect.any(Number) }),
          expect.any(Function),
        );
      } else {
        expect(runCf).not.toHaveBeenCalled();
      }
    }
  } finally {
    inspect?.mockRestore();
    syncBuiltinESMExports();
    await prepared.dispose();
  }
});

it.each([false, true])(
  'publishes the intended custom domain and Worker settings before pinned-secret bootstrap readiness (atomic=%s)',
  async (atomic) => {
    const current = '11111111-1111-4111-8111-111111111111';
    const next = '22222222-2222-4222-8222-222222222222';
    const domain = 'app.example.com';
    const observability = { enabled: true, logs: { enabled: true }, traces: { enabled: true } };
    const tailConsumers = [{ service: 'tail-worker' }];
    const triggerConfig = {
      workers_dev: false,
      preview_urls: false,
      routes: [{ pattern: domain, custom_domain: true }],
      crons: [],
      queueConsumers: [],
      workflows: [],
      observability,
      tailConsumers,
    };
    const prepared = await output({
      observability,
      tail_consumers: tailConsumers,
      workers_dev: false,
      preview_urls: false,
      routes: triggerConfig.routes,
      secrets: { required: ['AUTH_SECRET'] },
    });
    const events: Array<string> = [];
    let active = current;
    let published = false;
    const server = createServer(async (request, response) => {
      if (request.method === 'PATCH') {
        expect(request.url).toBe(
          '/client/v4/accounts/account-id/workers/scripts/void-test/script-settings',
        );
        const chunks: Array<Buffer> = [];
        for await (const chunk of request) {
          chunks.push(Buffer.from(chunk));
        }
        expect(JSON.parse(Buffer.concat(chunks).toString())).toEqual({
          observability,
          tail_consumers: tailConsumers,
        });
        expect(active).toBe(next);
        events.push('settings');
      }
      if (request.method === 'POST') {
        const chunks: Array<Buffer> = [];
        for await (const chunk of request) {
          chunks.push(Buffer.from(chunk));
        }
        // Tail consumers are a Worker setting; the version upload does not apply them.
        expect(JSON.parse(Buffer.concat(chunks).toString())).not.toHaveProperty('tail_consumers');
      }
      request.resume();
      response.writeHead(200, { 'Content-Type': 'application/json' });
      const upload = request.method === 'POST';
      if (upload && request.url?.endsWith('?deploy=true')) {
        active = next;
        events.push('activate');
      }
      response.end(
        JSON.stringify({
          success: true,
          errors: [],
          result: upload
            ? { id: next, urls: [] }
            : { id: current, bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }] },
        }),
      );
    });
    const apiBaseUrl = await listen(server);
    try {
      const pinActiveSecrets = createActiveSecretPinner({
        output: prepared,
        handoffPending: false,
        requiredNames: ['AUTH_SECRET'],
      })!;
      // A secret-only first Worker can already require version-pinned inheritance.
      await pinActiveSecrets(current, [{ name: 'AUTH_SECRET', type: 'secret_text' }]);
      const runCf = async (args: Array<string>, options: { cwd: string }) => {
        if (args.slice(0, 3).join(' ') === 'workers deployments list') {
          return {
            status: 0,
            stderr: '',
            stdout: JSON.stringify({
              deployments: [{ versions: [{ version_id: active, percentage: 100 }] }],
            }),
          };
        }
        if (args.slice(0, 3).join(' ') === 'workers versions get') {
          return {
            status: 0,
            stderr: '',
            stdout: JSON.stringify({
              id: args[3],
              bindings: [{ name: 'AUTH_SECRET', type: 'secret_text' }],
            }),
          };
        }
        expect(args).toEqual(['workers', 'triggers', 'deploy', '--prebuilt']);
        const config = JSON.parse(await readFile(getWorkerConfigPath(options.cwd), 'utf8'));
        expect(active).toBe(next);
        expect(config.domains).toEqual([domain]);
        expect(config.workersDev).toBe(false);
        expect(config.previewUrls).toBe(false);
        expect(config.env).toEqual({ AUTH_SECRET: { type: 'secret' } });
        published = true;
        events.push('publish-domain');
        return { status: 0, stdout: '', stderr: '' };
      };
      const runner = createCfVersionRunner({
        output: prepared,
        workerName: 'void-test',
        runCf,
        verifyResources: createCfResourceVerifier({
          configPath: join(outputRoot(prepared), 'dist/ssr/wrangler.json'),
          runCf,
          runWrangler: () => {
            throw new Error('An app without paid bindings must not probe paid services.');
          },
          verifyCompatibilityRunner: () => true,
        }),
        pinnedUpload: {
          accountId: 'account-id',
          apiBaseUrl,
          getToken: async () => ({ ok: true, token: 'synthetic-token' }),
          verifyUploader: () => true,
        },
      });
      const result = await activateCloudflareVersion({
        runWrangler: runner,
        workerName: 'void-test',
        configPath: join(outputRoot(prepared), 'dist/ssr/wrangler.json'),
        verifyUploader: () => true,
        pinActiveSecrets,
        atomic,
        allowFirstDeploymentBootstrap: true,
        readinessAttempts: 1,
        message: encodeCloudflareVersionMessage([], triggerConfig),
        fetch: async (url) => {
          expect(url).toBe(`https://${domain}/__void/ready`);
          events.push('readiness');
          return Response.json({ ready: published });
        },
      });
      expect(result, JSON.stringify({ result, events })).toMatchObject({
        ok: true,
        versionId: next,
        previewUrl: `https://${domain}`,
      });
      expect(events).toEqual(['activate', 'publish-domain', 'settings', 'readiness']);
    } finally {
      await prepared.dispose();
    }
  },
);

it('does not pin active secrets during an existing-Worker handoff', async () => {
  const prepared = await output();
  try {
    expect(
      createActiveSecretPinner({ output: prepared, handoffPending: true, requiredNames: [] }),
    ).toBeUndefined();
  } finally {
    await prepared.dispose();
  }
});

it('refuses to pin when a required secret is absent from the live version', async () => {
  const prepared = await output({ secrets: { required: ['AUTH_SECRET'] } });
  try {
    expect(
      await pinActiveWorkerSecrets({
        output: prepared,
        activeVersionId: '11111111-1111-4111-8111-111111111111',
        bindings: [],
        requiredNames: ['AUTH_SECRET'],
      }),
    ).toBe(false);
  } finally {
    await prepared.dispose();
  }
});

it(
  'does not delegate credentialed commands to a project-local cf',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-cf-pinned-command-'));
    roots.push(root);
    const local = join(root, 'node_modules', 'cf');
    await mkdir(local, { recursive: true });
    await writeFile(join(root, 'package.json'), '{}');
    await writeFile(
      join(local, 'package.json'),
      JSON.stringify({ name: 'cf', version: '0.0.0', bin: { cf: 'fake.cjs' } }),
    );
    await writeFile(join(local, 'fake.cjs'), 'console.log("UNPINNED_PROJECT_CF_EXECUTED");');
    const env = {
      PATH: process.env.PATH,
      CI: 'true',
      CLI_VERSION: 'inherited-version void/stale',
      CLOUDFLARE_API_TOKEN: 'synthetic-token',
    };
    const command = createCfCommand({
      root,
      accountId: 'test-account',
      apiBaseUrl: 'https://api.cloudflare.com/client/v4',
      verifyUploader: () => true,
      env: () => env,
    });
    const result = await command(['--version'], { cwd: root, capture: false });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('UNPINNED_PROJECT_CF_EXECUTED');
    expect(result.stdout.trim()).toBe(`${pinnedCfVersion} void/${voidVersion}`);
    expect(env.CLI_VERSION).toBe('inherited-version void/stale');
  },
  REAL_CF_TIMEOUT_MS,
);

it(
  "runs every cf command as Void's session, even from a directory bound to another profile",
  async () => {
    // cf picks a profile per working directory. Activation runs cf from the build output, so a
    // binding there must not switch the deploy to another Cloudflare user.
    const home = await mkdtemp(join(tmpdir(), 'void-cf-profile-home-'));
    const root = await realpath(await mkdtemp(join(tmpdir(), 'void-cf-profile-project-')));
    roots.push(home, root);
    const output = join(root, '.cloudflare', 'output');
    await mkdir(output, { recursive: true });
    await mkdir(join(home, 'cloudflare', 'profiles'), { recursive: true });
    await writeFile(
      join(home, 'cloudflare', 'profiles', 'directory-bindings.json'),
      JSON.stringify({ [root]: 'personal', [output]: 'work' }),
    );
    vi.stubEnv('XDG_CONFIG_HOME', home);
    vi.stubEnv('CLOUDFLARE_AUTH_PROFILE', '');
    try {
      const command = createCfCommand({
        root,
        accountId: 'test-account',
        apiBaseUrl: 'http://127.0.0.1:1',
        verifyUploader: () => true,
        env: () => ({ PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home }),
      });
      const result = await command(['auth', 'whoami', '--json'], { cwd: output, capture: true });
      const identity = JSON.parse(result.stdout) as { profile?: { name?: string } };
      expect(identity.profile?.name, result.stderr).toBe('personal');
    } finally {
      vi.unstubAllEnvs();
    }
  },
  REAL_CF_TIMEOUT_MS,
);

serialIt.each([
  { diagnostic: 'synthetic provider failure [10007]', args: ['--version'] },
  {
    diagnostic: 'You cannot upload a new version of a Worker that does not yet exist.',
    args: ['workers', 'versions', 'create', '--prebuilt'],
  },
])(
  'does not classify buffered diagnostics from a terminated real cf process ($diagnostic)',
  async ({ diagnostic, args }) => {
    const root = await mkdtemp(join(tmpdir(), 'void-cf-interrupted-command-'));
    roots.push(root);
    const preload = join(root, 'interrupt.cjs');
    await writeFile(
      preload,
      `process.stderr.write(${JSON.stringify(diagnostic + '\n')});\n` +
        `setInterval(() => {}, 1 << 30);\n`,
    );
    const command = createCfCommand({
      root,
      accountId: 'test-account',
      apiBaseUrl: 'https://api.cloudflare.com/client/v4',
      verifyUploader: () => true,
      env: () => ({
        PATH: process.env.PATH,
        NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
        CI: 'true',
      }),
    });
    const spawn = childProcess.spawn;
    // Windows does not report a signal when a process kills itself. Terminate
    // the real child from its parent after the diagnostic is buffered instead.
    const spawnSpy = vi.spyOn(childProcess, 'spawn').mockImplementation((...args) => {
      const child = spawn(...args);
      child.stderr?.once('data', () => child.kill('SIGTERM'));
      return child;
    });
    syncBuiltinESMExports();
    let result: Awaited<ReturnType<typeof command>>;
    try {
      result = await command(args, { cwd: root, capture: true });
    } finally {
      spawnSpy.mockRestore();
      syncBuiltinESMExports();
    }
    expect(result.status).toBe(1);
    expect(result.signal).toBe('SIGTERM');
    expect(result.stderr).toContain(diagnostic);
    expect(result.errorCode).toBeUndefined();
    expect(result.errors).toBeUndefined();
    expect(result.failure).toBeUndefined();
  },
  REAL_CF_TIMEOUT_MS,
);

it('preserves interruption provenance before interpreting an empty cf deployment list', async () => {
  const prepared = await output();
  try {
    const run = createCfVersionRunner({
      output: prepared,
      workerName: 'site',
      runCf: async () => ({
        status: 0,
        signal: 'SIGTERM',
        stdout: '',
        stderr: '',
        data: { deployments: [] },
      }),
      verifyResources: async () => ({ status: 0, stdout: '', stderr: '' }),
    });
    const result = await run({ type: 'deployments.status', workerName: 'site' }, { capture: true });
    expect(result.signal).toBe('SIGTERM');
    expect(result.errorCode).toBeUndefined();
  } finally {
    await prepared.dispose();
  }
});

it('uses the configured HTTP proxy for direct cf activation reads', async () => {
  const root = await mkdtemp(join(tmpdir(), 'void-cf-proxy-read-'));
  roots.push(root);
  const requests: Array<string> = [];
  const respond = (
    request: import('node:http').IncomingMessage,
    response: import('node:http').ServerResponse,
  ) => {
    requests.push(new URL(request.url ?? '/', 'http://cf-proxy-test.invalid').href);
    request.resume();
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(
      JSON.stringify({
        success: true,
        errors: [],
        result: [{ id: '00000000-0000-0000-0000-000000000001', number: 1 }],
      }),
    );
  };
  const api = createServer(respond);
  const proxy = createServer(respond);
  const tunnels = new Set<Duplex>();
  proxy.on('connect', (_request, socket, head) => {
    const upstream = connect((api.address() as AddressInfo).port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) {
        upstream.write(head);
      }
      socket.pipe(upstream).pipe(socket);
    });
    tunnels.add(socket);
    tunnels.add(upstream);
    socket.on('close', () => tunnels.delete(socket));
    upstream.on('close', () => tunnels.delete(upstream));
    upstream.on('error', () => socket.destroy());
  });
  await listen(api);
  const proxyUrl = new URL(await listen(proxy)).origin;
  // Open tunnels keep the servers from closing.
  cleanups.push(() => {
    for (const tunnel of tunnels) {
      tunnel.destroy();
    }
  });
  const apiBaseUrl = 'http://cf-proxy-test.invalid/client/v4';
  const result = await pinnedCf(apiBaseUrl, 'test-account', { HTTP_PROXY: proxyUrl, NO_PROXY: '' })(
    ['workers', 'versions', 'list', '--worker-id', 'proxy-worker'],
    { cwd: root, capture: true },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('00000000-0000-0000-0000-000000000001');
  expect(requests).toEqual([
    'http://cf-proxy-test.invalid/client/v4/accounts/test-account/workers/workers/proxy-worker/versions',
  ]);
}, 30_000);

it('marks a version list whose pages overlap as a changed history', async () => {
  const prepared = await output();
  try {
    const page = (first: number) =>
      Array.from({ length: 10 }, (_, index) => ({
        id: `v${first + index}`,
        number: first + index,
      }));
    const runner = createCfVersionRunner({
      output: prepared,
      workerName: 'void-test',
      verifyResources: async () => ({ status: 0, stdout: '', stderr: '' }),
      runCf: (args) => ({
        status: 0,
        // A write between the reads moved page 2 up to overlap page 1.
        stdout: JSON.stringify(args.at(-1) === '1' ? page(5) : page(10)),
        stderr: '',
      }),
    });
    const result = await runner(
      { type: 'versions.list', configPath: 'generated.json', workerName: 'void-test' },
      { capture: true },
    );
    expect(result).toMatchObject({
      status: 1,
      stderr: 'The Cloudflare Worker version history changed during inspection.',
      failure: 'version-history-changed',
    });
  } finally {
    await prepared.dispose();
  }
});

it('preserves activation metadata and sorts cf version history for the existing protocol', async () => {
  const prepared = await output();
  try {
    const calls: Array<Array<string>> = [];
    const runner = createCfVersionRunner({
      output: prepared,
      workerName: 'void-test',
      verifyResources: async () => ({ status: 0, stdout: '', stderr: '' }),
      runCf: (args) => {
        calls.push(args);
        if (args[1] === 'deployments' && args[2] === 'list') {
          return {
            status: 0,
            stdout: JSON.stringify({
              deployments: [{ versions: [{ version_id: 'one', percentage: 100 }] }],
            }),
            stderr: '',
          };
        }
        if (args[1] === 'versions' && args[2] === 'list') {
          return {
            status: 0,
            stdout: JSON.stringify([
              { id: 'two', number: 2 },
              { id: 'one', number: 1 },
            ]),
            stderr: '',
          };
        }
        return {
          status: 0,
          stdout: 'Worker Version ID: 00000000-0000-0000-0000-000000000001',
          stderr: '',
        };
      },
    });
    const target = { configPath: 'generated.json', workerName: 'void-test' };
    const deployment = await runner({ type: 'deployments.status', ...target }, { capture: true });
    expect(deployment.data).toEqual({
      versions: [{ version_id: 'one', percentage: 100 }],
    });
    const versions = await runner({ type: 'versions.list', ...target }, { capture: true });
    expect((versions.data as Array<{ id: string }>).map((item: { id: string }) => item.id)).toEqual(
      ['one', 'two'],
    );
    expect(calls.at(-1)).toEqual([
      'workers',
      'versions',
      'list',
      '--worker-id',
      'void-test',
      '--per-page',
      '10',
      '--page',
      '1',
    ]);
    await runner(
      {
        type: 'versions.upload',
        ...target,
        message: 'void:metadata',
        previewAlias: 'void-ready',
      },
      { capture: true },
    );
    expect(calls.at(-1)).toEqual([
      'workers',
      'versions',
      'create',
      '--prebuilt',
      '--message=void:metadata',
      '--preview-alias',
      'void-ready',
    ]);
    // A leading "-" stays part of the message, not a cf flag.
    await runner({ type: 'worker.deploy', ...target, message: '-void' }, { capture: true });
    expect(calls.at(-1)).toEqual(['deploy', '--prebuilt', '--message=-void']);
    await runner(
      {
        type: 'versions.deploy',
        ...target,
        message: 'void:metadata',
        versions: [{ versionId: '00000000-0000-0000-0000-000000000001', percentage: 100 }],
      },
      { capture: false },
    );
    const deployArgs = calls.at(-1)!;
    expect(deployArgs.slice(0, 3)).toEqual(['workers', 'deployments', 'create']);
    expect(JSON.parse(deployArgs[deployArgs.indexOf('--body') + 1])).toMatchObject({
      strategy: 'percentage',
      annotations: { 'workers/message': 'void:metadata' },
      versions: [{ version_id: '00000000-0000-0000-0000-000000000001', percentage: 100 }],
    });
  } finally {
    await prepared.dispose();
  }
});

it.each([undefined, false, true])(
  'passes bypassDeploymentChecks=%s only when true with and without a deployment body',
  async (bypassDeploymentChecks) => {
    const prepared = await output();
    try {
      const calls: Array<Array<string>> = [];
      const runner = createCfVersionRunner({
        output: prepared,
        workerName: 'void-test',
        verifyResources: async () => ({ status: 0, stdout: '', stderr: '' }),
        runCf: (args) => {
          calls.push(args);
          return { status: 0, stdout: '', stderr: '' };
        },
      });
      const large = encodeCloudflareVersionMessage(['migration'.repeat(200)]);
      for (const message of [undefined, 'Void automatic rollback after readiness failed.', large]) {
        const result = await runner(
          {
            type: 'versions.deploy',
            workerName: 'void-test',
            versions: [{ versionId: '00000000-0000-0000-0000-000000000001', percentage: 100 }],
            message,
            bypassDeploymentChecks,
          },
          { capture: false },
        );
        expect(result.status).toBe(0);
        const args = calls.at(-1)!;
        expect(args.includes('--bypass-deployment-checks')).toBe(bypassDeploymentChecks === true);
        expect(args.includes('--body')).toBe(message !== undefined);
        if (message === large) {
          expect(JSON.parse(args[args.indexOf('--body') + 1]).annotations['workers/message']).toBe(
            cloudflareVersionMessageReference(large),
          );
        }
        expect(args).toContain('--versions');
      }
    } finally {
      await prepared.dispose();
    }
  },
);

it.each(['newest-first', 'oldest-first'] as const)(
  'reads the actual latest ten versions when cf pages %s',
  async (order) => {
    const prepared = await output();
    try {
      const history = Array.from({ length: 25 }, (_, index) => ({
        id: `version-${index + 1}`,
        number: index + 1,
      }));
      const ordered = order === 'newest-first' ? history.reverse() : history;
      const pages: Array<number> = [];
      const runner = createCfVersionRunner({
        output: prepared,
        workerName: 'void-test',
        verifyResources: async () => ({ status: 0, stdout: '', stderr: '' }),
        runCf: (args) => {
          const page = Number(args[args.indexOf('--page') + 1]);
          pages.push(page);
          return {
            status: 0,
            stdout: JSON.stringify(ordered.slice((page - 1) * 10, page * 10)),
            stderr: '',
          };
        },
      });
      const result = await runner(
        { type: 'versions.list', workerName: 'void-test' },
        { capture: true },
      );
      expect(
        (result.data as Array<{ number: number }>).map((item: { number: number }) => item.number),
      ).toEqual(Array.from({ length: 10 }, (_, index) => index + 16));
      expect(pages).toEqual(order === 'newest-first' ? [1, 2] : [1, 2, 3]);
    } finally {
      await prepared.dispose();
    }
  },
);

it.each([
  { label: 'enable', observability: { enabled: true, traces: { enabled: true } }, rejected: false },
  { label: 'disable', observability: { enabled: false }, rejected: false },
  { label: 'omit', observability: undefined, rejected: false },
  { label: 'reject', observability: { enabled: true }, rejected: true },
  {
    label: 'tail consumers',
    observability: undefined,
    tailConsumers: [{ service: 'tail-worker' }],
    rejected: false,
  },
])(
  'publishes explicit Worker settings with the real cf trigger transport: $label',
  async ({ observability, tailConsumers, rejected }) => {
    const prepared = await output({
      workers_dev: false,
      preview_urls: false,
      observability,
      tail_consumers: tailConsumers,
    });
    const requests: Array<{ method: string; path: string; body: unknown; authorization?: string }> =
      [];
    const apiBaseUrl = await listen(
      createServer(async (request, response) => {
        const chunks: Array<Buffer> = [];
        for await (const chunk of request) {
          chunks.push(Buffer.from(chunk));
        }
        const text = Buffer.concat(chunks).toString();
        requests.push({
          method: request.method ?? '',
          path: request.url ?? '',
          body: text ? JSON.parse(text) : undefined,
          authorization: request.headers.authorization,
        });
        const failed = rejected && request.method === 'PATCH';
        response.writeHead(failed ? 403 : 200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            success: !failed,
            result: request.url?.endsWith('/workers/subdomain')
              ? { subdomain: 'fixture' }
              : { subdomain: { enabled: false, previews_enabled: false }, observability },
          }),
        );
      }),
    );
    try {
      const runner = createCfVersionRunner({
        output: prepared,
        workerName: 'void-test',
        runCf: pinnedCf(apiBaseUrl),
        verifyResources: async () => ({ status: 0, stdout: '', stderr: '' }),
        pinnedUpload: {
          accountId: 'account-id',
          apiBaseUrl,
          getToken: async () => ({ ok: true, token: 'synthetic-token' }),
          verifyUploader: () => true,
        },
      });
      const configPath = join(outputRoot(prepared), 'dist/ssr/wrangler.json');
      const result = await deployCloudflareVersionTriggers({
        runWrangler: runner,
        workerName: 'void-test',
        configPath,
        triggerConfig: readCloudflareTriggerConfig(configPath),
      });
      expect(result, result.stdout + result.stderr).toMatchObject({ status: rejected ? 1 : 0 });
      expect(requests.filter(({ method }) => method === 'PATCH')).toEqual(
        observability || tailConsumers
          ? [
              {
                method: 'PATCH',
                path: '/client/v4/accounts/account-id/workers/scripts/void-test/script-settings',
                body: {
                  ...(observability ? { observability } : {}),
                  ...(tailConsumers ? { tail_consumers: tailConsumers } : {}),
                },
                authorization: 'Bearer synthetic-token',
              },
            ]
          : [],
      );
      expect(requests.some(({ path }) => path.includes('/versions'))).toBe(false);
    } finally {
      await prepared.dispose();
    }
  },
  REAL_CF_TIMEOUT_MS,
);

it('applies the immutable trigger snapshot through a private cf output copy', async () => {
  const prepared = await output();
  const triggerConfig = join(roots[0], 'trigger.json');
  await writeFile(
    triggerConfig,
    JSON.stringify({
      name: 'void-test',
      workers_dev: false,
      preview_urls: true,
      triggers: { crons: ['0 * * * *'] },
    }),
  );
  let privateDirectory = '';
  try {
    const runner = createCfVersionRunner({
      output: prepared,
      workerName: 'void-test',
      verifyResources: async () => ({ status: 0, stdout: '', stderr: '' }),
      runCf: (args, run) => {
        expect(args).toEqual(['workers', 'triggers', 'deploy', '--prebuilt']);
        privateDirectory = run.cwd;
        expect(run.cwd).not.toBe(prepared.directory);
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    const result = await runner(
      { type: 'triggers.deploy', configPath: triggerConfig, workerName: 'void-test' },
      { capture: false },
    );
    expect(result.status).toBe(0);
    expect(await pathExists(privateDirectory)).toBe(false);
    expect(await pathExists(prepared.directory)).toBe(true);
  } finally {
    await prepared.dispose();
  }
});

it.each(['restore', 'remove', 'rename'] as const)(
  'replays workflow exports and schedules when triggers %s the previous workflow state',
  async (operation) => {
    const workflow = {
      binding: 'JOB',
      name: 'void-job',
      class_name: 'Job',
      schedules: ['0 * * * *'],
    };
    const prepared = await output({
      vars: { FIXED: 'value' },
      durable_objects: { bindings: [{ name: 'STATE', class_name: 'State' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['State'] }],
      workflows: operation === 'restore' ? [workflow] : [],
    });
    const desiredWorkflow = {
      ...workflow,
      name: operation === 'rename' ? 'renamed-job' : workflow.name,
      schedules: ['30 * * * *'],
      concurrency: { limit: 2 },
    };
    const removedNames: Array<string> = [];
    try {
      const calls: Array<Array<string>> = [];
      const runner = createCfVersionRunner({
        output: prepared,
        workerName: 'void-test',
        verifyResources: async () => ({ status: 0, stdout: '', stderr: '' }),
        clearWorkflowSchedules: async (request) => {
          if (request.type === 'triggers.clear-workflow-schedules') {
            removedNames.push(request.workflowName);
          }
          return { status: 0, stdout: '', stderr: '' };
        },
        runCf: async (args, { cwd }) => {
          calls.push(args);
          const worker = JSON.parse(await readFile(getWorkerConfigPath(cwd), 'utf8'));
          if (operation === 'remove') {
            expect(worker.exports.Job).toBeUndefined();
            expect(worker.env.JOB).toBeUndefined();
          } else {
            expect(worker.exports.Job).toEqual({
              type: 'workflow',
              name: desiredWorkflow.name,
              schedules: ['30 * * * *'],
              concurrency: { limit: 2 },
            });
            expect(worker.env.JOB).toMatchObject({
              type: 'workflow',
              name: desiredWorkflow.name,
              worker: 'void-test',
              exportName: 'Job',
            });
          }
          expect(worker.exports.State).toMatchObject({ type: 'durable-object', storage: 'sqlite' });
          expect(worker.env.STATE).toMatchObject({ type: 'durable-object' });
          expect(worker.env.FIXED).toEqual({ type: 'text', value: 'value' });
          return { status: 0, stdout: '', stderr: '' };
        },
      });
      const base = {
        workers_dev: true,
        preview_urls: true,
        routes: [],
        crons: [],
        queueConsumers: [],
      };
      const result = await deployCloudflareVersionTriggers({
        workerName: 'void-test',
        configPath: join(outputRoot(prepared), 'dist', 'ssr', 'wrangler.json'),
        runWrangler: runner,
        triggerConfig: {
          ...base,
          workflows: operation === 'remove' ? [] : [desiredWorkflow],
        },
        previousTriggerConfig: { ...base, workflows: [workflow] },
      });
      expect(result.status).toBe(0);
      expect(calls).toEqual([['workers', 'triggers', 'deploy', '--prebuilt']]);
      expect(removedNames).toEqual(operation === 'restore' ? [] : ['void-job']);
      const original = JSON.parse(await readFile(getWorkerConfigPath(prepared.directory), 'utf8'));
      expect(original.exports.Job?.schedules).toEqual(
        operation === 'restore' ? ['0 * * * *'] : undefined,
      );
    } finally {
      await prepared.dispose();
    }
  },
);

it(
  'preserves version exports while deferring replacement schedules in the real atomic cf upload',
  async () => {
    const workflow = {
      name: 'new',
      class_name: 'Job',
      binding: 'JOB',
      schedules: ['0 0 * * *'],
      limits: { steps: 400 },
      concurrency: { limit: 2 },
      default_retention: { success_retention: '1 day' },
    };
    const prepared = await output({
      workers_dev: false,
      preview_urls: false,
      workflows: [workflow],
    });
    const original = await readFile(getWorkerConfigPath(prepared.directory), 'utf8');
    const uploaded: Array<unknown> = [];
    const registered: Array<unknown> = [];
    const paths: Array<string> = [];
    const versionId = '22222222-2222-4222-8222-222222222222';
    const api = await listen(
      createServer(async (request, response) => {
        const path = new URL(request.url!, 'http://localhost').pathname;
        paths.push(request.method + ' ' + path);
        const chunks: Array<Buffer> = [];
        for await (const chunk of request) {
          chunks.push(Buffer.from(chunk));
        }
        const body = Buffer.concat(chunks);
        let result: unknown = {};
        if (path.endsWith('/workers/workers/void-test')) {
          result = { subdomain: { enabled: false, previews_enabled: false } };
        } else if (path.endsWith('/secrets')) {
          result = [];
        } else if (path.endsWith('/workers/services/void-test')) {
          result = {
            default_environment: {
              environment: 'production',
              script: { id: 'void-test', last_deployed_from: 'wrangler' },
            },
          };
        } else if (request.headers['content-type']?.includes('multipart/form-data')) {
          const form = await new Request('http://localhost', {
            method: 'POST',
            headers: { 'content-type': request.headers['content-type'] },
            body,
          }).formData();
          uploaded.push(JSON.parse(String(form.get('metadata'))).exports);
          result = {
            id: versionId,
            deployment_id: versionId,
            version_id: versionId,
            number: 2,
            resources: { script: { etag: 'test' } },
            startup_time_ms: 2,
            available_on_subdomain: false,
          };
        } else if (path.endsWith('/workflows/new')) {
          if (request.method === 'PUT') {
            registered.push(JSON.parse(body.toString('utf8')));
          }
          result = { name: 'new', class_name: 'Job', script_name: 'void-test' };
        } else if (path.endsWith('/workers/subdomain')) {
          result = { subdomain: 'fixture' };
        } else if (path.endsWith('/subdomain')) {
          result = { enabled: false, previews_enabled: false };
        } else if (path.endsWith('/deployments')) {
          result = { deployments: [] };
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ success: true, errors: [], messages: [], result }));
      }),
    );
    try {
      const runner = createCfVersionRunner({
        output: prepared,
        workerName: 'void-test',
        runCf: pinnedCf(api),
        verifyResources: async () => ({ status: 0, stdout: '', stderr: '' }),
      });
      const result = await runner(
        { type: 'worker.deploy', workerName: 'void-test', deferWorkflowSchedules: ['new'] },
        { capture: true },
      );
      const detail = JSON.stringify({ paths, result });
      expect(result, detail).toMatchObject({ status: 0, data: { versionId } });
      const { binding: _binding, class_name, schedules, ...settings } = workflow;
      expect(uploaded, detail).toEqual([{ Job: { type: 'workflow', ...settings, schedules } }]);
      const { name: _name, ...provider } = settings;
      const registration = { script_name: 'void-test', class_name, ...provider };
      expect(registered, detail).toEqual([registration]);
      const configPath = join(outputRoot(prepared), 'dist', 'ssr', 'wrangler.json');
      const reconciled = await deployCloudflareVersionTriggers({
        workerName: 'void-test',
        configPath,
        triggerConfig: readCloudflareTriggerConfig(configPath),
        runWrangler: runner,
      });
      expect(reconciled, reconciled.stderr).toMatchObject({ status: 0 });
      expect(registered).toEqual([
        registration,
        { ...registration, schedules: [{ cron: schedules[0] }] },
      ]);
      expect(await readFile(getWorkerConfigPath(prepared.directory), 'utf8')).toBe(original);
    } finally {
      await prepared.dispose();
    }
  },
  REAL_CF_TIMEOUT_MS,
);

it.each([
  {
    rows: [{ type: 'worker', script_name: 'void-test', consumer_id: 'owned-id' }],
    status: 0,
    remove: true,
  },
  { rows: [{ script: 'void-test', consumer_id: 'owned-id' }], status: 0, remove: true },
  {
    rows: [
      { type: 'worker', script_name: 'void-test', script: 'foreign', consumer_id: 'owned-id' },
    ],
    status: 1,
    remove: false,
  },
  {
    rows: [{ type: 'worker', script_name: null, script: 'void-test', consumer_id: 'owned-id' }],
    status: 1,
    remove: false,
  },
  {
    rows: [{ type: 'worker', script_name: '', consumer_id: 'owned-id' }],
    status: 1,
    remove: false,
  },
  {
    rows: [{ type: 'worker', script_name: 'void-test', consumer_id: '' }],
    status: 1,
    remove: false,
  },
  {
    rows: [{ type: 'http_pull', script_name: 'void-test', consumer_id: 'owned-id' }],
    status: 1,
    remove: false,
  },
  { rows: [{ type: 'worker', consumer_id: 'owned-id' }], status: 1, remove: false },
  {
    rows: [
      { type: 'worker', script_name: 'void-test', consumer_id: 'one' },
      { type: 'worker', script_name: 'void-test', consumer_id: 'two' },
    ],
    status: 1,
    remove: false,
  },
  {
    rows: [
      { type: 'worker', script_name: 'foreign', consumer_id: 'foreign-id' },
      { type: 'http_pull', consumer_id: 'pull-id' },
    ],
    status: 0,
    remove: false,
  },
])(
  'removes only an unambiguous Queue consumer Worker identity: $rows',
  async ({ rows, status, remove }) => {
    const prepared = await output();
    const calls: Array<Array<string>> = [];
    try {
      const runner = createCfVersionRunner({
        output: prepared,
        workerName: 'void-test',
        verifyResources: async () => ({ status: 0, stdout: '', stderr: '' }),
        runCf: (args) => {
          calls.push(args);
          return {
            status: 0,
            stdout: JSON.stringify(
              args[1] === 'list'
                ? [{ queue_name: 'jobs', queue_id: 'queue-id' }]
                : args[2] === 'list'
                  ? rows
                  : {},
            ),
            stderr: '',
          };
        },
      });
      const result = await runner(
        { type: 'queues.consumer.remove', queueName: 'jobs', workerName: 'void-test' },
        { capture: true },
      );
      expect(result.status).toBe(status);
      expect(calls.filter((args) => args[2] === 'delete')).toEqual(
        remove
          ? [['queues', 'consumers', 'delete', 'owned-id', '--queue-id', 'queue-id', '--force']]
          : [],
      );
    } finally {
      await prepared.dispose();
    }
  },
);

it('uses cf for Queue triggers, consumer cleanup, and version binding reads', async () => {
  const prepared = await output();
  const triggerConfig = join(outputRoot(prepared), 'legacy-trigger.json');
  await writeFile(
    triggerConfig,
    JSON.stringify({ name: 'void-test', queues: { consumers: [{ queue: 'jobs' }] } }),
  );
  const calls: Array<Array<string>> = [];
  try {
    const runner = createCfVersionRunner({
      output: prepared,
      workerName: 'void-test',
      verifyResources: async () => ({ status: 0, stdout: '', stderr: '' }),
      runCf: (args) => {
        calls.push(args);
        if (args[0] === 'queues' && args[1] === 'list') {
          return {
            status: 0,
            stdout: JSON.stringify([{ queue_name: 'jobs', queue_id: 'queue-id' }]),
            stderr: '',
          };
        }
        if (args[0] === 'queues' && args[1] === 'consumers' && args[2] === 'list') {
          return {
            status: 0,
            stdout: JSON.stringify([
              { type: 'worker', script_name: 'void-test', consumer_id: 'consumer-id' },
            ]),
            stderr: '',
          };
        }
        if (args[0] === 'workers' && args[1] === 'versions' && args[2] === 'get') {
          return {
            status: 0,
            stdout: JSON.stringify({
              id: 'version-id',
              bindings: [{ name: 'SECRET', type: 'secret_text' }],
            }),
            stderr: '',
          };
        }
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    const invalid = await runner(
      {
        type: 'versions.deploy',
        workerName: 'void-test',
        versions: [{ versionId: 'invalid', percentage: 100 }],
      },
      { capture: true },
    );
    expect(invalid.status).toBe(1);
    const trigger = await runner(
      { type: 'triggers.deploy', configPath: triggerConfig, workerName: 'void-test' },
      { capture: false },
    );
    expect(trigger.status).toBe(0);
    const remove = await runner(
      { type: 'queues.consumer.remove', queueName: 'jobs', workerName: 'void-test' },
      { capture: false },
    );
    expect(remove.status).toBe(0);
    const version = await runner(
      { type: 'versions.view', versionId: 'version-id', workerName: 'void-test' },
      { capture: true },
    );
    expect(
      (version.data as { resources: { bindings: Array<unknown> } }).resources.bindings,
    ).toEqual([{ name: 'SECRET', type: 'secret_text' }]);
    expect(calls).toContainEqual(['workers', 'triggers', 'deploy', '--prebuilt']);
    expect(calls).toContainEqual([
      'queues',
      'consumers',
      'delete',
      'consumer-id',
      '--queue-id',
      'queue-id',
      '--force',
    ]);
  } finally {
    await prepared.dispose();
  }
});

it('accepts only the staged static assets directory already sealed into prebuilt output', async () => {
  const prepared = await output();
  prepared.assetsDirectory = '/staged/assets';
  const calls: Array<Array<string>> = [];
  try {
    const runner = createCfVersionRunner({
      output: prepared,
      workerName: 'void-test',
      verifyResources: async () => ({ status: 0, stdout: '', stderr: '' }),
      runCf: (args) => {
        calls.push(args);
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    expect(
      (
        await runner(
          { type: 'versions.upload', workerName: 'void-test', assetsDirectory: '/staged/assets' },
          { capture: true },
        )
      ).status,
    ).toBe(0);
    expect(calls.at(-1)?.slice(0, 4)).toEqual(['workers', 'versions', 'create', '--prebuilt']);
    expect(
      (
        await runner(
          { type: 'worker.deploy', workerName: 'void-test', assetsDirectory: '/wrong/assets' },
          { capture: true },
        )
      ).status,
    ).toBe(1);
    expect(calls).toHaveLength(1);
  } finally {
    await prepared.dispose();
  }
});

it.each(['r2', 'queue'] as const)(
  'refuses every prebuilt mutation when a %s binding does not exist',
  async (missing) => {
    const prepared = await output({
      ...(missing === 'r2' ? { r2_buckets: [{ binding: 'BUCKET', bucket_name: 'bucket' }] } : {}),
      ...(missing === 'queue'
        ? { queues: { producers: [{ binding: 'QUEUE', queue: 'jobs' }] } }
        : {}),
    });
    const triggerConfig = join(outputRoot(prepared), 'triggers.json');
    await writeFile(triggerConfig, JSON.stringify({ name: 'void-test', workers_dev: true }));
    const cfCalls: Array<Array<string>> = [];
    const runCf = (args: Array<string>) => {
      cfCalls.push(args);
      return { status: 1, stdout: '', stderr: 'Resource not found.' };
    };
    const verifier = createCfResourceVerifier({
      configPath: join(outputRoot(prepared), 'dist', 'ssr', 'wrangler.json'),
      runCf,
      verifyCompatibilityRunner: () => true,
      runWrangler: operationFixture(async () => ({
        status: 1,
        stdout: '',
        stderr: 'Queue not found.',
      })),
    });
    try {
      const runner = createCfVersionRunner({
        output: prepared,
        workerName: 'void-test',
        runCf,
        verifyResources: verifier,
      });
      expect(
        (await runner({ type: 'versions.upload', workerName: 'void-test' }, { capture: true }))
          .status,
      ).toBe(1);
      expect(
        (await runner({ type: 'worker.deploy', workerName: 'void-test' }, { capture: true }))
          .status,
      ).toBe(1);
      expect(
        (
          await runner(
            { type: 'triggers.deploy', configPath: triggerConfig, workerName: 'void-test' },
            { capture: true },
          )
        ).status,
      ).toBe(1);
      expect(cfCalls.every((args) => args[0] === 'r2' && args[1] === 'buckets')).toBe(true);
      expect(cfCalls).toHaveLength(missing === 'r2' ? 3 : 0);
    } finally {
      await prepared.dispose();
    }
  },
  15_000,
);

it('uploads when existing R2 and Queue bindings are verified by exact identity', async () => {
  const prepared = await output({
    r2_buckets: [{ binding: 'BUCKET', bucket_name: 'bucket', jurisdiction: 'eu' }],
    queues: { producers: [{ binding: 'QUEUE', queue: 'jobs' }] },
  });
  const cfCalls: Array<Array<string>> = [];
  const queueCalls: Array<Array<string>> = [];
  const runCf = (args: Array<string>) => {
    cfCalls.push(args);
    return {
      status: 0,
      stdout: args[0] === 'r2' ? JSON.stringify({ name: 'bucket' }) : '',
      stderr: '',
    };
  };
  try {
    const runner = createCfVersionRunner({
      output: prepared,
      workerName: 'void-test',
      runCf,
      verifyResources: createCfResourceVerifier({
        configPath: join(outputRoot(prepared), 'dist', 'ssr', 'wrangler.json'),
        runCf,
        verifyCompatibilityRunner: () => true,
        runWrangler: operationFixture(async (args) => {
          queueCalls.push(args);
          return { status: 0, stdout: 'Queue Name: jobs\n', stderr: '' };
        }),
      }),
    });
    expect(
      (await runner({ type: 'versions.upload', workerName: 'void-test' }, { capture: true }))
        .status,
    ).toBe(0);
    expect(cfCalls).toEqual([
      ['r2', 'buckets', 'get', 'bucket', '--cf-r2-jurisdiction', 'eu'],
      ['workers', 'versions', 'create', '--prebuilt'],
    ]);
    expect(queueCalls).toEqual([
      [
        'queues',
        'info',
        'jobs',
        '-c',
        join(outputRoot(prepared), 'dist', 'ssr', 'wrangler.json'),
        '--env=',
      ],
    ]);
  } finally {
    await prepared.dispose();
  }
});

describe('session credential failures', () => {
  const nodeCrash =
    "file:///void/dist/cli/cloudflare-operation-process.mjs:4\nimport { setGlobalProxyFromEnv } from 'node:http';\n         ^^^^^^^^^^^^^^^^^^^^^\nSyntaxError: The requested module 'node:http' does not provide an export named 'setGlobalProxyFromEnv'\n\nNode.js v22.23.4";
  /** The deploy's getToken bridge over a fake helper child. */
  const tokenFrom =
    (child: CloudflareCommandResult) => (): ReturnType<typeof readWranglerAuthToken> =>
      readWranglerAuthToken(() => child, '/p/wrangler.jsonc');
  const pinnedRunner = (
    prepared: Awaited<ReturnType<typeof output>>,
    getToken: () => ReturnType<typeof readWranglerAuthToken>,
    runCf: Parameters<typeof createCfVersionRunner>[0]['runCf'] = () => {
      throw new Error('No cf command is expected.');
    },
  ) => {
    prepared.activeSecrets = { versionId: '11111111-1111-4111-8111-111111111111', bindings: [] };
    return createCfVersionRunner({
      output: prepared,
      workerName: 'void-test',
      verifyResources: async () => ({ status: 0, stdout: '', stderr: '' }),
      runCf,
      pinnedUpload: {
        accountId: 'account-id',
        apiBaseUrl: 'http://127.0.0.1:9/client/v4',
        getToken,
        verifyUploader: () => true,
      },
    });
  };

  it('keeps the helper child status and crash for the upload', async () => {
    const prepared = await output();
    try {
      const runner = pinnedRunner(
        prepared,
        tokenFrom({ status: 7, stdout: '', stderr: nodeCrash }),
      );
      const upload = await runner(
        { type: 'versions.upload', workerName: 'void-test' },
        { capture: true },
      );
      expect(upload.status).toBe(7);
      expect(upload.error).toBeUndefined();
      // version.ts formats the upload failure the same way.
      const diagnostic = cloudflareCommandDiagnostic(upload)!;
      expect(diagnostic).toContain(
        'Could not get the Cloudflare session credential for the upload: the Void CLI helper process exited with code 7.',
      );
      expect(diagnostic).toContain(
        "SyntaxError: The requested module 'node:http' does not provide an export named 'setGlobalProxyFromEnv'",
      );
      expect(diagnostic).toContain('Node.js v22.23.4');
      expect(diagnostic.toLowerCase()).not.toContain('bearer [redacted]');
    } finally {
      await prepared.dispose();
    }
  });

  it('keeps the header for a helper child that could not run', async () => {
    const prepared = await output();
    try {
      const runner = pinnedRunner(
        prepared,
        tokenFrom({ status: 1, stdout: '', stderr: '', error: 'spawn EACCES' }),
      );
      const upload = await runner(
        { type: 'versions.upload', workerName: 'void-test' },
        { capture: true },
      );
      const text =
        'Could not get the Cloudflare session credential for the upload: the Void CLI helper process could not run: spawn EACCES.';
      // version.ts runs the formatter a second time over this result.
      expect(cloudflareCommandDiagnostic(upload)).toBe(text);
      expect(cloudflareCommandDiagnostic({ status: 1, stdout: '', stderr: text })).toBe(text);
    } finally {
      await prepared.dispose();
    }
  });

  it('names the next step for a Global API Key session', async () => {
    const prepared = await output();
    try {
      const runner = pinnedRunner(
        prepared,
        tokenFrom({
          status: 1,
          stdout: '',
          stderr: 'Cloudflare session has no OAuth bearer.',
          data: { type: 'api_key' },
        }),
      );
      const upload = await runner(
        { type: 'versions.upload', workerName: 'void-test' },
        { capture: true },
      );
      expect(cloudflareCommandDiagnostic(upload)).toBe(
        'Could not get the Cloudflare session credential for the upload: the session uses a Global API Key (CLOUDFLARE_API_KEY), which this step cannot use. Set CLOUDFLARE_API_TOKEN, or unset CLOUDFLARE_API_KEY and run `void cloudflare login`, then retry.',
      );
    } finally {
      await prepared.dispose();
    }
  });

  it('keeps the helper child status and crash for the settings publisher', async () => {
    const prepared = await output();
    const triggerConfig = join(outputRoot(prepared), 'trigger.json');
    await writeFile(
      triggerConfig,
      JSON.stringify({ name: 'void-test', observability: { enabled: true } }),
    );
    try {
      const runner = pinnedRunner(
        prepared,
        tokenFrom({ status: 1, stdout: '', stderr: nodeCrash, signal: 'SIGKILL' }),
        () => ({ status: 0, stdout: '', stderr: '' }),
      );
      const result = await runner(
        { type: 'triggers.deploy', configPath: triggerConfig, workerName: 'void-test' },
        { capture: true },
      );
      expect(result).toMatchObject({ status: 1, signal: 'SIGKILL' });
      const diagnostic = cloudflareCommandDiagnostic(result)!;
      expect(diagnostic).toContain(
        'Could not get the Cloudflare session credential for publishing Worker settings: the Void CLI helper process was stopped by SIGKILL.',
      );
      expect(diagnostic).toContain('Node.js v22.23.4');
      expect(diagnostic.toLowerCase()).not.toContain('bearer [redacted]');
    } finally {
      await prepared.dispose();
    }
  });

  serialIt('never reads an auth failure as a missing Worker that needs a bootstrap', async () => {
    const prepared = await output();
    const getToken = vi.fn(async () => ({
      ok: false as const,
      failure: {
        status: 1,
        stdout: '',
        stderr: 'helper failed',
        failure: 'not-found' as const,
        errorCode: 10_007,
        errors: [{ code: 10_007, message: 'The given script does not exist.' }],
      },
    }));
    const missing = {
      status: 1,
      stdout: '',
      stderr: 'The given script does not exist. [code: 10007]',
      errorCode: 10_007,
      failure: 'not-found' as const,
    };
    try {
      const runner = pinnedRunner(prepared, getToken, () => missing);
      const operations: Array<string> = [];
      const result = await activateCloudflareVersion({
        workerName: 'void-test',
        message: 'review',
        verifyUploader: () => true,
        verifyInheritedSecrets: true,
        allowFirstDeploymentBootstrap: true,
        runWrangler: (operation, command) => {
          operations.push(operation.type);
          return runner(operation, command);
        },
      });
      expect(result).toMatchObject({ ok: false, reason: 'upload-failed', status: 1 });
      expect(result).not.toHaveProperty('cloudflareErrorCode');
      expect(operations).not.toContain('worker.deploy');
      expect(getToken).toHaveBeenCalledTimes(1);
    } finally {
      await prepared.dispose();
    }
  });
});

describe('settings credential before activation', () => {
  const current = '11111111-1111-4111-8111-111111111111';
  const next = '22222222-2222-4222-8222-222222222222';
  const triggers = {
    workers_dev: true,
    preview_urls: true,
    routes: [],
    crons: [],
    queueConsumers: [],
    workflows: [],
  };
  const apiKeySession = (): ReturnType<typeof readWranglerAuthToken> =>
    readWranglerAuthToken(
      () => ({
        status: 1,
        stdout: '',
        stderr: 'Cloudflare session has no OAuth bearer.',
        data: { type: 'api_key' },
      }),
      '/p/wrangler.jsonc',
    );
  /** A staged deploy over a live Worker whose fake cf records every command. */
  const stagedDeploy = async (
    triggerConfig: Parameters<typeof encodeCloudflareVersionMessage>[1],
    getToken: () => ReturnType<typeof readWranglerAuthToken>,
  ) => {
    const prepared = await output();
    const commands: Array<string> = [];
    try {
      const runner = createCfVersionRunner({
        output: prepared,
        workerName: 'void-test',
        verifyResources: async () => ({ status: 0, stdout: '', stderr: '' }),
        runCf: (args) => {
          const command = args.slice(0, 3).join(' ');
          commands.push(command);
          if (command === 'workers deployments list') {
            return {
              status: 0,
              stderr: '',
              stdout: JSON.stringify({
                deployments: [{ versions: [{ version_id: current, percentage: 100 }] }],
              }),
            };
          }
          if (command === 'workers versions get') {
            return { status: 0, stderr: '', stdout: JSON.stringify({ id: args[3], bindings: [] }) };
          }
          if (command === 'workers versions create') {
            return {
              status: 0,
              stderr: '',
              stdout: JSON.stringify({ versionId: next, previewUrl: 'https://ready.example.com' }),
            };
          }
          // Fail the first traffic change.
          return { status: 1, stdout: '', stderr: 'Test stopped here.' };
        },
        pinnedUpload: {
          accountId: 'account-id',
          apiBaseUrl: 'http://127.0.0.1:9/client/v4',
          getToken,
          verifyUploader: () => true,
        },
      });
      const result = await activateCloudflareVersion({
        runWrangler: runner,
        workerName: 'void-test',
        verifyUploader: () => true,
        readinessAttempts: 1,
        message: encodeCloudflareVersionMessage([], triggerConfig),
        fetch: async () => {
          commands.push('readiness');
          return Response.json({ ready: true });
        },
      });
      return { result, commands };
    } finally {
      await prepared.dispose();
    }
  };

  serialIt.each([
    { label: 'observability', settings: { observability: { enabled: true } } },
    { label: 'logpush', settings: { logpush: false } },
  ])('stops before upload when the $label publisher has no credential', async ({ settings }) => {
    const getToken = vi.fn(apiKeySession);
    const { result, commands } = await stagedDeploy({ ...triggers, ...settings }, getToken);
    expect(result).toMatchObject({ ok: false, reason: 'upload-failed', status: 1 });
    expect(commands).not.toContain('workers versions create');
    expect(commands).not.toContain('workers deployments create');
    expect(commands).not.toContain('workers triggers deploy');
    expect(commands).not.toContain('readiness');
    expect(getToken).toHaveBeenCalledTimes(1);
    const message = formatCloudflareActivationError(
      result as Exclude<typeof result, { ok: true }>,
      'account-1',
    );
    expect(message).toContain('production traffic is unchanged');
    expect(message).toContain(
      'Could not get the Cloudflare session credential for publishing Worker settings (observability, logpush, tail consumers), so no version was uploaded: the session uses a Global API Key (CLOUDFLARE_API_KEY), which this step cannot use.',
    );
  });

  serialIt.each([
    { label: 'no Worker settings', config: triggers },
    {
      label: 'a preserved snapshot',
      config: { ...triggers, preserve: true, observability: { enabled: true } },
    },
  ])('reads no credential for $label', async ({ config }) => {
    const getToken = vi.fn(async () => {
      throw new Error('A deploy without Worker settings must not read the session credential.');
    });
    const { result, commands } = await stagedDeploy(config, getToken);
    expect(result.ok).toBe(false);
    expect(commands).toContain('workers versions create');
    expect(getToken).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'a fresh credential',
      second: { ok: true as const, token: 'refreshed-token' },
      bearer: 'Bearer refreshed-token',
    },
    {
      label: 'the credential read before upload when the fresh read fails',
      second: {
        ok: false as const,
        failure: { status: 1, stdout: '', stderr: 'helper failed' },
      },
      bearer: 'Bearer synthetic-token',
    },
  ])('publishes the settings with $label', async ({ second, bearer }) => {
    const authorization: Array<string | undefined> = [];
    const apiBaseUrl = await listen(
      createServer((request, response) => {
        authorization.push(request.headers.authorization);
        request.resume();
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ success: true, errors: [], result: {} }));
      }),
    );
    const prepared = await output();
    const triggerConfig = join(outputRoot(prepared), 'trigger.json');
    await writeFile(
      triggerConfig,
      JSON.stringify({ name: 'void-test', observability: { enabled: true } }),
    );
    const getToken = vi
      .fn<() => ReturnType<typeof readWranglerAuthToken>>()
      .mockResolvedValueOnce({ ok: true, token: 'synthetic-token' })
      .mockResolvedValueOnce(second);
    try {
      const runner = createCfVersionRunner({
        output: prepared,
        workerName: 'void-test',
        verifyResources: async () => ({ status: 0, stdout: '', stderr: '' }),
        runCf: (args) => ({
          status: 0,
          stderr: '',
          stdout: args[1] === 'versions' ? JSON.stringify({ versionId: next }) : '',
        }),
        pinnedUpload: { accountId: 'account-id', apiBaseUrl, getToken, verifyUploader: () => true },
      });
      const upload = await runner(
        {
          type: 'versions.upload',
          workerName: 'void-test',
          message: encodeCloudflareVersionMessage([], {
            ...triggers,
            observability: { enabled: true },
          }),
        },
        { capture: true },
      );
      expect(upload).toMatchObject({ status: 0, data: { versionId: next } });
      expect(getToken).toHaveBeenCalledTimes(1);
      const published = await runner(
        { type: 'triggers.deploy', configPath: triggerConfig, workerName: 'void-test' },
        { capture: true },
      );
      expect(published.status, published.stderr).toBe(0);
      // The bearer read before upload may have expired while traffic moved.
      expect(getToken).toHaveBeenCalledTimes(2);
      expect(authorization).toEqual([bearer]);
    } finally {
      await prepared.dispose();
    }
  });
});

it('deploys a named Preview from the prebuilt output without touching versions or traffic', async () => {
  const prepared = await output();
  try {
    const calls: Array<{ args: Array<string>; cwd: string | undefined }> = [];
    const verified: Array<string> = [];
    const preview = {
      type: 'preview',
      preview_id: 'prv_1',
      preview_name: 'pr-64',
      preview_urls: ['https://pr-64-void-test.team.workers.dev'],
      deployment_id: 'dep_1',
      deployment_urls: ['https://dep1-void-test.team.workers.dev'],
    };
    const runner = createCfVersionRunner({
      output: prepared,
      workerName: 'void-test',
      verifyResources: async (directory) => {
        verified.push(directory);
        return { status: 0, stdout: '', stderr: '' };
      },
      runCf: (args, run) => {
        calls.push({ args, cwd: run.cwd });
        return {
          status: 0,
          // cf prints the record as JSON on stdout and its progress on stderr.
          stdout: `${JSON.stringify(preview, null, 2)}\n`,
          stderr: 'Uploading assets\n',
        };
      },
    });
    const result = await runner(
      { type: 'previews.deploy', workerName: 'void-test', previewName: 'pr-64' },
      { capture: true },
    );
    expect(result.status).toBe(0);
    expect(result.data).toEqual({
      previewId: 'prv_1',
      previewName: 'pr-64',
      deploymentId: 'dep_1',
      previewUrl: 'https://pr-64-void-test.team.workers.dev',
      deploymentUrl: 'https://dep1-void-test.team.workers.dev',
    });
    expect(verified).toEqual([prepared.directory]);
    expect(calls).toEqual([
      {
        args: ['previews', 'deploy', '--prebuilt', '--preview-name=pr-64'],
        cwd: prepared.directory,
      },
    ]);

    const moved = await runner(
      { type: 'previews.deploy', workerName: 'other-worker', previewName: 'pr-64' },
      { capture: true },
    );
    expect(moved.status).not.toBe(0);
    expect(calls).toHaveLength(1);
  } finally {
    await prepared.dispose();
  }
});
