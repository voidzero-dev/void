import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { getPlatformRuntimeDirectory, readPlatformRuntimeManifest } from '@void/platform/installer';
import type { PlatformRuntimeManifest } from '@void/platform/installer';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { createTestPostgres, pgQueryConnection } from '../../../../test/postgres.ts';
import { log } from '../../src/cli/interactive-prompts.ts';
import { parsePlatformArgs } from '../../src/cli/platform-argv.ts';
import { runPlatformLifecycleCommand } from '../../src/cli/platform-lifecycle.ts';
import { createFakeCloudflareAccount } from './fake-cloudflare-account.ts';

const postgres = vi.hoisted(() => ({ database: undefined as PGlite | undefined }));

// The installer's one connection to PostgreSQL. Everything else runs as in the released CLI.
vi.mock('pg', async (importOriginal) => ({
  ...(await importOriginal<typeof import('pg')>()),
  Pool: class {
    on() {}
    async connect() {
      return { ...pgQueryConnection(postgres.database!), on() {}, release() {} };
    }
    query(text: string, values?: Array<unknown>) {
      return pgQueryConnection(postgres.database!).query(text, values);
    }
    async end() {}
  },
}));

type Json = Record<string, unknown>;

const directories: Array<string> = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'void-platform-commands-'));
  directories.push(directory);
  return directory;
}

/** The built runtime with another manifest. */
function runtimeCopy(manifest: PlatformRuntimeManifest): string {
  const directory = temporaryDirectory();
  cpSync(getPlatformRuntimeDirectory(), directory, { recursive: true });
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest));
  return directory;
}

/**
 * Releases, as far as a rollback can tell: the older one has no Workers routes for custom
 * domains and no email policies for single projects, and the newer one lists it as safe to roll
 * back to.
 */
function twoRuntimes() {
  const manifest = readPlatformRuntimeManifest();
  const { customDomainRoutes, projectEmailPolicy, ...olderManifest } = manifest;
  expect({ customDomainRoutes, projectEmailPolicy }).toEqual({
    customDomainRoutes: 1,
    projectEmailPolicy: 1,
  });
  const { schemaDigest } = manifest.database;
  return {
    older: runtimeCopy({ ...olderManifest, platformVersion: '1.0.0' }),
    /** The newer version without email policies for single projects. */
    withoutEmailPolicies: runtimeCopy({
      ...olderManifest,
      customDomainRoutes,
      platformVersion: '2.0.0',
    }),
    newer: runtimeCopy({
      ...manifest,
      platformVersion: '2.0.0',
      database: {
        ...manifest.database,
        rollbackSafeFrom: [{ platformVersion: '1.0.0', schemaDigest }],
      },
    }),
  };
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

  const { older, withoutEmailPolicies, newer } = twoRuntimes();
  await run(
    'install',
    '--name=team',
    '--account=account',
    '--application-domain=apps.example.com',
    '--zone=example.com',
    '--display-name=Team',
    '--control-plane-domain=void.example.com',
    '--runtime',
    newer,
  );
  const router = cloudflare.workerNames().find((name) => name.endsWith('-dispatch'))!;
  const api = cloudflare.workerNames().find((name) => name.endsWith('-api'))!;
  const platformRoutes = cloudflare.routes();
  const customDomains = () =>
    (JSON.parse(String(cloudflare.variable(api, 'PLATFORM_CAPABILITIES'))) as Json).customDomains;
  expect(customDomains()).toBe(false);

  await run('upgrade', 'team', '--custom-domains', '--runtime', newer);
  expect(customDomains()).toBe(true);
  expect(cloudflare.routes()).toEqual(platformRoutes);

  // The API creates this route when a project's domain is verified.
  cloudflare.addRoute('shop.example.test/*', router);
  const withProjectRoute = cloudflare.routes();

  await run('repair', 'team', '--runtime', newer);
  expect(cloudflare.routes()).toEqual(withProjectRoute);

  const warn = vi.spyOn(log, 'warn');
  const routeWarnings = () =>
    warn.mock.calls.map(([text]) => text).filter((text) => text.includes('Workers routes'));
  const rollback = (...args: Array<string>) =>
    run('rollback', 'team', '--runtime', older, '--from-runtime', newer, ...args);
  await rollback('--plan');
  expect(routeWarnings()).toEqual([]);

  // Someone removed a domain, or the hourly job removed one that was never verified.
  const removeDomain = (hostname: string) =>
    postgres.database!.query(
      `INSERT INTO project_cleanup_jobs (target, project_id, kind, payload, next_attempt_at)
       VALUES ($1, 'project', 'custom-domain-route', $2, now())`,
      [`custom-domain-route:${hostname}`, JSON.stringify({ hostname })],
    );
  await removeDomain('old.example.test');
  await removeDomain('older.example.test');
  await rollback('--plan');
  expect(routeWarnings()).toEqual([
    expect.stringMatching(/The older version doesn't delete them\..*--purge-resources/),
  ]);
  expect(cloudflare.variable(api, 'PLATFORM_VERSION')).toBe('2.0.0');

  const emailWarnings = () =>
    warn.mock.calls.map(([text]) => text).filter((text) => text.includes('recipient policy'));
  const setPlatformPolicy = (policy: Json) =>
    postgres.database!.query(
      `INSERT INTO platform_settings (key, value) VALUES ('email.recipientPolicy', $1)
       ON CONFLICT (key) DO UPDATE SET value = $1`,
      [JSON.stringify(policy)],
    );
  await postgres.database.query(`INSERT INTO users (id, login) VALUES ('usr_1', 'owner')`);
  for (const [slug, policy] of Object.entries({
    handbook: { mode: 'domains', domains: ['partner.example', 'corp.example'] },
    newsletter: { mode: 'any', domains: [] },
    wiki: { mode: 'verified', domains: [] },
    'without-own-policy': null,
  })) {
    await postgres.database.query('INSERT INTO projects (id, user_id, slug) VALUES ($1, $2, $1)', [
      slug,
      'usr_1',
    ]);
    await postgres.database.query(
      'INSERT INTO email_project_controls (project_id, recipient_policy) VALUES ($1, $2)',
      [slug, policy && JSON.stringify(policy)],
    );
  }
  // The platform's default policy, `verified`, doesn't let any project email more people.
  await rollback('--plan');
  expect(emailWarnings()).toEqual([]);
  await setPlatformPolicy({ mode: 'domains', domains: ['partner.example'] });
  await rollback('--plan');
  expect(emailWarnings()).toEqual([
    expect.stringContaining(
      "applies the platform's policy, domains (partner.example). These projects can then email more people: wiki.",
    ),
  ]);
  await setPlatformPolicy({ mode: 'any', domains: [] });
  // The other commands that can install an older version.
  for (const command of ['upgrade', 'repair']) {
    warn.mockClear();
    await run(command, 'team', '--runtime', withoutEmailPolicies, '--plan');
    expect(emailWarnings(), command).toEqual([expect.stringContaining('handbook, wiki.')]);
    warn.mockClear();
    await run(command, 'team', '--runtime', newer, '--plan');
    expect(emailWarnings(), command).toEqual([]);
  }
  // The API of a disabled platform refuses to change the policy.
  await run('disable', 'team');
  warn.mockClear();
  await rollback('--plan');
  expect(emailWarnings()).toEqual([
    expect.stringContaining('first enable the platform with `void platform enable`, and then set'),
  ]);
  await run('enable', 'team', '--runtime', newer);
  warn.mockClear();
  await rollback();
  expect(routeWarnings()).toHaveLength(1);
  expect(emailWarnings()).toEqual([
    expect.stringContaining(
      "applies the platform's policy, any. These projects can then email more people: handbook, wiki. To prevent that, first set a stricter policy for the platform with `void platform email policy-set`.",
    ),
  ]);
  expect(cloudflare.variable(api, 'PLATFORM_VERSION')).toBe('1.0.0');
  expect(customDomains()).toBe(true);
  expect(cloudflare.routes()).toEqual(withProjectRoute);

  await expect(run('repair', 'team', '--runtime', older)).rejects.toThrow(
    'this runtime does not create Workers routes for them. Choose a newer runtime. If the platform was rolled back, this ends the rollback.',
  );
  await run('upgrade', 'team', '--runtime', newer);
  expect(cloudflare.variable(api, 'PLATFORM_VERSION')).toBe('2.0.0');
  expect(cloudflare.routes()).toEqual(withProjectRoute);

  await postgres.database.query('DELETE FROM projects');
  // The older version left the route of a domain that was deleted on it. The other routes go to a
  // Worker of the user and to a second Void platform.
  cloudflare.addRoute('blog.example.com/*', 'blog');
  cloudflare.addRoute('shop.example.org/*', 'void-second-dispatch');
  await run('uninstall', 'team', '--purge-resources');
  expect(cloudflare.workerNames()).toEqual([]);
  expect(cloudflare.routes()).toEqual([
    'blog.example.com/* blog',
    'shop.example.org/* void-second-dispatch',
  ]);
}, 120_000);
