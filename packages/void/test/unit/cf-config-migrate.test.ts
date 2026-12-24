import {
  execFileSync as childProcessExecFileSync,
  spawn as childProcessSpawn,
  spawnSync as childProcessSpawnSync,
} from 'node:child_process';
import { mkdtempSync as fsMkdtempSync, writeFileSync as fsWriteFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { migrateBuiltWranglerConfig } from '../../src/cli/cf-config-migrate.ts';

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return {
    ...original,
    spawn: vi.fn(original.spawn),
    spawnSync: vi.fn(original.spawnSync),
    execFileSync: vi.fn(original.execFileSync),
  };
});
vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  return {
    ...original,
    writeFileSync: vi.fn(original.writeFileSync),
    mkdtempSync: vi.fn(original.mkdtempSync),
  };
});

afterEach(() => {
  vi.clearAllMocks();
});

it.each([
  { mode: 'invalid' },
  { mode: 'deferred', max_delay: -1 },
  { mode: 'deferred', max_delay: 0.0001 },
  { mode: 'deferred', max_delay: 86_401 },
])('rejects an invalid update strategy %j', (strategy) => {
  expect(() =>
    migrateBuiltWranglerConfig({
      durable_objects: { bindings: [], code_update_strategy: strategy },
    }),
  ).toThrow('durable_objects.code_update_strategy');
});

it('translates in process, without a subprocess or a file, and leaves its input alone', () => {
  const raw = {
    name: 'void-migrate-test',
    compatibility_date: '2026-09-29',
    vars: { MESSAGE: 'hello' },
    kv_namespaces: [{ binding: 'KV', id: 'kv-id' }],
  };
  const before = structuredClone(raw);
  const migrated = migrateBuiltWranglerConfig(raw);

  expect(migrated.worker).toMatchObject({
    name: raw.name,
    env: { MESSAGE: { type: 'text', value: 'hello' }, KV: { type: 'kv', id: 'kv-id' } },
  });
  expect(raw).toEqual(before);
  for (const start of [childProcessSpawn, childProcessSpawnSync, childProcessExecFileSync]) {
    expect(start).not.toHaveBeenCalled();
  }
  expect(fsWriteFileSync).not.toHaveBeenCalled();
  expect(fsMkdtempSync).not.toHaveBeenCalled();
});

it('preserves a sandbox linked by a named environment without mutating its config', () => {
  const staging = {
    durable_objects: { bindings: [{ name: 'BOX', class_name: 'Box' }] },
    exports: { Box: { type: 'durable-object', storage: 'sqlite', container: 'box' } },
    containers: [{ name: 'box', scheduling_policy: 'durable_object' }],
  };
  const raw = {
    name: 'app',
    compatibility_date: '2026-09-29',
    env: { staging, qa: staging },
  };
  const original = structuredClone(raw);
  const config = migrateBuiltWranglerConfig(raw, 'staging');
  expect(config.worker?.exports).toEqual(staging.exports);
  expect(config.containers).toEqual([{ name: 'box', schedulingPolicy: 'durable-object' }]);
  expect(raw).toEqual(original);
});

it('rejects a container linked through both class_name and exports', () => {
  expect(() =>
    migrateBuiltWranglerConfig({
      exports: { Box: { type: 'durable-object', storage: 'sqlite', container: 'box' } },
      containers: [{ name: 'box', class_name: 'Box', scheduling_policy: 'durable_object' }],
    }),
  ).toThrow('exactly one Durable Object link');
});

it('returns a configuration that callers can change without affecting the next translation', () => {
  const raw = { name: 'void-migrate-test', compatibility_date: '2026-09-29', vars: { A: '1' } };
  const first = migrateBuiltWranglerConfig(raw);
  first.worker!.env!.ADDED = { type: 'text', value: 'x' };
  expect(migrateBuiltWranglerConfig(raw).worker?.env).toEqual({ A: { type: 'text', value: '1' } });
});

it('rejects unresolved blocking follow-ups instead of silently dropping settings', () => {
  expect(() =>
    migrateBuiltWranglerConfig({
      name: 'void-migrate-test',
      compatibility_date: '2026-09-29',
      routes: [{ pattern: 'example.com', custom_domain: true, zone_id: 'zone-id' }],
    }),
  ).toThrow('cf cannot migrate Cloudflare setting config.routes.0');
});

it.each([false, true])(
  'deploys a D1 binding with a preview ID under its database_id (named=%s)',
  (named) => {
    const d1_databases = [
      {
        binding: 'DB',
        database_name: 'app-db',
        database_id: 'production-id',
        preview_database_id: 'preview-id',
      },
    ];
    const migrated = migrateBuiltWranglerConfig(
      {
        name: 'void-migrate-test',
        compatibility_date: '2026-09-29',
        ...(named ? { env: { staging: { d1_databases } } } : { d1_databases }),
      },
      named ? 'staging' : 'production',
    );

    expect(migrated.worker?.env?.DB).toMatchObject({ type: 'd1', id: 'production-id' });
  },
);

it.each(
  [undefined, null, 7].flatMap((maxConcurrency) =>
    [false, true].map((named) => ({ maxConcurrency, named })),
  ),
)('preserves Queue concurrency ($maxConcurrency, named=$named)', ({ maxConcurrency, named }) => {
  const queues = { consumers: [{ queue: 'jobs', max_concurrency: maxConcurrency }] };
  const raw = {
    name: 'void-queue-migrate',
    compatibility_date: '2026-11-16',
    ...(named ? { env: { staging: { queues } } } : { queues }),
  };
  const before = structuredClone(raw);
  const migrated = migrateBuiltWranglerConfig(raw, named ? 'staging' : 'production');
  expect(migrated.worker?.triggers).toEqual([
    {
      type: 'queue',
      name: 'jobs',
      ...(maxConcurrency === null || maxConcurrency === undefined ? {} : { maxConcurrency }),
    },
  ]);
  expect(raw).toEqual(before);
});
