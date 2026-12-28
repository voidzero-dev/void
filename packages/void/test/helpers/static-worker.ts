/**
 * The Worker that `void deploy` uploads to Cloudflare for an app without a server. `vp preview` runs
 * the app's own Worker instead, so nothing else in these tests runs this one.
 */
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { rolldown } from 'rolldown';
import {
  renderCloudflareStaticEntry,
  stageCloudflareStaticAssets,
} from '../../../deploy-cloudflare/src/index.ts';
import {
  planStaticEdgeRouting,
  resolveCloudflareStaticPreset,
  resolveCloudflareVoidStaticPreset,
} from '../../src/cli/deploy-cloudflare-static.ts';
import type { FileRoutingApp, FileRoutingServer } from './file-routing.ts';

const ORIGIN = 'https://app.test';
const edge = join(import.meta.dirname, '../../../edge/src/index.ts');

/** Serves the build in `root` with that Worker, behind Cloudflare's asset layer. */
export async function startStaticWorker(
  root: string,
  { output: kind, routing }: FileRoutingApp,
): Promise<FileRoutingServer & { stop: () => Promise<void> }> {
  const config = { output: kind, routing };
  const preset =
    (await resolveCloudflareVoidStaticPreset(root, config)) ??
    resolveCloudflareStaticPreset(root, config, {});
  if (!preset) {
    throw new Error('This app has a Worker of its own.');
  }
  const { appType, outputDir } = preset;
  const directory = join(root, '.static-worker/assets');
  const plan = planStaticEdgeRouting({
    outputDir,
    appType,
    routing,
    htmlHandling: undefined,
  });
  stageCloudflareStaticAssets({
    sourceDirectory: outputDir,
    destinationDirectory: directory,
    headers: plan.assetHeaders,
    exclude: (path) => path === '.vite',
  });
  const entry = join(root, '.static-worker/entry.mjs');
  await writeFile(entry, renderCloudflareStaticEntry({ runtimeImport: edge, ...plan.entry }));
  const build = await rolldown({ input: entry, platform: 'neutral', external: [/^node:/] });
  const { output } = await build.generate({ format: 'esm', codeSplitting: false });
  await build.close();
  const worker = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: output[0].code,
      compatibilityDate: '2026-02-12',
      assets: {
        directory,
        binding: 'ASSETS',
        run_worker_first: plan.assetConfig.run_worker_first,
        routerConfig: { has_user_worker: true },
        assetConfig: { not_found_handling: plan.assetConfig.not_found_handling },
      },
    }),
  );
  await worker.ready;
  return {
    origin: ORIGIN,
    ask: async (path, init) =>
      (await worker.dispatchFetch(ORIGIN + path, init)) as unknown as Response,
    stop: async () => {
      await worker.dispose();
      await rm(join(root, '.static-worker'), { recursive: true, force: true });
    },
  };
}
