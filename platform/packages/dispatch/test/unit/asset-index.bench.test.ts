/**
 * CPU per static request that misses the edge cache, for a 100,000-file
 * deployment with a legacy map and with a sharded index. Run with
 * `VOID_ASSET_BENCH=1 NODE_OPTIONS=--expose-gc vp test run --silent=false \
 * platform/packages/dispatch/test/unit/asset-index.bench.test.ts`.
 *
 * Each sample is the process CPU time (user + system, `process.cpuUsage`)
 * of one `app.fetch` through to the end of the response body. The KV and R2
 * doubles answer from memory, so a sample is dispatch's own work: routing,
 * reading and parsing index keys, resolving the path, and building the
 * response. Requests run one at a time, so nothing else uses the CPU.
 */
import { assetIndexShardCount, readAssetIndexShard } from '@voidcloud/api/asset-index-records';
import { describe, expect, it, vi } from 'vite-plus/test';
import type { Env } from '../../src/env.ts';
import app from '../../src/index.ts';
import {
  createAssetStore,
  createAssetStoreEnv,
  writeLegacyDeployment,
  writeShardedDeployment,
} from '../asset-index-fixture.ts';
import { createMockExecutionContext as createCtx } from '../execution-context.ts';

vi.stubGlobal('caches', {
  default: { match: async () => undefined, put: async () => {}, delete: async () => false },
});

type ProcessCpuUsage = Readonly<{ user: number; system: number }>;
// Unit tests type against Workers globals; the bench needs Node's CPU clock and heap size.
const nodeProcess = process as unknown as Readonly<{
  cpuUsage(previous?: ProcessCpuUsage): ProcessCpuUsage;
  memoryUsage(): Readonly<{ heapUsed: number }>;
}>;

const PROJECT = 'proj-bench';
const FILES = 100_000;
// A fifth of the files are pages served through `html_handling`, the rest hashed assets.
const PAGE_EVERY = 5;

function benchFiles(): Record<string, string> {
  const files: Record<string, string> = {};
  for (let index = 0; index < FILES; index++) {
    if (index % PAGE_EVERY === 0) {
      files[`/docs/section-${index % 97}/page-${index}/index.html`] =
        `<!doctype html><title>${index}</title>`;
    } else {
      files[`/assets/chunk-${index}-${(index * 2_654_435_761) >>> 0}.js`] =
        `export const chunk${index} = ${index};`;
    }
  }
  return files;
}

/** A request for each file: hashed assets by their path, pages without `/index.html`. */
function benchRequests(files: Record<string, string>): Array<string> {
  const requests: Array<string> = [];
  for (const path of Object.keys(files)) {
    requests.push(path.endsWith('/index.html') ? path.slice(0, -'/index.html'.length) : path);
  }
  return requests;
}

/** Deterministic shuffle-free sampling so runs compare. */
function* sampleRequests(requests: Array<string>, count: number): Generator<string> {
  let state = 0x9e_37_79_b9;
  for (let index = 0; index < count; index++) {
    state = Math.imul(state ^ (state >>> 15), 0x2c_1b_3c_6d) >>> 0;
    yield requests[state % requests.length];
  }
}

async function measuredFetch(env: Env, path: string): Promise<number> {
  const request = new Request(`https://app.void.app${path}`);
  const ctx = createCtx();
  const before = nodeProcess.cpuUsage();
  const response = await app.fetch(request, env, ctx);
  await response.arrayBuffer();
  const used = nodeProcess.cpuUsage(before);
  expect(response.status).toBe(200);
  return (used.user + used.system) / 1000;
}

type CpuSummary = Readonly<{ samples: number; median: number; p95: number; mean: number }>;

function summarize(samples: Array<number>): CpuSummary {
  const sorted = [...samples].sort((left, right) => left - right);
  const at = (quantile: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(quantile * sorted.length))];
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return { samples: sorted.length, median: at(0.5), p95: at(0.95), mean: total / sorted.length };
}

function row(label: string, summary: CpuSummary): string {
  const ms = (value: number) => value.toFixed(3);
  return `| ${label} | ${summary.samples} | ${ms(summary.median)} | ${ms(summary.p95)} | ${ms(summary.mean)} |`;
}

describe.skipIf(process.env.VOID_ASSET_BENCH !== '1')('asset index CPU per request', () => {
  it('compares a legacy map with a sharded index', { timeout: 600_000 }, async () => {
    const files = benchFiles();
    const requests = benchRequests(files);
    const store = createAssetStore();
    writeLegacyDeployment(store, PROJECT, 'legacy', files);
    writeShardedDeployment(store, PROJECT, 'sharded', files);
    writeShardedDeployment(store, PROJECT, 'warmup', files);
    const routing = (id: string) => ({
      projectId: PROJECT,
      staticDeploymentId: id,
      version: id,
      hashedAssetsPrefix: 'assets',
    });
    const legacy = createAssetStoreEnv(store, routing('legacy'));
    const sharded = createAssetStoreEnv(store, routing('sharded'));
    const warmup = createAssetStoreEnv(store, routing('warmup'));

    // Warm the JIT on code both paths share, without touching the measured shards.
    for (const path of sampleRequests(requests, 2000)) {
      await measuredFetch(warmup.env, path);
    }
    for (const path of sampleRequests(requests.slice(1), 20)) {
      await measuredFetch(legacy.env, path);
    }

    const legacySamples: Array<number> = [];
    for (const path of sampleRequests(requests, 200)) {
      legacySamples.push(await measuredFetch(legacy.env, path));
    }

    // Classify each sharded request by whether it read a KV key: the first
    // request to need a shard parses it; later ones use the isolate's copy.
    const cold: Array<number> = [];
    const warm: Array<number> = [];
    for (const path of sampleRequests(requests, 5000)) {
      const reads = sharded.kvReads.length;
      const cpu = await measuredFetch(sharded.env, path);
      (sharded.kvReads.length > reads ? cold : warm).push(cpu);
    }

    const legacyBytes = store.kv.get('manifest:legacy')!.length;
    const shardCount = assetIndexShardCount(FILES);
    const rawShards: Array<string> = [];
    for (let index = 0; index < shardCount; index++) {
      rawShards.push(store.kv.get(`manifest:sharded:${index}`)!);
    }
    const shardBytes = rawShards.reduce((sum, raw) => sum + raw.length, 0);
    // What the isolate cache holds per shard: the heap a parsed shard keeps alive.
    const collectGarbage = (globalThis as { gc?: () => void }).gc;
    collectGarbage?.();
    const heapBefore = nodeProcess.memoryUsage().heapUsed;
    const parsedShards = rawShards.map((raw) => readAssetIndexShard(raw));
    collectGarbage?.();
    const parsedShardBytes =
      (nodeProcess.memoryUsage().heapUsed - heapBefore) / parsedShards.length;
    const report = [
      `${FILES} files (${FILES / PAGE_EVERY} pages via html_handling, the rest hashed assets).`,
      `Legacy map: ${(legacyBytes / 1e6).toFixed(1)} MB. Sharded: ${shardCount} shards, ` +
        `mean ${(shardBytes / shardCount / 1e3).toFixed(1)} KB each.`,
      collectGarbage
        ? `Heap per parsed shard: ${(parsedShardBytes / 1e3).toFixed(1)} KB.`
        : 'Run with NODE_OPTIONS=--expose-gc to measure the heap per parsed shard.',
      '',
      '| Path | Requests | Median CPU ms | p95 CPU ms | Mean CPU ms |',
      '| --- | ---: | ---: | ---: | ---: |',
      row('Legacy map, every request', summarize(legacySamples)),
      row('Sharded, request that read a shard', summarize(cold)),
      row('Sharded, warm isolate', summarize(warm)),
      row('Sharded, all requests', summarize([...cold, ...warm])),
    ].join('\n');
    console.log(`\n${report}\n`);
    expect(warm.length).toBeGreaterThan(0);
  });
});
