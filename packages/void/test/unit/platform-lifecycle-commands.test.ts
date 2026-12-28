import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { getPlatformRuntimeDirectory, readPlatformRuntimeManifest } from '@void/platform/installer';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { createTestPostgres, pgQueryConnection } from '../../../../test/postgres.ts';
import { parsePlatformArgs } from '../../src/cli/platform-argv.ts';
import { runPlatformLifecycleCommand } from '../../src/cli/platform-lifecycle.ts';
import { createFakeCloudflareAccount } from './fake-cloudflare-account.ts';

const postgres = vi.hoisted(() => ({ database: undefined as PGlite | undefined }));

// The installer's one connection to PostgreSQL. Everything else runs as in the released CLI.
vi.mock('pg', () => ({
  Pool: class {
    on() {}
    async connect() {
      return { ...pgQueryConnection(postgres.database!), on() {}, release() {} };
    }
    async end() {}
  },
}));

type Json = Record<string, unknown>;

const RUNTIME = getPlatformRuntimeDirectory();
const directories: Array<string> = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'void-platform-commands-'));
  directories.push(directory);
  return directory;
}

/**
 * The runtime of the last release that doesn't create Workers routes for custom domains, as far as a
 * rollback can tell: its version and manifest.
 */
function olderRuntime(): { directory: string; version: string } {
  const directory = temporaryDirectory();
  cpSync(RUNTIME, directory, { recursive: true });
  const { customDomainRoutes, ...manifest } = readPlatformRuntimeManifest(directory);
  expect(customDomainRoutes).toBe(1);
  const { platformVersion } = [...manifest.database.rollbackSafeFrom]
    .reverse()
    .find(({ schemaDigest }) => schemaDigest === manifest.database.schemaDigest)!;
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify({ ...manifest, platformVersion }));
  return { directory, version: platformVersion };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await postgres.database?.close();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('installs, upgrades, repairs, rolls back and uninstalls a platform with custom domains', async () => {
  postgres.database = await createTestPostgres();
  const cloudflare = createFakeCloudflareAccount();
  vi.stubGlobal('fetch', cloudflare.fetch);
  const secret = randomBytes(32).toString('base64');
  const environment: Record<string, string> = {
    VOID_PLATFORM_REGISTRY_DIR: temporaryDirectory(),
    VOID_PLATFORM_RECOVERY_KEY: secret,
    CLOUDFLARE_API_TOKEN: 'operator-token',
    VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN: 'runtime-token',
    VOID_PLATFORM_DATABASE_URL: 'postgresql://void:password@db.example.test:5432/void',
    VOID_PLATFORM_ADMIN_GITHUB_LOGIN: 'octocat',
    VOID_PLATFORM_ADMIN_GITHUB_ID: '1',
    VOID_PLATFORM_GITHUB_CLIENT_ID: 'client-id',
    VOID_PLATFORM_GITHUB_CLIENT_SECRET: 'client-secret',
    VOID_PLATFORM_R2_ACCESS_KEY_ID: 'r2-key',
    VOID_PLATFORM_R2_SECRET_ACCESS_KEY: 'r2-secret',
    VOID_PLATFORM_JWT_SECRET: secret,
    VOID_PLATFORM_PROJECT_SECRET_KEY: secret,
  };
  for (const [name, value] of Object.entries(environment)) {
    vi.stubEnv(name, value);
  }
  const run = (...args: Array<string>) =>
    runPlatformLifecycleCommand(parsePlatformArgs([...args, '--yes']));

  await run(
    'install',
    '--name=team',
    '--account=account',
    '--application-domain=apps.example.com',
    '--zone=example.com',
    '--display-name=Team',
    '--control-plane-domain=void.example.com',
    '--runtime',
    RUNTIME,
  );
  const router = cloudflare.workerNames().find((name) => name.endsWith('-dispatch'))!;
  const api = cloudflare.workerNames().find((name) => name.endsWith('-api'))!;
  const platformRoutes = cloudflare.routes();
  const customDomains = () =>
    (JSON.parse(String(cloudflare.variable(api, 'PLATFORM_CAPABILITIES'))) as Json).customDomains;
  expect(customDomains()).toBe(false);

  await run('upgrade', 'team', '--custom-domains', '--runtime', RUNTIME);
  expect(customDomains()).toBe(true);
  expect(cloudflare.routes()).toEqual(platformRoutes);

  // The API creates this route when a project's domain is verified.
  cloudflare.addRoute('shop.example.test/*', router);
  const withProjectRoute = cloudflare.routes();

  await run('repair', 'team', '--runtime', RUNTIME);
  expect(cloudflare.routes()).toEqual(withProjectRoute);

  const older = olderRuntime();
  await run('rollback', 'team', '--runtime', older.directory, '--from-runtime', RUNTIME);
  expect(cloudflare.variable(api, 'PLATFORM_VERSION')).toBe(older.version);
  expect(customDomains()).toBe(true);
  expect(cloudflare.routes()).toEqual(withProjectRoute);

  // Only an upgrade continues from the older runtime.
  await expect(run('repair', 'team', '--runtime', older.directory)).rejects.toThrow(
    'this runtime does not create Workers routes',
  );
  await run('upgrade', 'team', '--runtime', RUNTIME);
  expect(cloudflare.variable(api, 'PLATFORM_VERSION')).not.toBe(older.version);
  expect(cloudflare.routes()).toEqual(withProjectRoute);

  // The API deletes this route with its project, which has to happen before an uninstall.
  cloudflare.deleteRoute('shop.example.test/*');
  await run('uninstall', 'team', '--purge-resources');
  expect(cloudflare.workerNames()).toEqual([]);
  expect(cloudflare.routes()).toEqual([]);
}, 120_000);
