import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
  chmod,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getWorkerAssetsDir,
  getWorkerBundleDir,
  getWorkerConfigPath,
  getRootConfigPath,
  readBuildOutput,
  writeRootConfig,
  writeWorkerConfig,
  writeContainerConfig,
} from '@cloudflare/build-output-utils';
import { cloudflare } from '@cloudflare/vite-plugin';
import {
  previewStaticWorkerConfig,
  renderCloudflareStaticEntry,
  writeCloudflareFrameworkDeployConfig,
  writeCloudflareStaticDeployConfig,
} from '@void/deploy-cloudflare';
import { toSlash } from 'pathslash';
import { createBuilder } from 'vite';
import { afterAll, afterEach, expect, it as serialIt, vi } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import {
  prepareCfFrameworkBuildOutput,
  prepareCfStaticBuildOutput,
} from '../../src/cli/cf-build-output.ts';
import type { CfBuildOutput } from '../../src/cli/cf-build-output.ts';
import { prepareNativeWorkerDeploy } from '../../src/cli/cf-worker-deploy-output.ts';
import { runCloudflareWorkerOperation } from '../../src/cli/cloudflare-worker-operations.ts';
import { readCloudflareBuildOutputWorker } from '../../src/cli/cloudflare-worker-upload.ts';
import { resolveGeneratedDeployConfigPathDefault } from '../../src/cli/deploy-artifact-validation.ts';
import { deployPointerPath } from '../../src/cli/deploy-binding-snapshot.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { writeWranglerPublishedTrafficSnapshot } from '../../src/cli/wrangler.ts';
import { materializeCloudflareConfig } from '../../src/cloudflare-config.ts';
import { prepareCfBuildOutput } from '../../src/deploy.ts';
import { fakeCloudflareApi } from '../helpers/cloudflare-api-fake.ts';

const roots: Array<string> = [];
// These tests start a real cf CLI process (and one also runs a Vite build).
// Windows CI can take longer than Vitest's 5-second default under parallel load.
const CF_BUILD_TIMEOUT_MS = process.platform === 'win32' ? 45_000 : 15_000;
afterEach(() => {
  vi.unstubAllEnvs();
});
// Concurrent tests share this list, so directories are removed when the file ends.
afterAll(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

// Most tests here wait on a real build with their own directory, so they run concurrently.
// Tests that use `vi` run alone through serialIt: they patch globals, and Vitest clears
// every mock's call history whenever another test starts.
const it = serialIt.concurrent;

async function worker(config: Record<string, unknown>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-cf-build-output-test-'));
  roots.push(root);
  const output = join(root, 'dist', 'ssr');
  await mkdir(output, { recursive: true });
  await writeFile(
    join(output, 'index.js'),
    'export default { fetch() { return new Response("ok") } };\n',
  );
  await writeFile(join(output, 'wrangler.json'), JSON.stringify(config));
  return output;
}

/** Run `check` against the prepared output, then dispose it. */
async function withPrepared(
  pending: Promise<CfBuildOutput | null>,
  check: (prepared: CfBuildOutput) => Promise<void> | void,
): Promise<CfBuildOutput> {
  const prepared = await pending;
  if (!prepared) {
    throw new Error('Expected cf build output.');
  }
  try {
    await check(prepared);
  } finally {
    await prepared.dispose();
  }
  return prepared;
}

/** Read the staged Worker the way the upload does, so output it cannot send fails here. */
async function expectUploadable(output: CfBuildOutput): Promise<void> {
  const built = await readBuildOutput(output.directory);
  const worker = await readCloudflareBuildOutputWorker(output, built.workers.default.config.name);
  expect(worker.modules.length).toBeGreaterThan(0);
}

it('requires a rebuild of old native artifacts without changing their files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'void-cf-old-output-'));
  roots.push(root);
  const output = join(root, '.cloudflare/output/v0');
  const worker = join(output, 'workers/default');
  await mkdir(join(worker, 'bundle'), { recursive: true });
  const files = {
    [join(output, 'config.json')]: JSON.stringify({
      accountId: 'account-id',
      buildContext: { isPreview: false, mode: 'production' },
    }),
    [join(worker, 'worker.config.json')]: JSON.stringify({
      name: 'old-worker',
      compatibilityDate: '2026-10-12',
      manifest: {
        type: 'complete',
        mainModule: 'index.js',
        modules: { 'index.js': { type: 'esm' } },
      },
    }),
    [join(worker, 'bundle/index.js')]: 'export default { fetch() { return new Response("old") } };',
  };
  await Promise.all(
    Object.entries(files).map(async ([path, content]) => {
      await writeFile(path, content);
    }),
  );
  // Dispose even if a regression unexpectedly accepts the old artifact.
  await expect(async () => {
    const prepared = await prepareCfBuildOutput(root);
    await prepared?.dispose();
  }).rejects.toThrow(/rebuild/i);
  await Promise.all(
    Object.entries(files).map(async ([path, content]) => {
      expect(await readFile(path, 'utf8')).toBe(content);
    }),
  );
});

const nativeDeployConfig = {
  account_id: 'account-id',
  compliance_region: 'public',
  name: 'void-native-test',
  compatibility_date: '2026-10-12',
  main: 'index.js',
  r2_buckets: [{ binding: 'DATA', bucket_name: 'native-bucket' }],
  secrets: { required: ['TOKEN'] },
};

async function nativeBuild(complianceRegion: 'public' | 'fedramp-high' = 'public') {
  const root = await mkdtemp(join(tmpdir(), 'void-native-cf-output-'));
  roots.push(root);
  await writeRootConfig({
    root,
    settings: { accountId: 'account-id', complianceRegion },
    buildContext: { isPreview: false, mode: 'staging' },
    producer: { name: 'test-builder', version: '1.0.0' },
  });
  const bundle = getWorkerBundleDir(root);
  await mkdir(join(bundle, 'assets'), { recursive: true });
  await writeFile(
    join(bundle, 'index.js'),
    'import data from "./assets/message.txt"; export default { fetch() { return new Response(data) } };',
  );
  await writeFile(join(bundle, 'assets/message.txt'), 'native text');
  await writeFile(join(bundle, 'assets/font.woff2'), Buffer.from([0, 255, 4, 128]));
  await writeFile(join(bundle, 'assets/runtime.wasm'), Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  await writeFile(
    join(bundle, 'index.js.map'),
    '{"version":3,"sourcesContent":["original source"]}',
  );
  await writeWorkerConfig({
    root,
    config: {
      name: 'void-native-test',
      compatibilityDate: '2026-10-12',
      env: { DATA: { type: 'r2', name: 'native-bucket' }, TOKEN: { type: 'secret' } },
    },
    manifest: {
      type: 'partial',
      mainModule: 'index.js',
      modules: {
        'assets/message.txt': { type: 'text' },
        'assets/font.woff2': { type: 'data' },
        'assets/runtime.wasm': { type: 'wasm' },
      },
    },
  });
  await mkdir(getWorkerAssetsDir(root), { recursive: true });
  await writeFile(join(getWorkerAssetsDir(root), 'index.html'), '<h1>native</h1>');
  return root;
}

it(
  'validates and dry-runs the native Worker with its original mode, assets and module types',
  async () => {
    const root = await nativeBuild();
    const strategy = { mode: 'deferred', max_delay: 3600 };
    const metadata = {
      ...nativeDeployConfig,
      durable_objects: { code_update_strategy: strategy },
    };
    const path = join(root, 'wrangler.json');
    await writeFile(path, JSON.stringify(metadata));
    const staged = await prepareNativeWorkerDeploy(root, path, 'account-id');
    try {
      const built = await readBuildOutput(staged.output.directory);
      expect(staged.output.codeUpdateStrategy).toEqual(strategy);
      expect(built.rootConfig.buildContext.mode).toBe('staging');
      expect(built.workers.default.config.manifest?.modules['assets/runtime.wasm']).toEqual({
        type: 'wasm',
      });
      expect(
        await readFile(join(getWorkerAssetsDir(staged.output.directory), 'index.html'), 'utf8'),
      ).toBe('<h1>native</h1>');
      await expectUploadable(staged.output);
      await writeFile(
        path,
        JSON.stringify({
          ...metadata,
          r2_buckets: [{ binding: 'DATA', bucket_name: 'different-bucket' }],
        }),
      );
      expect(await readFile(staged.configPath, 'utf8')).toBe(JSON.stringify(metadata));
      await expect(prepareNativeWorkerDeploy(root, path, 'account-id')).rejects.toThrow(
        /configuration \(env\)/,
      );
      await writeFile(path, JSON.stringify(metadata));
      await writeRootConfig({
        root,
        settings: { accountId: 'another-account', complianceRegion: 'public' },
        buildContext: { isPreview: false, mode: 'staging' },
      });
      await expect(prepareNativeWorkerDeploy(root, path, 'account-id')).rejects.toThrow(
        /deployment target/,
      );
    } finally {
      await staged.output.dispose();
    }
  },
  CF_BUILD_TIMEOUT_MS,
);

it.each([{}, { binding: 'ASSETS' }])(
  'requires the native assets directory when assets are declared (%j)',
  async (assets) => {
    const root = await nativeBuild();
    const path = join(root, 'wrangler.json');
    await writeFile(
      path,
      JSON.stringify({
        ...nativeDeployConfig,
        assets: { directory: '../client', ...assets },
      }),
    );
    const workerPath = getWorkerConfigPath(root);
    const config = JSON.parse(await readFile(workerPath, 'utf8'));
    if ('binding' in assets) {
      config.env.ASSETS = { type: 'assets' };
    }
    await writeFile(workerPath, JSON.stringify(config));
    await rm(getWorkerAssetsDir(root), { recursive: true });

    await expect(async () => {
      const staged = await prepareNativeWorkerDeploy(root, path, 'account-id');
      await staged.output.dispose();
    }).rejects.toThrow(/missing its assets directory/);
  },
);

it('rechecks the staged native settings on each upload attempt', async () => {
  const root = await nativeBuild();
  const configPath = join(root, 'wrangler.json');
  await writeFile(configPath, JSON.stringify(nativeDeployConfig));
  const staged = await prepareNativeWorkerDeploy(root, configPath, 'account-id');
  let uploads = 0;
  const { api } = fakeCloudflareApi(({ method, path }) => {
    if (method === 'GET' && path.endsWith('/settings')) {
      return { bindings: [{ type: 'secret_text', name: 'TOKEN' }] };
    }
    if (method === 'POST' && path.endsWith('/assets-upload-session')) {
      return { jwt: 'asset-token', buckets: [] };
    }
    if (method === 'POST' && path.endsWith('/workers/workers')) {
      return {};
    }
    if (method === 'POST' && path.endsWith('/versions')) {
      uploads++;
      return { id: '00000000-0000-4000-8000-000000000001', urls: [] };
    }
    return undefined;
  });
  const runner = (operation: Parameters<typeof runCloudflareWorkerOperation>[1]) =>
    runCloudflareWorkerOperation(
      { api, accountId: 'account-id', root, buildOutput: staged.output },
      operation,
    );
  try {
    const target = { workerName: nativeDeployConfig.name };
    expect(await runner({ type: 'versions.upload', ...target })).toMatchObject({ status: 0 });
    const workerPath = getWorkerConfigPath(staged.output.directory);
    const config = JSON.parse(await readFile(workerPath, 'utf8'));
    await writeFile(workerPath, JSON.stringify({ ...config, compatibilityDate: '2026-01-01' }));
    for (const type of ['worker.deploy', 'versions.upload'] as const) {
      expect(await runner({ type, ...target })).toMatchObject({
        status: 1,
        stderr: expect.stringContaining('staged Cloudflare deployment settings changed'),
      });
    }
    expect(uploads).toBe(1);
  } finally {
    await staged.output.dispose();
  }
});

it('matches the pinned FedRAMP High deployment region', async () => {
  const root = await nativeBuild('fedramp-high');
  const path = join(root, 'wrangler.json');
  await writeFile(
    path,
    JSON.stringify({ ...nativeDeployConfig, compliance_region: 'fedramp_high' }),
  );
  const staged = await prepareNativeWorkerDeploy(root, path, 'account-id', 'fedramp_high');
  try {
    expect(
      (await readBuildOutput(staged.output.directory)).rootConfig.settings?.complianceRegion,
    ).toBe('fedramp-high');
    await expect(prepareNativeWorkerDeploy(root, path, 'account-id', 'public')).rejects.toThrow(
      /deployment target/,
    );
  } finally {
    await staged.output.dispose();
  }
});

it('prepares native artifacts whose build context omits the optional mode', async () => {
  const root = await nativeBuild();
  const path = getRootConfigPath(root);
  const config = JSON.parse(await readFile(path, 'utf8'));
  delete config.buildContext.mode;
  const original = JSON.stringify(config);
  await writeFile(path, original);
  await withPrepared(prepareCfBuildOutput(root), async (prepared) => {
    expect((await readBuildOutput(prepared.directory)).rootConfig.buildContext).toEqual({
      isPreview: false,
      mode: 'production',
    });
  });
  expect(await readFile(path, 'utf8')).toBe(original);
});

it.each(['native', 'legacy'])(
  'keeps %s package context outside uploaded modules and preserves installed dependencies on disposal',
  async (format) => {
    const output =
      format === 'native'
        ? await nativeBuild()
        : await worker({
            name: 'package-context-test',
            main: 'index.js',
            compatibility_date: '2026-10-12',
          });
    const root = format === 'native' ? output : dirname(dirname(output));
    const manifest = JSON.stringify({
      name: 'example-app',
      type: format === 'native' ? 'module' : 'commonjs',
      dependencies: { '@example/framework': '^1.2.0' },
    });
    await writeFile(join(root, 'package.json'), manifest);
    const dependency = join(root, 'node_modules/@example/framework');
    await mkdir(dependency, { recursive: true });
    await writeFile(
      join(dependency, 'package.json'),
      JSON.stringify({
        name: '@example/framework',
        version: '1.2.3',
      }),
    );
    const prepared = await withPrepared(
      prepareCfBuildOutput(output, format === 'native' ? {} : { projectRoot: root }),
      async (prepared) => {
        expect(await readFile(join(prepared.directory, 'package.json'), 'utf8')).toBe(manifest);
        const require = createRequire(join(prepared.directory, 'package.json'));
        expect(require('@example/framework/package.json').version).toBe('1.2.3');
        const built = await readBuildOutput(prepared.directory);
        expect(Object.keys(built.workers.default.config.manifest!.modules)).not.toContain(
          'package.json',
        );
        expect(await pathExists(join(getWorkerBundleDir(prepared.directory), 'node_modules'))).toBe(
          false,
        );
        await expectUploadable(prepared);
      },
    );
    expect(await pathExists(prepared.directory)).toBe(false);
    expect(await readFile(join(root, 'package.json'), 'utf8')).toBe(manifest);
    expect(JSON.parse(await readFile(join(dependency, 'package.json'), 'utf8')).version).toBe(
      '1.2.3',
    );
  },
  CF_BUILD_TIMEOUT_MS,
);

it('resolves hoisted workspace dependencies from the staged package context', async () => {
  const output = await worker({
    name: 'workspace-test',
    main: 'index.js',
    compatibility_date: '2026-10-12',
  });
  const workspace = dirname(dirname(output));
  const projectRoot = join(workspace, 'apps/site');
  await mkdir(projectRoot, { recursive: true });
  await writeFile(join(projectRoot, 'package.json'), '{"dependencies":{"framework":"^1.0.0"}}');
  const dependency = join(workspace, 'node_modules/framework');
  await mkdir(dependency, { recursive: true });
  await writeFile(join(dependency, 'package.json'), '{"name":"framework","version":"1.0.1"}');
  await withPrepared(prepareCfBuildOutput(output, { projectRoot }), (prepared) => {
    const require = createRequire(join(prepared.directory, 'package.json'));
    expect(require('framework/package.json').version).toBe('1.0.1');
  });
  expect(await pathExists(join(dependency, 'package.json'))).toBe(true);
});

it(
  'prepares native output with complete module types, original mode and unchanged source files',
  async () => {
    const root = await nativeBuild();
    const paths = [
      getRootConfigPath(root),
      getWorkerConfigPath(root),
      join(getWorkerBundleDir(root), 'assets/font.woff2'),
      join(getWorkerBundleDir(root), 'index.js.map'),
    ];
    const before = await Promise.all(paths.map((path) => readFile(path)));
    await withPrepared(prepareCfBuildOutput(root), async (prepared) => {
      const result = await readBuildOutput(prepared.directory);
      expect(result.rootConfig).toMatchObject({
        settings: { accountId: 'account-id', complianceRegion: 'public' },
        producer: { name: 'test-builder', version: '1.0.0' },
        buildContext: { mode: 'staging', isPreview: false },
      });
      expect(result.workers.default.config.manifest).toMatchObject({
        type: 'complete',
        mainModule: 'index.js',
        modules: {
          'index.js': { type: 'esm' },
          'index.js.map': { type: 'sourcemap' },
          'assets/message.txt': { type: 'text' },
          'assets/font.woff2': { type: 'data' },
          'assets/runtime.wasm': { type: 'wasm' },
        },
      });
      expect(result.workers.default.config.env).toMatchObject({
        DATA: { type: 'r2', name: 'native-bucket' },
        TOKEN: { type: 'secret' },
      });
      expect(
        await readFile(join(getWorkerBundleDir(prepared.directory), 'assets/font.woff2')),
      ).toEqual(before[2]);
      expect(
        await readFile(join(getWorkerBundleDir(prepared.directory), 'assets/runtime.wasm')),
      ).toEqual(await readFile(join(getWorkerBundleDir(root), 'assets/runtime.wasm')));
      expect(await readFile(join(getWorkerBundleDir(prepared.directory), 'index.js.map'))).toEqual(
        before[3],
      );
      expect(
        await readFile(join(getWorkerAssetsDir(prepared.directory), 'index.html'), 'utf8'),
      ).toContain('native');
      await expectUploadable(prepared);
    });
    expect(await Promise.all(paths.map((path) => readFile(path)))).toEqual(before);
  },
  CF_BUILD_TIMEOUT_MS,
);

it('rejects native artifact account and mode mismatches', async () => {
  const root = await nativeBuild();
  await expect(prepareCfBuildOutput(root, { accountId: 'another-account' })).resolves.toBeNull();
  await expect(prepareCfBuildOutput(root, { mode: 'production' })).resolves.toBeNull();
});

it('preserves native auxiliary Workers and already-built Container declarations', async () => {
  const root = await nativeBuild();
  const bundle = getWorkerBundleDir(root, 'auxiliary');
  await mkdir(bundle, { recursive: true });
  await writeFile(
    join(bundle, 'index.js'),
    'export default { fetch() { return new Response("aux") } };',
  );
  await writeWorkerConfig({
    root,
    directoryName: 'auxiliary',
    config: {
      name: 'void-native-aux',
      compatibilityDate: '2026-10-12',
    },
    manifest: { type: 'partial', mainModule: 'index.js', modules: {} },
  });
  await writeContainerConfig({
    root,
    directoryName: 'container',
    config: {
      name: 'native-container',
      maxInstances: 2,
      image: { reference: 'docker.io/example/native:1' },
    },
  });
  await withPrepared(
    prepareCfBuildOutput(root, { accountId: 'account-id', mode: 'staging' }),
    async (prepared) => {
      const result = await readBuildOutput(prepared.directory);
      expect(result.workers.auxiliary.config.name).toBe('void-native-aux');
      expect(result.containers[0]?.config).toMatchObject({
        name: 'native-container',
        image: { reference: 'docker.io/example/native:1' },
      });
    },
  );
});

it.each(['../outside.js', '/outside.js', 'C:/outside.js', String.raw`assets\outside.js`])(
  'rejects a native manifest module outside its portable bundle: %s',
  async (module) => {
    const root = await nativeBuild();
    const path = getWorkerConfigPath(root);
    const config = JSON.parse(await readFile(path, 'utf8'));
    config.manifest = {
      type: 'complete',
      mainModule: 'index.js',
      modules: {
        'index.js': { type: 'esm' },
        [module]: { type: 'esm' },
      },
    };
    await writeFile(path, JSON.stringify(config));
    await expect(prepareCfBuildOutput(root)).rejects.toThrow('inside the build bundle');
  },
);

it('rejects an absent native main module', async () => {
  const root = await nativeBuild();
  await rm(join(getWorkerBundleDir(root), 'index.js'));
  await expect(prepareCfBuildOutput(root)).rejects.toThrow('main module');
});

async function completeNativeManifest(
  root: string,
  modules: Record<string, { type: string }>,
): Promise<void> {
  const path = getWorkerConfigPath(root);
  const config = JSON.parse(await readFile(path, 'utf8'));
  config.manifest = { type: 'complete', mainModule: 'index.js', modules };
  await writeFile(path, JSON.stringify(config));
}

it('rejects a native main module that is not an ES module', async () => {
  const root = await nativeBuild();
  await completeNativeManifest(root, { 'index.js': { type: 'text' } });
  await expect(prepareCfBuildOutput(root)).rejects.toThrow('must declare its main ES module');
});

it('names a declared native module that is missing from the bundle', async () => {
  const root = await nativeBuild();
  await completeNativeManifest(root, { 'index.js': { type: 'esm' }, 'chunk.js': { type: 'esm' } });
  await expect(prepareCfBuildOutput(root)).rejects.toThrow(
    'Native Worker module chunk.js is missing from the build bundle.',
  );
});

it('names the expected inputs when a directory holds no Worker build', async () => {
  const root = await mkdtemp(join(tmpdir(), 'void-cf-build-output-empty-'));
  roots.push(root);
  await expect(prepareCfBuildOutput(root)).rejects.toThrow('No Cloudflare Worker build found');
});

it('returns only the public fields of the prepared output', async () => {
  const output = await worker({
    name: 'void-test',
    compatibility_date: '2026-09-29',
    main: 'index.js',
  });
  await withPrepared(prepareCfBuildOutput(output), async (prepared) => {
    expect(Object.keys(prepared).sort()).toEqual(['directory', 'dispose']);
  });
});

serialIt.skipIf(process.platform === 'win32')(
  'rejects a legacy asset symlink outside the asset directory',
  async () => {
    const output = await worker({
      name: 'void-test',
      compatibility_date: '2026-09-29',
      main: 'index.js',
      assets: { directory: '../client' },
    });
    const client = join(dirname(output), 'client');
    const secret = join(dirname(output), 'secret.txt');
    await mkdir(client, { recursive: true });
    await writeFile(join(client, 'index.html'), '<p>ok</p>');
    await writeFile(secret, 'private');
    await symlink(secret, join(client, 'leak.txt'));
    await expect(prepareCfBuildOutput(output)).rejects.toThrow(
      'symlink outside the asset directory',
    );
  },
);

serialIt.skipIf(process.platform === 'win32')('rejects symlinked native modules', async () => {
  const root = await nativeBuild();
  await symlink('index.js', join(getWorkerBundleDir(root), 'alias.js'));
  await expect(prepareCfBuildOutput(root)).rejects.toThrow('Symlinks are not permitted');
});

serialIt.skipIf(process.platform === 'win32')('rejects symlinked native assets', async () => {
  const root = await nativeBuild();
  const secret = join(root, 'secret.txt');
  await writeFile(secret, 'private');
  await symlink(secret, join(getWorkerAssetsDir(root), 'leak.txt'));
  // The native reader refuses every symlink, so no link reaches the copied assets.
  await expect(prepareCfBuildOutput(root)).rejects.toThrow('Symlinks are not permitted');
});

it('preserves assets-only native output without adding a Worker bundle', async () => {
  const root = await nativeBuild();
  await rm(getWorkerBundleDir(root), { recursive: true, force: true });
  await withPrepared(prepareCfBuildOutput(root), async (prepared) => {
    const output = await readBuildOutput(prepared.directory);
    expect(output.workers.default.bundleDir).toBeUndefined();
    expect(output.workers.default.config.manifest).toBeUndefined();
    expect(
      await readFile(join(getWorkerAssetsDir(prepared.directory), 'index.html'), 'utf8'),
    ).toContain('native');
  });
});

it.each([undefined, 'account-id'])(
  'prepares public build output without credentials for built account %s',
  async (accountId) => {
    const config = {
      name: 'void-test',
      compatibility_date: '2026-09-29',
      main: 'index.js',
      ...(accountId ? { account_id: accountId } : {}),
    };
    const output = await worker(config);
    const authored = await readFile(join(output, 'wrangler.json'), 'utf8');
    const disposed = await withPrepared(prepareCfBuildOutput(output), async (prepared) => {
      const built = await readBuildOutput(prepared.directory);
      expect(built.rootConfig.settings?.accountId).toBe(accountId);
      expect(built.rootConfig.buildContext).toEqual({ isPreview: false, mode: 'production' });
      expect(built.workers.default.config.manifest?.mainModule).toBe('index.js');
      expect(await readFile(join(output, 'wrangler.json'), 'utf8')).toBe(authored);
    });
    expect(await pathExists(disposed.directory)).toBe(false);
  },
);

it('records an explicit build mode and matching target account', async () => {
  const output = await worker({
    name: 'void-test',
    compatibility_date: '2026-09-29',
    main: 'index.js',
    account_id: 'account-id',
  });
  await withPrepared(
    prepareCfBuildOutput(output, { accountId: 'account-id', mode: 'staging' }),
    async (prepared) => {
      const built = await readBuildOutput(prepared.directory);
      expect(built.rootConfig.settings?.accountId).toBe('account-id');
      expect(built.rootConfig.buildContext).toEqual({ isPreview: false, mode: 'staging' });
    },
  );
});

it('rejects a mismatching explicit target account', async () => {
  const output = await worker({
    name: 'void-test',
    compatibility_date: '2026-09-29',
    main: 'index.js',
    account_id: 'built-account',
  });
  await expect(
    prepareCfBuildOutput(output, { accountId: 'different-account' }),
  ).resolves.toBeNull();
});

it(
  'preserves additional module types from a real Cloudflare Vite build',
  async () => {
    // Match Vite's native realpath so Windows short-path aliases use one build root.
    const root = await realpath(await mkdtemp(join(tmpdir(), 'void-cf-additional-modules-')));
    roots.push(root);
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    const assets = {
      'message.txt': 'hello',
      'page.html': '<p>hello</p>',
      'query.sql': 'SELECT 1',
      'bytes.bin': Buffer.from([1, 2, 3]),
      'module.wasm': Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]),
    };
    await Promise.all(
      Object.entries(assets).map(async ([name, contents]) => {
        await writeFile(join(root, name), contents);
      }),
    );
    await writeFile(join(root, 'style.css'), 'body { color: red; }');
    await writeFile(
      join(root, 'index.js'),
      `import message from './message.txt';
import page from './page.html';
import query from './query.sql';
import bytes from './bytes.bin';
import wasm from './module.wasm';
import './style.css';
export default { fetch() {
  return Response.json({ message, page, query, bytes: Array.from(new Uint8Array(bytes)), imports: WebAssembly.Module.imports(wasm) });
} };`,
    );
    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [
        cloudflare({
          config: () => ({
            worker: {
              name: 'void-additional-modules',
              entrypoint: join(root, 'index.js'),
              compatibilityDate: '2026-09-29',
              compatibilityFlags: [],
            },
            containers: [],
          }),
        }),
      ],
      build: { sourcemap: true },
    });
    await builder.buildApp();
    const output = getWorkerBundleDir(root);
    expect(
      (await readdir(output, { recursive: true })).some((name) => String(name).endsWith('.css')),
    ).toBe(true);
    await withPrepared(
      prepareCfBuildOutput(root, { accountId: 'account-id' }),
      async (prepared) => {
        const built = await readBuildOutput(prepared.directory);
        const manifest = built.workers.default.config.manifest!;
        expect(manifest.type).toBe('complete');
        expect(manifest.modules['index.js']).toEqual({ type: 'esm' });
        expect(manifest.modules['index.js.map']).toEqual({ type: 'sourcemap' });
        await Promise.all(
          Object.entries({
            message: 'text',
            page: 'text',
            query: 'text',
            bytes: 'data',
            module: 'wasm',
          }).map(async ([name, type]) => {
            const moduleName = Object.keys(manifest.modules).find((path) =>
              path.startsWith(`assets/${name}-`),
            );
            expect(moduleName).toBeDefined();
            expect(manifest.modules[moduleName!]).toEqual({ type });
            expect(
              await readFile(join(getWorkerBundleDir(prepared.directory), moduleName!)),
            ).toEqual(await readFile(join(output, moduleName!)));
          }),
        );
        expect(manifest.modules['.vite/manifest.json']).toBeUndefined();
        expect(Object.keys(manifest.modules).some((name) => name.endsWith('.css'))).toBe(false);
        await expectUploadable(prepared);
      },
    );
  },
  CF_BUILD_TIMEOUT_MS,
);

it(
  'produces deployable cf build output without changing the authored project',
  async () => {
    const output = await worker({
      name: 'void-test',
      compatibility_date: '2026-09-29',
      main: 'index.js',
      send_metrics: false,
      keep_assets: true,
      vars: { MESSAGE: 'hello' },
      kv_namespaces: [{ binding: 'CACHE', id: 'namespace-id' }],
      d1_databases: [{ binding: 'DB', database_id: 'database-id', database_name: 'database' }],
      triggers: { crons: ['0 * * * *'] },
      assets: { binding: 'ASSETS', directory: '../client', run_worker_first: ['/**'] },
    });
    const client = join(dirname(output), 'client');
    await mkdir(client);
    await writeFile(join(client, 'index.html'), '<h1>hello</h1>');
    const disposed = await withPrepared(
      prepareCfBuildOutput(output, { accountId: 'account-id' }),
      async (prepared) => {
        const built = await readBuildOutput(prepared.directory);
        expect(built.rootConfig.settings?.accountId).toBe('account-id');
        expect(built.workers.default.config.env?.CACHE).toEqual({
          type: 'kv',
          id: 'namespace-id',
        });
        expect(built.workers.default.config.manifest?.mainModule).toBe('index.js');
        expect(built.workers.default.assetsDir).toBeDefined();
        await expectUploadable(prepared);
      },
    );
    expect(await pathExists(disposed.directory)).toBe(false);
    expect(await pathExists(join(output, 'wrangler.json'))).toBe(true);
  },
  CF_BUILD_TIMEOUT_MS,
);

it(
  'bundles framework Worker output while honoring its public asset exclusions',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-cf-framework-output-test-'));
    roots.push(root);
    const output = join(root, 'framework');
    await mkdir(output);
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    await writeFile(
      join(root, 'wrangler.json'),
      JSON.stringify({
        name: 'void-framework-test',
        account_id: 'account-id',
        main: 'framework/_worker.js',
        compatibility_date: '2026-09-29',
        assets: { directory: 'framework', binding: 'ASSETS', run_worker_first: true },
      }),
    );
    await writeFile(
      join(output, '_worker.js'),
      "import app from './__original.js'; export default app;\n",
    );
    await writeFile(
      join(output, '__original.js'),
      'export default { fetch() { return new Response("ok") } };\n',
    );
    await writeFile(join(output, 'index.html'), '<h1>public</h1>');
    await writeFile(join(output, '_headers'), '/*\n  X-Frame-Options: DENY\n');
    await writeFile(join(output, '.env'), 'SECRET=1');
    await mkdir(join(output, '.git'));
    await writeFile(join(output, '.git/config'), '[remote "origin"]');
    // An .assetsignore can't opt private files back in.
    await writeFile(join(output, '.assetsignore'), '_worker.js\n__original.js\n!.env\n');

    await withPrepared(
      prepareCfFrameworkBuildOutput({
        projectRoot: root,
        configPath: join(root, 'wrangler.json'),
        accountId: 'account-id',
      }),
      async (prepared) => {
        expect(await readFile(join(prepared.directory, 'package.json'))).toEqual(
          await readFile(join(root, 'package.json')),
        );
        const built = await readBuildOutput(prepared.directory);
        expect(built.workers.default.config.manifest?.mainModule).toBe('index.js');
        const assets = getWorkerAssetsDir(prepared.directory);
        expect(await readFile(join(assets, 'index.html'), 'utf8')).toContain('public');
        expect(await pathExists(join(assets, '_worker.js'))).toBe(false);
        expect(await pathExists(join(assets, '__original.js'))).toBe(false);
        expect(await pathExists(join(assets, '.assetsignore'))).toBe(false);
        expect(await pathExists(join(assets, '.env'))).toBe(false);
        expect(await pathExists(join(assets, '.git'))).toBe(false);
        // cf reads the framework's own routing rules from the prebuilt assets.
        expect(await readFile(join(assets, '_headers'), 'utf8')).toContain('X-Frame-Options');
        await expectUploadable(prepared);
      },
    );
  },
  CF_BUILD_TIMEOUT_MS,
);

it.each([
  { assetsIgnore: '_worker.js\n', staged: true },
  { assetsIgnore: '_worker.js\n_headers\n_redirects\n', staged: false },
])(
  'stages framework _headers and _redirects unless .assetsignore lists them (%j)',
  async ({ assetsIgnore, staged }) => {
    const root = await mkdtemp(join(tmpdir(), 'void-cf-framework-routing-test-'));
    roots.push(root);
    const output = join(root, 'framework');
    await mkdir(output);
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    await writeFile(
      join(root, 'wrangler.json'),
      JSON.stringify({
        name: 'void-framework-test',
        account_id: 'account-id',
        main: 'framework/_worker.js',
        compatibility_date: '2026-09-29',
        assets: { directory: 'framework', binding: 'ASSETS' },
      }),
    );
    await writeFile(
      join(output, '_worker.js'),
      'export default { fetch() { return new Response("ok") } };\n',
    );
    await writeFile(join(output, 'index.html'), '<h1>public</h1>');
    await writeFile(join(output, '_headers'), '/*\n  X-Frame-Options: DENY\n');
    await writeFile(join(output, '_redirects'), '/old /new 301\n');
    await writeFile(join(output, '.assetsignore'), assetsIgnore);

    await withPrepared(
      prepareCfFrameworkBuildOutput({
        projectRoot: root,
        configPath: join(root, 'wrangler.json'),
        accountId: 'account-id',
      }),
      async (prepared) => {
        const assets = getWorkerAssetsDir(prepared.directory);
        expect(await pathExists(join(assets, 'index.html'))).toBe(true);
        expect(await pathExists(join(assets, '_headers'))).toBe(staged);
        expect(await pathExists(join(assets, '_redirects'))).toBe(staged);
      },
    );
  },
  CF_BUILD_TIMEOUT_MS,
);

it('leaves private files out of native and Void Worker assets staged for cf', async () => {
  const native = await nativeBuild();
  await writeFile(join(getWorkerAssetsDir(native), '.env.production'), 'SECRET=1');
  await withPrepared(prepareCfBuildOutput(native), async (prepared) => {
    const assets = getWorkerAssetsDir(prepared.directory);
    expect(await pathExists(join(assets, 'index.html'))).toBe(true);
    expect(await pathExists(join(assets, '.env.production'))).toBe(false);
  });

  const output = await worker({
    name: 'void-test',
    compatibility_date: '2026-09-29',
    main: 'index.js',
    assets: { directory: '../client', binding: 'ASSETS' },
  });
  const client = join(output, '..', 'client');
  await mkdir(client);
  await writeFile(join(client, 'index.html'), '<h1>client</h1>');
  await writeFile(join(client, '.npmrc'), '//registry.npmjs.org/:_authToken=secret');
  await withPrepared(prepareCfBuildOutput(output), async (prepared) => {
    const assets = getWorkerAssetsDir(prepared.directory);
    expect(await pathExists(join(assets, 'index.html'))).toBe(true);
    expect(await pathExists(join(assets, '.npmrc'))).toBe(false);
  });
});

it(
  'keeps framework Wasm, text and data imports as Worker modules',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-cf-framework-wasm-test-'));
    roots.push(root);
    const output = join(root, 'framework');
    await mkdir(join(output, 'chunks'), { recursive: true });
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ type: 'module', imports: { '#plain': './framework/plain.wasm' } }),
    );
    await writeFile(
      join(root, 'wrangler.json'),
      JSON.stringify({
        name: 'void-framework-test',
        account_id: 'account-id',
        main: 'framework/_worker.js',
        compatibility_date: '2026-09-29',
        assets: { directory: 'framework', binding: 'ASSETS' },
      }),
    );
    // Imports `wbg`, like wasm-bindgen output.
    const bindgenWasm = Buffer.from([
      0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 2, 9, 1, 3, 119, 98, 103, 1, 102, 0, 0,
    ]);
    const plainWasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
    await mkdir(join(root, 'node_modules/bindgen'), { recursive: true });
    await writeFile(join(root, 'node_modules/bindgen/index_bg.wasm'), bindgenWasm);
    await writeFile(join(output, 'plain.wasm'), plainWasm);
    await writeFile(join(output, 'message.txt'), 'text module');
    await writeFile(join(output, 'data.bin'), Buffer.from([0, 255]));
    // Same bytes, different module types; the quote must survive the module id.
    // Windows does not allow `"` in file names.
    const quoted = process.platform === 'win32' ? "sa'me.bin" : 'sa"me.bin';
    await writeFile(join(output, 'same.txt'), 'same');
    await writeFile(join(output, quoted), 'same');
    await writeFile(
      join(output, '_worker.js'),
      "import plain from './plain.wasm'; import message from './message.txt'; import data from './data.bin';\n" +
        `import sameText from './same.txt'; import sameData from ${JSON.stringify(`./${quoted}`)};\n` +
        "import { render } from './chunks/render.js';\n" +
        // App text that looks like the old module id stays as it is.
        "export const looksLikeId = '__VOID_MODULE__0__VOID_MODULE__';\n" +
        'export default { async fetch() { return new Response(String([plain, message, data, sameText, sameData, await render()])) } };\n',
    );
    await writeFile(
      join(output, 'chunks/render.js'),
      "import plain from '#plain';\n" +
        "export async function render() { return String(plain) + String(await import('bindgen/index_bg.wasm')); }\n",
    );
    await writeFile(join(output, '.assetsignore'), '_worker.js\n');

    await withPrepared(
      prepareCfFrameworkBuildOutput({
        projectRoot: root,
        configPath: join(root, 'wrangler.json'),
        accountId: 'account-id',
      }),
      async (prepared) => {
        const built = await readBuildOutput(prepared.directory);
        const { modules } = built.workers.default.config.manifest!;
        const bundle = getWorkerBundleDir(prepared.directory);
        const additional = await Promise.all(
          Object.keys(modules)
            .filter((name) => modules[name].type !== 'esm')
            .map(async (name) => [modules[name].type, await readFile(join(bundle, name))]),
        );
        expect(additional).toHaveLength(6);
        expect(await readFile(join(bundle, 'index.js'), 'utf8')).toContain(
          '__VOID_MODULE__0__VOID_MODULE__',
        );
        expect(additional).toEqual(
          expect.arrayContaining([
            ['wasm', bindgenWasm],
            ['wasm', plainWasm],
            ['text', Buffer.from('text module')],
            ['data', Buffer.from([0, 255])],
            ['text', Buffer.from('same')],
            ['data', Buffer.from('same')],
          ]),
        );
        await expectUploadable(prepared);
      },
    );
  },
  CF_BUILD_TIMEOUT_MS,
);

it(
  'resolves framework Worker dependencies with Worker conditions',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-cf-framework-conditions-test-'));
    roots.push(root);
    const output = join(root, 'framework');
    await mkdir(output);
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    await writeFile(
      join(root, 'wrangler.json'),
      JSON.stringify({
        name: 'void-framework-test',
        account_id: 'account-id',
        main: 'framework/_worker.js',
        compatibility_date: '2026-09-29',
        assets: { directory: 'framework', binding: 'ASSETS' },
      }),
    );
    const dual = join(root, 'node_modules/dual');
    await mkdir(dual, { recursive: true });
    await writeFile(
      join(dual, 'package.json'),
      JSON.stringify({
        name: 'dual',
        type: 'module',
        exports: { workerd: './worker.js', browser: './browser.js', default: './node.js' },
      }),
    );
    const modes = join(root, 'node_modules/modes');
    await mkdir(modes, { recursive: true });
    await writeFile(
      join(modes, 'package.json'),
      JSON.stringify({
        name: 'modes',
        type: 'module',
        exports: { development: './dev.js', production: './prod.js', default: './dev.js' },
      }),
    );
    await writeFile(join(modes, 'dev.js'), "export const mode = 'modes-development';\n");
    await writeFile(join(modes, 'prod.js'), "export const mode = 'modes-production';\n");
    await writeFile(join(dual, 'worker.js'), "export const target = 'dual-workerd';\n");
    await writeFile(join(dual, 'browser.js'), "export const target = 'dual-browser';\n");
    await writeFile(join(dual, 'node.js'), "export const target = 'dual-node';\n");
    await writeFile(
      join(output, '_worker.js'),
      "import { target } from 'dual'; import { mode } from 'modes';\n" +
        'export default { fetch() { return new Response(target + mode) } };\n',
    );
    await writeFile(join(output, '.assetsignore'), '_worker.js\n');

    await withPrepared(
      prepareCfFrameworkBuildOutput({
        projectRoot: root,
        configPath: join(root, 'wrangler.json'),
        accountId: 'account-id',
      }),
      async (prepared) => {
        const bundle = await readFile(
          join(getWorkerBundleDir(prepared.directory), 'index.js'),
          'utf8',
        );
        expect(bundle).toContain('dual-workerd');
        expect(bundle).not.toContain('dual-browser');
        expect(bundle).toContain('modes-production');
        expect(bundle).not.toContain('modes-development');
      },
    );
  },
  CF_BUILD_TIMEOUT_MS,
);

serialIt(
  'keeps local .env client values out of framework Worker output',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-cf-framework-env-test-'));
    roots.push(root);
    const output = join(root, 'framework');
    await mkdir(output);
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    await writeFile(
      join(root, 'wrangler.json'),
      JSON.stringify({
        name: 'void-framework-test',
        account_id: 'account-id',
        main: 'framework/_worker.js',
        compatibility_date: '2026-09-29',
        assets: { directory: 'framework', binding: 'ASSETS' },
      }),
    );
    await writeFile(join(root, '.env'), 'VITE_ORIGIN=http://localhost:5173\n');
    vi.stubEnv('VITE_SHELL_ORIGIN', 'https://shell.example.com');
    // Reads Vite's env object as a whole, like an installed void/env that the framework build
    // left as an import.
    const reader = join(root, 'node_modules/env-reader');
    await mkdir(reader, { recursive: true });
    await writeFile(
      join(reader, 'package.json'),
      JSON.stringify({ name: 'env-reader', type: 'module', exports: './index.js' }),
    );
    await writeFile(join(reader, 'index.js'), 'export const values = import.meta.env;\n');
    await writeFile(
      join(output, '_worker.js'),
      "import { values } from 'env-reader';\n" +
        'export default { fetch() { return Response.json(values) } };\n',
    );
    await writeFile(join(output, '.assetsignore'), '_worker.js\n');

    await withPrepared(
      prepareCfFrameworkBuildOutput({
        projectRoot: root,
        configPath: join(root, 'wrangler.json'),
        accountId: 'account-id',
      }),
      async (prepared) => {
        const bundle = await readFile(
          join(getWorkerBundleDir(prepared.directory), 'index.js'),
          'utf8',
        );
        expect(bundle).toContain('https://shell.example.com');
        expect(bundle).not.toContain('http://localhost:5173');
      },
    );
  },
  CF_BUILD_TIMEOUT_MS,
);

it(
  'accepts a nested hashed Worker entry with a relative module import',
  async () => {
    const output = await worker({
      name: 'void-test',
      compatibility_date: '2026-09-29',
      main: './assets/index-hash.js',
    });
    await mkdir(join(output, 'assets'));
    await writeFile(
      join(output, 'assets/index-hash.js'),
      "import { message } from './message.js'; export default { fetch() { return new Response(message) } };\n",
    );
    await writeFile(join(output, 'assets/message.js'), 'export const message = "nested entry";\n');
    await rm(join(output, 'index.js'));
    await withPrepared(
      prepareCfBuildOutput(output, { accountId: 'account-id' }),
      async (prepared) => {
        const built = await readBuildOutput(prepared.directory);
        expect(built.workers.default.config.manifest).toMatchObject({
          mainModule: 'assets/index-hash.js',
          modules: { 'assets/message.js': { type: 'esm' } },
        });
        await expectUploadable(prepared);
      },
    );
  },
  CF_BUILD_TIMEOUT_MS,
);

it.each(['../index.js', '/index.js', String.raw`C:\index.js`])(
  'rejects an out-of-bundle entry %s',
  async (main) => {
    const output = await worker({ name: 'void-test', compatibility_date: '2026-09-29', main });
    await expect(prepareCfBuildOutput(output, { accountId: 'account-id' })).rejects.toThrow(
      'inside its output directory',
    );
  },
);

it('reports a missing built entry', async () => {
  const output = await worker({
    name: 'void-test',
    compatibility_date: '2026-09-29',
    main: 'assets/missing.js',
  });
  await expect(prepareCfBuildOutput(output, { accountId: 'account-id' })).rejects.toThrow(
    '"assets/missing.js" is missing',
  );
});

it('preserves binary font modules in a deployable Worker bundle', async () => {
  const output = await worker({
    name: 'void-test',
    compatibility_date: '2026-09-29',
    main: 'index.js',
  });
  await mkdir(join(output, 'assets'));
  await writeFile(
    join(output, 'index.js'),
    "import font from './assets/font.woff2'; export default { fetch() { return new Response(String(font.byteLength)) } };\n",
  );
  await writeFile(join(output, 'assets/font.woff2'), Buffer.from([1, 2, 3]));
  await withPrepared(
    prepareCfBuildOutput(output, { accountId: 'account-id' }),
    async (prepared) => {
      const built = await readBuildOutput(prepared.directory);
      expect(built.workers.default.config.manifest).toMatchObject({
        mainModule: 'index.js',
        modules: { 'assets/font.woff2': { type: 'data' } },
      });
    },
  );
});

it('names the file when a plugin emits an unsupported module', async () => {
  const output = await worker({
    name: 'void-test',
    compatibility_date: '2026-09-29',
    main: 'index.js',
  });
  await writeFile(join(output, 'plugin.unknown'), 'unexpected');
  await expect(prepareCfBuildOutput(output, { accountId: 'account-id' })).rejects.toThrow(
    'unsupported module "plugin.unknown"',
  );
});

it('preserves limits and placement', async () => {
  const output = await worker({
    name: 'void-test',
    compatibility_date: '2026-09-29',
    main: 'index.js',
    limits: { cpu_ms: 100 },
    placement: { mode: 'smart' },
  });
  await withPrepared(
    prepareCfBuildOutput(output, { accountId: 'account-id' }),
    async (prepared) => {
      const built = await readBuildOutput(prepared.directory);
      expect(built.workers.default.config.limits).toEqual({ cpuMs: 100 });
      expect(built.workers.default.config.placement).toEqual({ mode: 'smart' });
    },
  );
});

it(
  'preserves existing Worker variables, secrets, and assets in the cf upload',
  async () => {
    const output = await worker({
      name: 'void-test',
      compatibility_date: '2026-09-29',
      main: 'index.js',
      keep_vars: true,
      keep_secrets: true,
      keep_assets: true,
      vars: { EDITED: 'current' },
    });
    await withPrepared(
      prepareCfBuildOutput(output, { accountId: 'account-id' }),
      async (prepared) => {
        const built = await readBuildOutput(prepared.directory);
        expect(built.workers.default.config.env).toMatchObject({
          EDITED: { type: 'text', value: 'current' },
        });
        expect(built.workers.default.config.unsafe?.metadata).toMatchObject({
          keep_bindings: ['plain_text', 'json', 'secret_text', 'secret_key'],
          keep_assets: true,
        });
        // The version API has no keep_assets, so a Worker without an assets directory is refused.
        await expect(expectUploadable(prepared)).rejects.toThrow(
          'Cloudflare Worker setting keep_assets needs an assets directory',
        );
      },
    );
  },
  CF_BUILD_TIMEOUT_MS,
);

it.each([
  { flags: { keep_vars: true }, keep: ['plain_text', 'json', 'secret_text', 'secret_key'] },
  { flags: { keep_secrets: true }, keep: ['secret_text', 'secret_key'] },
])('keeps existing Worker secrets with $flags', async ({ flags, keep }) => {
  // A written keep_bindings replaces cf's default, so keep_vars alone must still list secrets.
  const output = await worker({
    name: 'void-test',
    compatibility_date: '2026-09-29',
    main: 'index.js',
    ...flags,
  });
  await withPrepared(
    prepareCfBuildOutput(output, { accountId: 'account-id' }),
    async (prepared) => {
      const built = await readBuildOutput(prepared.directory);
      expect(built.workers.default.config.unsafe?.metadata?.keep_bindings).toEqual(keep);
    },
  );
});

it('passes a user-written keep_bindings through unchanged', async () => {
  const output = await worker({
    name: 'void-test',
    compatibility_date: '2026-09-29',
    main: 'index.js',
    unsafe: { metadata: { keep_bindings: ['plain_text'] } },
  });
  await withPrepared(
    prepareCfBuildOutput(output, { accountId: 'account-id' }),
    async (prepared) => {
      const built = await readBuildOutput(prepared.directory);
      expect(built.workers.default.config.unsafe?.metadata?.keep_bindings).toEqual(['plain_text']);
    },
  );
});

it('deploys Worker Workflow declarations through cf build output', async () => {
  const output = await worker({
    name: 'void-test',
    compatibility_date: '2026-09-29',
    main: 'index.js',
    workflows: [
      {
        binding: 'FLOW',
        name: 'void-test-flow',
        class_name: 'Flow',
        schedules: '0 * * * *',
        limits: { steps: 100 },
      },
    ],
  });
  await writeFile(
    join(output, 'index.js'),
    'export class Flow { async run() {} }\nexport default { fetch() { return new Response("ok") } };\n',
  );
  await withPrepared(
    prepareCfBuildOutput(output, { accountId: 'account-id' }),
    async (prepared) => {
      const built = await readBuildOutput(prepared.directory);
      expect(built.workers.default.config.env?.FLOW).toEqual({
        type: 'workflow',
        name: 'void-test-flow',
        worker: 'void-test',
        exportName: 'Flow',
      });
      expect(built.workers.default.config.exports?.Flow).toEqual({
        type: 'workflow',
        name: 'void-test-flow',
        schedules: '0 * * * *',
        limits: { steps: 100 },
      });
      await expectUploadable(prepared);
    },
  );
}, 15_000);

it('copies an internal symlinked Worker module into the prebuilt artifact', async () => {
  const output = await worker({
    name: 'void-test',
    compatibility_date: '2026-09-29',
    main: 'index.js',
  });
  await symlink('index.js', join(output, 'chunk.js'));
  await withPrepared(
    prepareCfBuildOutput(output, { accountId: 'account-id' }),
    async (prepared) => {
      const built = await readBuildOutput(prepared.directory);
      expect(built.workers.default.config.manifest?.modules['chunk.js']).toEqual({ type: 'esm' });
      expect(await pathExists(join(getWorkerBundleDir(prepared.directory), 'chunk.js'))).toBe(true);
    },
  );
});

it('keeps Durable Objects, Queue triggers, and Containers in cf prebuilt output', async () => {
  const output = await worker({
    name: 'void-test',
    compatibility_date: '2026-09-29',
    main: 'index.js',
    durable_objects: { bindings: [{ name: 'COUNTER', class_name: 'Counter' }] },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['Counter'] }],
    containers: [
      { name: 'counter-container', class_name: 'Counter', image: 'docker.io/example/counter:1' },
    ],
    queues: {
      producers: [{ binding: 'JOBS', queue: 'jobs' }],
      consumers: [{ queue: 'jobs', max_batch_size: 10 }],
    },
  });
  await withPrepared(
    prepareCfBuildOutput(output, { accountId: 'account-id' }),
    async (prepared) => {
      const built = await readBuildOutput(prepared.directory);
      expect(built.workers.default.config.exports?.Counter).toEqual(
        expect.objectContaining({ type: 'durable-object', storage: 'sqlite' }),
      );
      expect(built.workers.default.config.env?.COUNTER).toEqual({
        type: 'unsafe:durable_object_namespace',
        class_name: 'Counter',
      });
      expect(built.workers.default.config.triggers).toContainEqual(
        expect.objectContaining({ type: 'queue', name: 'jobs' }),
      );
      expect(built.containers).toHaveLength(1);
      await expectUploadable(prepared);
    },
  );
}, 15_000);

it.each([
  ['implicit CommonJS', undefined, 'index.mjs'],
  ['explicit CommonJS', 'commonjs', 'index.mjs'],
  ['ES module', 'module', 'index.js'],
])('bundles a generated static Worker and staged assets in %s', async (_label, type, main) => {
  const root = await mkdtemp(await packageFixturePath(import.meta.dirname, '.tmp-cf-static-'));
  roots.push(root);
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'static-app', type }));
  await mkdir(join(root, 'node_modules'));
  await symlink(
    fileURLToPath(new URL('../../', import.meta.url)),
    join(root, 'node_modules/void'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const generated = join(root, '.void', 'deploy', 'cloudflare');
  const assets = join(generated, 'assets');
  await mkdir(assets, { recursive: true });
  await writeFile(join(assets, 'index.html'), '<h1>static</h1>');
  await writeFile(
    join(generated, 'static-edge.mjs'),
    renderCloudflareStaticEntry({
      runtimeImport: 'void/edge',
      headerRules: [],
      redirectRules: [],
      fallbackRules: [],
    }),
  );
  const configPath = join(generated, 'wrangler-static.json');
  await writeFile(
    configPath,
    JSON.stringify({
      name: 'void-static-test',
      account_id: 'account-id',
      compatibility_date: '2026-09-29',
      main: 'static-edge.mjs',
      workers_dev: true,
      assets: {
        binding: 'ASSETS',
        directory: './assets',
        run_worker_first: true,
        not_found_handling: 'single-page-application',
      },
    }),
  );
  await withPrepared(
    prepareCfStaticBuildOutput({
      projectRoot: root,
      configPath,
      assetsDirectory: assets,
      accountId: 'account-id',
    }),
    async (prepared) => {
      expect(await readFile(join(prepared.directory, 'package.json'))).toEqual(
        await readFile(join(root, 'package.json')),
      );
      const built = await readBuildOutput(prepared.directory);
      expect(built.workers.default.config.manifest?.mainModule).toBe(main);
      expect(built.workers.default.assetsDir).toBeDefined();
      expect(prepared.assetsDirectory).toBe(toSlash(assets));
      expect(built.rootConfig.buildContext.isPreview).toBe(false);
      await expectUploadable(prepared);
    },
  );
  // `cf previews deploy` accepts only output marked as a Preview build. Stage the config the way a
  // preview deploy does, from a production config with bindings and migrations.
  const previewConfigPath = join(generated, 'wrangler-preview.json');
  await writeFile(
    previewConfigPath,
    JSON.stringify(
      previewStaticWorkerConfig({
        name: 'void-static-test',
        account_id: 'account-id',
        vars: { SECRET_HINT: 'production' },
        kv_namespaces: [{ binding: 'CACHE', id: 'kv-id' }],
        migrations: [{ tag: 'v1', new_sqlite_classes: ['Room'] }],
        version_metadata: { binding: 'CF_VERSION_METADATA' },
      }),
    ),
  );
  writeCloudflareStaticDeployConfig({
    configPath: previewConfigPath,
    name: 'void-static-test',
    accountId: 'account-id',
    main: 'static-edge.mjs',
    assetsDirectory: './assets',
    compatibilityDate: '2026-09-29',
    assetConfig: { run_worker_first: true, not_found_handling: 'single-page-application' },
  });
  await withPrepared(
    prepareCfStaticBuildOutput({
      projectRoot: root,
      configPath: previewConfigPath,
      assetsDirectory: assets,
      accountId: 'account-id',
      isPreview: true,
    }),
    async (prepared) => {
      const built = await readBuildOutput(prepared.directory);
      expect(built.rootConfig.buildContext.isPreview).toBe(true);
      await expectUploadable(prepared);
    },
  );
});

/** The comment line `void domain add` writes, in the format of writeWranglerPublishedTrafficSnapshot. */
const PUBLISHED_TRAFFIC_COMMENT = `// void:published-traffic:v1:${Buffer.from(
  JSON.stringify({ workers_dev: false, preview_urls: false, routes: [] }),
  'utf8',
).toString('base64url')}`;

it(
  'bundles framework output whose restored generated config keeps the published traffic comment',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-cf-framework-jsonc-test-'));
    roots.push(root);
    const output = join(root, 'framework');
    await mkdir(output);
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    await writeFile(
      join(root, 'void.config.ts'),
      `export default { cloudflare: ${JSON.stringify({
        name: 'void-framework-test',
        account_id: 'account-id',
        compatibility_date: '2026-09-29',
      })} };\n`,
    );
    await writeFile(
      join(output, '_worker.js'),
      'export default { fetch() { return new Response("ok") } };\n',
    );
    await writeFile(join(output, 'index.html'), '<h1>public</h1>');
    await writeFile(join(output, '.assetsignore'), '_worker.js\n');

    // `void domain add` records the traffic snapshot into the lock; a fresh checkout restores it.
    const configPath = materializeCloudflareConfig(root);
    writeWranglerPublishedTrafficSnapshot(configPath, {
      workers_dev: false,
      preview_urls: false,
      routes: [{ pattern: 'app.example.com', custom_domain: true }],
    });
    await rm(configPath);
    expect(materializeCloudflareConfig(root)).toBe(configPath);
    // `void deploy` then points the restored config at the framework output.
    writeCloudflareFrameworkDeployConfig({
      configPath,
      deployPointerPath: deployPointerPath(root),
      name: 'void-framework-test',
      accountId: 'account-id',
      main: 'framework/_worker.js',
      assetsDirectory: 'framework',
      compatibilityDate: '2026-09-29',
    });
    const deployConfigPath = resolveGeneratedDeployConfigPathDefault(root);
    expect(
      (await readFile(deployConfigPath, 'utf8')).startsWith('// void:published-traffic:v1:'),
    ).toBe(true);

    await withPrepared(
      prepareCfFrameworkBuildOutput({
        projectRoot: root,
        configPath: deployConfigPath,
        accountId: 'account-id',
      }),
      async (prepared) => {
        const built = await readBuildOutput(prepared.directory);
        expect(built.workers.default.config.manifest?.mainModule).toBe('index.js');
        const assets = getWorkerAssetsDir(prepared.directory);
        expect(await readFile(join(assets, 'index.html'), 'utf8')).toContain('public');
        expect(await pathExists(join(assets, '_worker.js'))).toBe(false);
      },
    );
  },
  CF_BUILD_TIMEOUT_MS,
);

it('reads a framework config as JSONC and still rejects one that is not an object', async () => {
  const output = await worker({});
  const configPath = join(output, 'wrangler.jsonc');
  const prepare = () =>
    prepareCfFrameworkBuildOutput({
      projectRoot: dirname(output),
      configPath,
      accountId: 'account-id',
    });
  // A hand-written root config may have a BOM and trailing commas. It has no Worker entry here.
  await writeFile(configPath, `\uFEFF${PUBLISHED_TRAFFIC_COMMENT}\n{ "name": "void-test", }`);
  await expect(prepare()).resolves.toBeNull();

  for (const text of [
    `${PUBLISHED_TRAFFIC_COMMENT}\n{ "main": `,
    `${PUBLISHED_TRAFFIC_COMMENT}\n[]`,
  ]) {
    await writeFile(configPath, text);
    await expect(prepare()).rejects.toThrow('Invalid Wrangler JSON/JSONC config.');
  }
});

serialIt.skipIf(process.platform === 'win32')(
  'builds a named Sandbox image into cf prebuilt output and cleans up its local tag',
  async () => {
    const output = await worker({
      name: 'void-sandbox-test',
      main: 'index.js',
      compatibility_date: '2026-09-30',
      durable_objects: { bindings: [{ name: 'SANDBOX', class_name: 'Sandbox' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['Sandbox'] }],
      containers: [
        {
          name: 'void-sandbox-v1',
          class_name: 'Sandbox',
          scheduling_policy: 'durable_object',
          images: {
            default: {
              dockerfile: join(tmpdir(), 'Dockerfile'),
              build_context: tmpdir(),
            },
          },
        },
      ],
    });
    const log = join(dirname(output), 'docker.log');
    const binary = join(dirname(output), 'docker-stub');
    await writeFile(
      binary,
      '#!/usr/bin/env node\n' +
        'require("node:fs").appendFileSync(' +
        JSON.stringify(log) +
        ', JSON.stringify(process.argv.slice(2)) + "\\n");\n',
    );
    await chmod(binary, 0o755);
    vi.stubEnv('WRANGLER_DOCKER_BIN', binary);
    let tag: string;
    await withPrepared(
      prepareCfBuildOutput(output, { accountId: 'account-id' }),
      async (prepared) => {
        const built = await readBuildOutput(prepared.directory);
        const container = built.containers[0].config;
        expect(container.schedulingPolicy).toBe('durable-object');
        if (container.schedulingPolicy !== 'durable-object') {
          throw new Error('Expected a managed container');
        }
        const image = container.images?.default;
        if (!image || !('localReference' in image)) {
          throw new Error('Expected a prepared local image');
        }
        expect(Object.keys(image)).toEqual(['localReference']);
        expect(image.localReference.startsWith('void-sandbox-build:')).toBe(true);
        tag = image.localReference;
        await expectUploadable(prepared);
      },
    );
    const calls = (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((line): unknown => JSON.parse(line));
    expect(calls[0]).toEqual([
      'build',
      '--platform',
      'linux/amd64',
      '--file',
      join(tmpdir(), 'Dockerfile'),
      '--tag',
      tag!,
      tmpdir(),
    ]);
    expect(calls.at(-1)).toEqual(['image', 'rm', tag!]);
  },
  CF_BUILD_TIMEOUT_MS,
);
