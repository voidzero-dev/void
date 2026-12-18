import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { analyzeApplicationSync } from '../../src/application-analysis.ts';
import type { VoidConfig } from '../../src/config.ts';

const roots: Array<string> = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), 'void-analysis-'));
  roots.push(value);
  return value;
}

async function source(root: string, path: string, code: string): Promise<void> {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, code);
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

describe('shared application analysis', () => {
  it('ignores TypeScript declaration files in handler and resource directories', async () => {
    const applicationRoot = await root();
    for (const dir of [
      'routes',
      'crons',
      'queues',
      'middleware',
      'email',
      'durable-objects',
      'workflows',
    ]) {
      for (const suffix of ['d.ts', 'd.mts', 'd.cts']) {
        await source(applicationRoot, `${dir}/types.${suffix}`, 'export interface Context {}');
      }
    }
    await source(applicationRoot, 'routes/home.mts', 'export const GET = () => "Home";');
    await source(applicationRoot, 'durable-objects/counter.cts', 'export default class Counter {}');

    expect(analyzeApplicationSync(applicationRoot, { config: {} })).toMatchObject({
      routes: [{ filePath: 'home.mts' }],
      durableObjects: [{ bindingName: 'COUNTER' }],
      jobs: [],
      queues: [],
      middleware: [],
      email: { addresses: [] },
      workflows: [],
    });
  });

  it('requires no resources or paid features for an empty application', async () => {
    const applicationRoot = await root();
    const analysis = analyzeApplicationSync(applicationRoot, { config: {}, environment: 'prod' });
    expect(analysis).toMatchObject({
      root: applicationRoot,
      environment: 'prod',
      framework: undefined,
      dialect: 'sqlite',
      authEnabled: false,
      authConfigPath: null,
      needsDatabase: false,
      migrations: [],
      jobs: [],
      queues: [],
      websockets: [],
      allWebsockets: [],
      durableObjects: [],
      routes: [],
      middleware: [],
      email: { addresses: [] },
      bindings: {
        needsD1: false,
        needsKV: false,
        needsR2: false,
        needsAuth: false,
        needsQueues: false,
        needsAI: false,
        needsSandbox: false,
        needsLive: false,
        needsEmail: false,
      },
    });
    expect(Object.values(analysis.reasons).every((reasons) => reasons.length === 0)).toBe(true);
  });

  it('resolves sourceDir inventories and auth dependencies while retaining custom binding names', async () => {
    const applicationRoot = await root();
    await source(
      applicationRoot,
      'appsrc/routes/index.ts',
      'export const GET = (c) => c.env.KV.get("key");',
    );
    await source(
      applicationRoot,
      'appsrc/auth.ts',
      'import { defineAuth } from "void/auth"; export default defineAuth({});',
    );
    await source(applicationRoot, 'appsrc/db/migrations/002.sql', 'CREATE TABLE second (id TEXT);');
    await source(applicationRoot, 'appsrc/db/migrations/001.sql', 'CREATE TABLE first (id TEXT);');
    await source(
      applicationRoot,
      'appsrc/db/migrations/seed.sql',
      'INSERT INTO first VALUES ("seed");',
    );
    await source(
      applicationRoot,
      'appsrc/crons/cleanup.ts',
      'export const cron = "0 * * * *"; export default () => {};',
    );
    await source(
      applicationRoot,
      'appsrc/queues/events.ts',
      'export const maxBatchSize = 7; export default () => {};',
    );
    await source(
      applicationRoot,
      'appsrc/middleware/01.auth.ts',
      'export default (_c, next) => next();',
    );
    await source(applicationRoot, 'appsrc/email/_default.ts', 'export default () => {};');
    await source(applicationRoot, 'durable-objects/counter.ts', 'export default {};');
    const config: VoidConfig = {
      sourceDir: 'appsrc',
      inference: { bindings: { db: false, kv: 'CACHE', email: false } },
    };

    const analysis = analyzeApplicationSync(applicationRoot, { config });
    expect(analysis.config).toBe(config);
    expect(analysis.paths.sourceRoot).toBe(join(applicationRoot, 'appsrc').replaceAll('\\', '/'));
    expect(analysis.bindingNames).toEqual({ kv: 'CACHE' });
    expect(analysis.bindings).toMatchObject({
      needsD1: false,
      needsAuth: true,
      needsKV: true,
      needsEmail: false,
    });
    expect(analysis.authConfigPath).toBe(
      join(applicationRoot, 'appsrc/auth.ts').replaceAll('\\', '/'),
    );
    expect(analysis.needsDatabase).toBe(true);
    expect(analysis.migrations.map((migration) => migration.name)).toEqual(['001.sql', '002.sql']);
    expect(analysis.jobs).toMatchObject([{ name: 'cleanup', crons: ['0 * * * *'] }]);
    expect(analysis.queues).toMatchObject([
      { name: 'events', bindingName: 'QUEUE_EVENTS', maxBatchSize: 7 },
    ]);
    expect(analysis.middleware).toEqual([{ order: 1, filePath: '01.auth.ts' }]);
    expect(analysis.email.defaultHandler).toBe('_default.ts');
    expect(analysis.durableObjects).toMatchObject([
      { bindingName: 'COUNTER', className: 'CounterDurableObject' },
    ]);
    expect(analysis.reasons.database).toEqual([
      'auth requires a D1 database',
      'checked-in migrations need a D1 database',
    ]);
  });

  it('infers Browser Run from void/image and honors inference.bindings.browser', async () => {
    const applicationRoot = await root();
    await source(
      applicationRoot,
      'routes/og.ts',
      'import { OgImageResponse } from "void/image"; export const GET = () => new OgImageResponse("");',
    );

    expect(analyzeApplicationSync(applicationRoot, { config: {} }).bindings.needsBrowser).toBe(
      true,
    );
    const renamed = analyzeApplicationSync(applicationRoot, {
      config: { inference: { bindings: { browser: 'RENDERER' } } },
    });
    expect(renamed.bindings.needsBrowser).toBe(true);
    expect(renamed.bindingNames).toEqual({ browser: 'RENDERER' });
    expect(
      analyzeApplicationSync(applicationRoot, {
        config: { inference: { bindings: { browser: false } } },
      }).bindings.needsBrowser,
    ).toBe(false);
  });

  it('ignores nested migrations managed by external tools', async () => {
    const applicationRoot = await root();
    await source(
      applicationRoot,
      'db/migrations/20261127010000_init/migration.sql',
      'CREATE TABLE events (id TEXT);',
    );

    const analysis = analyzeApplicationSync(applicationRoot, { config: {} });

    expect(analysis.needsDatabase).toBe(false);
    expect(analysis.migrations).toEqual([]);
  });

  it('includes migration-only database requirements without inventing source inference', async () => {
    const applicationRoot = await root();
    await source(applicationRoot, 'db/migrations/001.sql', 'CREATE TABLE events (id TEXT);');
    const analysis = analyzeApplicationSync(applicationRoot, { config: { database: 'pg' } });
    expect(analysis.dialect).toBe('postgresql');
    expect(analysis.bindings.needsD1).toBe(false);
    expect(analysis.needsDatabase).toBe(true);
    expect(analysis.reasons.database).toEqual(['checked-in migrations need a Hyperdrive database']);
    expect(
      analyzeApplicationSync(await root(), { config: { database: 'mysql' } }).needsDatabase,
    ).toBe(false);
  });

  it('filters source bindings and routes by environment while keeping stable WebSocket reservations', async () => {
    const applicationRoot = await root();
    await source(
      applicationRoot,
      'routes/debug.dev.ts',
      'import { storage } from "void/storage"; export const GET = () => storage.list();',
    );
    await source(
      applicationRoot,
      'routes/index.prod.ts',
      'import { kv } from "void/kv"; export const GET = () => kv.get("key");',
    );
    await source(
      applicationRoot,
      'routes/chat.dev.ws.ts',
      'import { defineWebSocket } from "void/ws"; export default defineWebSocket({});',
    );
    await source(
      applicationRoot,
      'routes/chat.prod.ws.ts',
      'import { defineWebSocket } from "void/ws"; export default defineWebSocket({});',
    );
    const prod = analyzeApplicationSync(applicationRoot, { config: {}, environment: 'prod' });
    const dev = analyzeApplicationSync(applicationRoot, { config: {}, environment: 'dev' });
    expect(prod.bindings).toMatchObject({ needsR2: false, needsKV: true });
    expect(dev.bindings).toMatchObject({ needsR2: true, needsKV: false });
    expect(prod.routes.map((route) => route.filePath)).toEqual(['index.prod.ts']);
    expect(dev.routes.map((route) => route.filePath)).toEqual(['debug.dev.ts']);
    expect(prod.websockets.map((route) => route.filePath)).toEqual(['chat.prod.ws.ts']);
    expect(dev.websockets.map((route) => route.filePath)).toEqual(['chat.dev.ws.ts']);
    expect(prod.allWebsockets).toEqual(dev.allWebsockets);
    expect(prod.allWebsockets).toHaveLength(2);
    expect(prod.websockets[0]?.className).toBe(dev.websockets[0]?.className);
  });

  it('infers directory middleware bindings in both environments', async () => {
    const applicationRoot = await root();
    await source(applicationRoot, 'app/routes/admin/index.dev.ts', 'export const GET = () => {};');
    await source(
      applicationRoot,
      'app/routes/admin/_middleware.ts',
      'import { getSandbox } from "void/sandbox"; import { kv } from "void/kv"; export default (c, next) => { c.set("getSandbox", getSandbox); c.set("kv", kv); return next(); };',
    );

    const config: VoidConfig = { sourceDir: 'app' };
    const dev = analyzeApplicationSync(applicationRoot, { config, environment: 'dev' });
    const prod = analyzeApplicationSync(applicationRoot, { config, environment: 'prod' });
    expect(dev.bindings).toMatchObject({ needsSandbox: true, needsKV: true });
    expect(prod.routes).toEqual([]);
    expect(prod.bindings).toMatchObject({ needsSandbox: true, needsKV: true });
  });

  it('uses framework directories by default and honors custom directories without losing src helpers', async () => {
    const applicationRoot = await root();
    await source(applicationRoot, 'package.json', JSON.stringify({ dependencies: { astro: '*' } }));
    await source(applicationRoot, 'server/storage.ts', 'import { storage } from "void/storage";');
    await source(applicationRoot, 'features/cache.ts', 'import { kv } from "void/kv";');
    await source(applicationRoot, 'src/ai.ts', 'import { ai } from "void/ai";');
    const detected = analyzeApplicationSync(applicationRoot, { config: {} });
    expect(detected.framework).toEqual({ name: 'astro', class: 'c' });
    expect(detected.bindings).toMatchObject({ needsR2: true, needsKV: false, needsAI: true });
    const custom = analyzeApplicationSync(applicationRoot, {
      config: { inference: { scanDirs: ['features'] } },
    });
    expect(custom.bindings).toMatchObject({ needsR2: false, needsKV: true, needsAI: true });
  });

  it('keeps auth, Live and configured Sandbox when overriding an unrelated binding', async () => {
    const applicationRoot = await root();
    await source(
      applicationRoot,
      'src/features.ts',
      'import { auth } from "void/client"; import { defineLiveStream } from "void/live";',
    );
    const analysis = analyzeApplicationSync(applicationRoot, {
      config: { sandbox: true, inference: { bindings: { kv: false } } },
    });
    expect(analysis.bindings).toMatchObject({
      needsKV: false,
      needsAuth: true,
      needsLive: true,
      needsSandbox: true,
    });
    expect(analysis.authEnabled).toBe(true);
    expect(analysis.needsDatabase).toBe(true);
  });

  it('explains explicitly enabled resources without inventing source usage', async () => {
    const analysis = analyzeApplicationSync(await root(), {
      config: {
        inference: {
          bindings: { db: 'CUSTOM_DB', kv: true, storage: true, ai: true, email: true },
        },
      },
    });
    expect(analysis.bindingNames).toEqual({ d1: 'CUSTOM_DB' });
    expect(analysis.bindings).toMatchObject({ needsAI: true, needsEmail: true });
    expect(analysis.reasons).toMatchObject({
      database: ['inference.bindings.db enables a D1 database'],
      kv: ['inference.bindings.kv enables KV'],
      r2: ['inference.bindings.storage enables R2'],
    });
  });
});
