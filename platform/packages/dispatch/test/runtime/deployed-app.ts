/**
 * An app on a platform, as close to a real one as a test gets: the built CLI deploys it, the API's own
 * code turns what the CLI sent into the routing record and the index of files, and the real dispatch
 * Worker answers in front of the app's Worker and Cloudflare's asset layer.
 */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rolldown } from 'rolldown';
import { deployToFakePlatform } from '../../../../../packages/void/test/helpers/deploy-to-fake-platform.ts';
import type { SentDeployment } from '../../../../../packages/void/test/helpers/deploy-to-fake-platform.ts';
import {
  assetIndexKvEntries,
  buildDeploymentAssetIndex,
} from '../../../api/src/asset-segments/deployment-index.ts';
import { resolveAssetFilePolicies } from '../../../api/src/asset-segments/file-policies.ts';
import { recentAssetDeploymentsKey } from '../../../api/src/routing-records.ts';
import { buildRoutingJson, buildStaticRoutingJson } from '../../../api/src/routing.ts';

const PROJECT = 'proj_deployedapp';
const SLUG = 'deployed-app';
const DEPLOYMENT = 'dpl_1';

/** A script that only an earlier deployment of the app has. */
export const EARLIER_SCRIPT = '/assets/earlier-abcdefgh.js';
const EARLIER_DEPLOYMENT = 'dpl_0';

type LocalPlatform = {
  ready: Promise<unknown>;
  dispatchFetch(
    url: string,
    init?: {
      method?: string;
      headers?: Record<string, string>;
      redirect?: 'manual';
      body?: string;
    },
  ): Promise<Response>;
  getKVNamespace(
    binding: string,
    worker: string,
  ): Promise<{ put(key: string, value: string): Promise<void> }>;
  getR2Bucket(
    binding: string,
    worker: string,
  ): Promise<{ put(key: string, value: Uint8Array): Promise<object> }>;
  dispose(): Promise<void>;
};
type MiniflareModule = {
  Miniflare: new (options: Record<string, unknown>) => LocalPlatform;
  convertV4MiniflareOptions: (options: Record<string, unknown>) => Record<string, unknown>;
};
export async function listFiles(dir: string, prefix = ''): Promise<Array<string>> {
  const entries = await readdir(join(dir, prefix), { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      return entry.isDirectory() ? listFiles(dir, path) : [path];
    }),
  );
  return nested.flat();
}

export async function bundleDispatch(): Promise<string> {
  const build = await rolldown({
    input: fileURLToPath(new URL('./fixtures/built-files/dispatch.ts', import.meta.url).href),
    external: [/^cloudflare:/, /^node:/],
    platform: 'neutral',
  });
  try {
    const { output } = await build.generate({ format: 'esm', codeSplitting: false });
    return output[0].code;
  } finally {
    await build.close();
  }
}

export type DeployedApp = {
  origin: string;
  /** Asks the platform for a path of the app. */
  ask: (
    path: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ) => Promise<Response>;
  sent: SentDeployment;
  /** The same app on a name one level below its own. */
  below: Pick<DeployedApp, 'origin' | 'ask'>;
  stop: () => Promise<void>;
};

/** A deployment that a later one replaces, with the bytes of its files. */
export type EarlierDeployment = SentDeployment & { files: Map<string, Uint8Array> };

/** Deploys the app in `root` and keeps what it sent, so that a later deployment can replace it. */
export async function deployEarlierApp(root: string): Promise<EarlierDeployment> {
  const sent = await deployToFakePlatform(root, { filesFirst: true });
  const files = await Promise.all(
    Object.keys(sent.assetManifest).map(
      async (path) =>
        [path, new Uint8Array(await readFile(join(root, 'dist/client', path)))] as const,
    ),
  );
  return { ...sent, files: new Map(files) };
}

/**
 * Deploys the app in `root` and serves it. `skipBuild` deploys the output of an earlier build, and
 * `replaces` is the deployment before it. `isOlderPlatform` leaves out what the API of a platform
 * without `filesFirst` drops, and dispatch then runs the code that such a platform has.
 */
export async function startDeployedApp(
  root: string,
  {
    isOlderPlatform = false,
    replaces,
    skipBuild,
  }: { isOlderPlatform?: boolean; replaces?: EarlierDeployment; skipBuild?: boolean } = {},
): Promise<DeployedApp> {
  const sent = await deployToFakePlatform(root, { filesFirst: !isOlderPlatform, skipBuild });
  const manifest = { ...sent.manifest, ...(isOlderPlatform && { filesFirst: undefined }) };
  const workerDir = join(root, 'dist/ssr');
  // Cloudflare's asset layer has what the CLI uploads, which isn't everything in the output.
  const clientDir = join(root, 'dist/uploaded');
  const files = Object.keys(sent.assetManifest).map((path) => path.slice(1));
  await Promise.all(
    files.map(async (file) => {
      await mkdir(dirname(join(clientDir, file)), { recursive: true });
      const bytes = await readFile(join(root, 'dist/client', file));
      await writeFile(join(clientDir, file), new Uint8Array(bytes));
    }),
  );
  const assets = Object.fromEntries(
    Object.entries(sent.assetManifest).map(([path, { blake3, size, ...rest }]) => [
      path,
      { hash: blake3, size, ...rest },
    ]),
  );
  const require = createRequire(import.meta.url);
  const miniflarePath = createRequire(require.resolve('wrangler')).resolve('miniflare');
  const { Miniflare, convertV4MiniflareOptions } = (await import(
    pathToFileURL(miniflarePath).href
  )) as MiniflareModule;
  const modules = await Promise.all(
    (await listFiles(workerDir))
      .filter((file) => /\.m?js$/.test(file))
      // The entry comes first.
      .sort((a, b) => Number(b === 'index.js') - Number(a === 'index.js'))
      .map(async (file) => ({
        type: 'ESModule',
        path: join(workerDir, file),
        contents: await readFile(join(workerDir, file), 'utf8'),
      })),
  );
  const platform = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: 'dispatch',
          modules: true,
          script: await bundleDispatch(),
          compatibilityDate: '2026-02-12',
          kvNamespaces: ['ROUTING', 'STATIC_ASSETS'],
          r2Buckets: ['STATIC_ASSETS_R2'],
          serviceBindings: { app: 'app' },
        },
        {
          name: 'app',
          modulesRoot: workerDir,
          modules,
          compatibilityDate: manifest.compatibilityDate,
          // What the API gives a Worker that asks for none.
          compatibilityFlags: manifest.compatibilityFlags ?? ['nodejs_compat'],
          bindings: { __PROJECT_ID: PROJECT, __VOID_ACCESS_IDENTITY: '2' },
          assets: {
            directory: clientDir,
            binding: 'ASSETS',
            run_worker_first: manifest.assetConfig?.run_worker_first,
            routerConfig: { has_user_worker: true },
            assetConfig: {
              not_found_handling: manifest.assetConfig?.not_found_handling,
              html_handling: manifest.assetConfig?.html_handling,
            },
          },
        },
      ],
    }),
  );
  await platform.ready;
  const [routing, bucket] = await Promise.all([
    platform.getKVNamespace('ROUTING', 'dispatch'),
    platform.getR2Bucket('STATIC_ASSETS_R2', 'dispatch'),
  ]);
  const locations = new Map<string, { key: string; offset: number; size: number }>();
  await Promise.all(
    files.map(async (file) => {
      const asset = assets[`/${file}`];
      const key = `asset-segments/${PROJECT}/${asset.hash}`;
      locations.set(asset.hash, { key, offset: 0, size: asset.size });
      await bucket.put(key, new Uint8Array(await readFile(join(clientDir, file))));
    }),
  );
  const index = buildDeploymentAssetIndex(
    assets,
    locations,
    isOlderPlatform ? undefined : resolveAssetFilePolicies(assets, manifest),
  );
  const script = new TextEncoder().encode('earlier script');
  const earlierFiles = replaces?.files ?? new Map([[EARLIER_SCRIPT, script]]);
  const earlier = replaces
    ? Object.fromEntries(
        Object.entries(replaces.assetManifest).map(([path, { blake3, ...rest }]) => [
          path,
          { hash: blake3, ...rest },
        ]),
      )
    : { [EARLIER_SCRIPT]: { hash: 'e'.repeat(64), size: script.length, fingerprinted: true } };
  const earlierIndex = buildDeploymentAssetIndex(
    earlier,
    new Map(
      Object.values(earlier).map(({ hash, size }) => [
        hash,
        { key: `earlier/${hash}`, offset: 0, size },
      ]),
    ),
    resolveAssetFilePolicies(earlier, replaces?.manifest ?? manifest),
  );
  const isStatic = manifest.type === 'static' || manifest.type === 'spa';
  const common = {
    projectId: PROJECT,
    userId: 'user_1',
    deploymentId: DEPLOYMENT,
    manifest: { ...manifest, subdomains: true },
  };
  await Promise.all([
    ...[
      ...assetIndexKvEntries(DEPLOYMENT, index),
      ...assetIndexKvEntries(EARLIER_DEPLOYMENT, earlierIndex),
    ].map(async ([key, value]) => routing.put(key, value)),
    ...[...earlierFiles].map(async ([path, bytes]) =>
      bucket.put(`earlier/${earlier[path].hash}`, bytes),
    ),
    bucket.put(
      recentAssetDeploymentsKey(PROJECT),
      new TextEncoder().encode(JSON.stringify({ deployments: [DEPLOYMENT, EARLIER_DEPLOYMENT] })),
    ),
    routing.put(
      SLUG,
      isStatic
        ? buildStaticRoutingJson({ ...common, assetConfig: manifest.assetConfig ?? {} })
        : buildRoutingJson({
            ...common,
            workerName: 'app',
            dispatchLimits: null,
            assetManifestId: DEPLOYMENT,
            assetConfig: manifest.assetConfig,
          }),
    ),
  ]);
  const at = (origin: string): Pick<DeployedApp, 'origin' | 'ask'> => ({
    origin,
    ask: async (path, init) =>
      platform.dispatchFetch(origin + path, { redirect: 'manual', ...init }),
  });
  return {
    ...at(`https://${SLUG}.void.app`),
    below: at(`https://red.${SLUG}.void.app`),
    sent,
    stop: async () => platform.dispose(),
  };
}
