import {
  createPlatformDeploymentManifest,
  createPlatformInstallationManifest,
  serializePlatformCapabilities,
} from '@void/platform';
import type { PlatformInstallationManifest } from '@void/platform';
import { sql } from 'drizzle-orm';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vite-plus/test';
import { app, FAST_CRON, scheduled } from '../../src/index.ts';
import { routeAdminToApp } from './admin-browser.ts';
import { clearTables, createTestUser, setupEnv, teardownEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const NPM_URL = 'https://registry.npmjs.org/@void/platform';
const NPM_CLI_URL = 'https://registry.npmjs.org/void';
const HOUR = 60 * 60 * 1000;
const START = Date.parse('2026-12-28T06:00:02.000Z');
const OLD_SCHEMA = 'a'.repeat(64);
const NEW_SCHEMA = 'b'.repeat(64);

let sharedEnv: TestEnv;
let env: TestEnv;
let admin: Awaited<ReturnType<typeof createTestUser>>;
let manifest: PlatformInstallationManifest;
let browser: Browser;

/** The versions on the simulated npm, or the way it fails. */
let npm: Record<string, unknown> | 'offline' | 'error' | 'not-json';
/** Values that differ from a good date in npm's `time`. */
let npmTimes: Record<string, unknown>;
/** The `void` CLI's versions on npm that differ from the platform's. `null` isn't on npm. */
let npmCli: Record<string, object | null> | 'offline';
/** While set, npm waits for it before it answers. */
let npmHeld: Promise<void> | undefined;
let npmRequests: Array<Request>;
/** The settings that were saved when npm got its last request. */
let settingsAtRequest: Array<unknown>;

const note = (title: string, when?: string) => ({ title, description: `About ${title}.`, when });
const upgrade = (fields: Record<string, unknown> = {}) => ({
  voidUpgrade: {
    new: [],
    fixed: [],
    afterwards: [],
    schemaDigest: OLD_SCHEMA,
    upgradesFrom: {},
    ...fields,
  },
});

beforeAll(async () => {
  sharedEnv = await setupEnv();
  await sharedEnv.db.execute(sql`CREATE TABLE __void_platform_installation (
    singleton boolean PRIMARY KEY, installation_id text NOT NULL, ownership_nonce text NOT NULL DEFAULT 'version-owner', lifecycle_manifest jsonb NOT NULL
  )`);
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
  await teardownEnv();
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: START });
  await clearTables(sharedEnv.db);
  admin = await createTestUser(sharedEnv.db, 'version-admin', 'github', undefined, 'free', 'admin');
  const deployment = createPlatformDeploymentManifest({
    application: { baseDomain: 'apps.example.com', zoneName: 'example.com' },
    displayName: 'Example',
    installationSlug: 'example',
  });
  manifest = {
    ...createPlatformInstallationManifest({
      account: { id: 'account', name: 'Account' },
      createdAt: '2026-10-05T00:00:00.000Z',
      deployment,
      id: 'secret-installation',
      ownershipNonce: 'private-owner-nonce-0123456789abcdef',
      platformVersion: '1.21.1',
    }),
    databaseSchemaDigest: OLD_SCHEMA,
    status: 'installed',
  };
  env = {
    ...sharedEnv,
    PLATFORM_CAPABILITIES: serializePlatformCapabilities(deployment.capabilities),
    PLATFORM_INSTALLATION_ID: manifest.id,
    PLATFORM_VERSION: '1.21.1',
  };
  await saveManifest();
  npm = { '1.21.1': {}, '1.22.0': upgrade({ new: [note('Request logs')] }) };
  npmTimes = {};
  npmCli = {};
  npmHeld = undefined;
  npmRequests = [];
  settingsAtRequest = [];
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url === NPM_CLI_URL) {
      expect(Object.fromEntries(request.headers)).toEqual({
        accept: 'application/vnd.npm.install-v1+json',
      });
      if (npmCli === 'offline') {
        throw new TypeError('fetch failed');
      }
      const versions = {
        ...(typeof npm === 'object' ? npm : {}),
        ...npmCli,
      } as Record<string, { deprecated?: unknown } | null>;
      return Response.json({
        versions: Object.fromEntries(
          Object.entries(versions).flatMap(([version, published]) =>
            published ? [[version, { deprecated: published.deprecated }]] : [],
          ),
        ),
      });
    }
    if (request.url !== NPM_URL) {
      return realFetch(input, init);
    }
    const answer = npm;
    const held = npmHeld;
    npmRequests.push(request);
    const saved = await env.db.execute(sql`SELECT key FROM platform_settings`);
    settingsAtRequest = saved.rows.map(({ key }) => key);
    await held;
    if (answer === 'offline') {
      throw new TypeError('fetch failed');
    }
    if (answer === 'error') {
      return new Response('Service unavailable', { status: 503 });
    }
    if (answer === 'not-json') {
      return new Response('<html>Sign in to the network</html>');
    }
    const time = Object.fromEntries(
      Object.keys(answer).map((version) => [version, '2026-12-27T12:39:02.000Z']),
    );
    // npm keeps the time of a version after its removal.
    return Response.json({
      time: { ...time, '1.99.0': '2026-10-05T00:00:00.000Z', ...npmTimes },
      versions: answer,
    });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function saveManifest() {
  await env.db
    .execute(sql`INSERT INTO __void_platform_installation (singleton, installation_id, lifecycle_manifest) VALUES
    (true, ${manifest.id}, ${JSON.stringify(manifest)}::jsonb)
    ON CONFLICT (singleton) DO UPDATE SET lifecycle_manifest = excluded.lifecycle_manifest`);
}

function runCron(cron = '0 * * * *', bindings: Partial<TestEnv> = {}) {
  return scheduled(
    { cron, scheduledTime: Date.now() } as ScheduledController,
    { ...env, ...bindings } as unknown as Parameters<typeof scheduled>[1],
    { waitUntil: () => {} } as unknown as ExecutionContext,
  );
}

async function requestAdmin(path: string, body?: string) {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      headers: {
        Cookie: `admin_token=${admin.adminJwt}`,
        Origin: 'http://localhost',
        ...(body === undefined ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' }),
      },
      ...(body === undefined ? {} : { method: 'POST', body }),
      redirect: 'manual',
    }),
    env,
  );
}

const readPage = async (path: string) => (await requestAdmin(path)).text();
/** The page without tags, as someone reads it. */
const readText = async (path: string) =>
  (await readPage(path))
    .replaceAll(/<script[\s\S]*?<\/script>|<!--.*?-->|<wbr\/?>/g, '')
    .replaceAll(/<[^>]+>/g, ' ')
    .replaceAll(/\s+/g, ' ');

it('asks npm once a day from the hourly job, without saying which platform asks', async () => {
  await runCron(FAST_CRON);
  expect(npmRequests).toHaveLength(0);
  for (let hour = 0; hour < 49; hour++) {
    // The job starts up to a few seconds early or late.
    vi.setSystemTime(START + hour * HOUR + (hour % 2 === 0 ? 0 : -1500));
    await runCron();
  }
  expect(npmRequests).toHaveLength(3);
  const [request] = npmRequests;
  expect(request.method).toBe('GET');
  expect(request.body).toBeNull();
  expect(Object.fromEntries(request.headers)).toEqual({ accept: 'application/json' });
});

it('never asks npm from Void Cloud, and shows no notice there', async () => {
  await runCron('0 * * * *', { PLATFORM_INSTALLATION_ID: undefined });
  expect(npmRequests).toHaveLength(0);
  await runCron();
  expect(await readText('/admin/')).toContain('Void 1.22.0 is out');
  env = { ...env, PLATFORM_INSTALLATION_ID: undefined };
  expect(await readText('/admin/')).not.toContain('is out');
  expect(await readText('/admin/status')).not.toContain('Check now');
  expect((await requestAdmin('/admin/status/upgrade')).headers.get('Location')).toBe(
    '/admin/status',
  );
  await requestAdmin('/admin/status/check-version', '');
  expect(npmRequests).toHaveLength(1);
});

it.each(['offline', 'error', 'not-json'] as const)(
  'keeps the last answer when npm is %s, and waits a day to ask again',
  async (failure) => {
    npm = failure;
    await runCron();
    expect(await readText('/admin/status')).toMatch(
      /Checked npm not yet npm didn’t answer today, 06:00 UTC/,
    );
    expect(await readText('/admin/status')).not.toContain('Up to date');

    npm = { '1.22.0': upgrade() };
    vi.setSystemTime(START + HOUR);
    await runCron();
    expect(npmRequests).toHaveLength(1);
    vi.setSystemTime(START + 24 * HOUR);
    await runCron();
    npm = failure;
    vi.setSystemTime(START + 48 * HOUR);
    await runCron();
    expect(npmRequests).toHaveLength(3);
    const status = await readText('/admin/status');
    expect(status).toContain('Void 1.22.0 is out');
    expect(status).toMatch(/Checked npm yesterday, 06:00 UTC npm didn’t answer today, 06:00 UTC/);
  },
);

it.each<{ name: string; version: unknown; time?: unknown; offered?: string }>([
  { name: 'has no date', version: upgrade(), time: undefined },
  { name: 'has a number as its date', version: upgrade(), time: 1_798_000_000 },
  { name: 'has text that is no date', version: upgrade(), time: 'soon' },
  { name: 'is null', version: null },
  {
    name: 'has a note that PostgreSQL can’t save',
    version: upgrade({ new: [note('Logs\0')] }),
    offered: '1.23.0',
  },
  {
    name: 'has an unreadable note and needs a step in between',
    version: upgrade({ new: [note('')], schemaDigest: NEW_SCHEMA }),
  },
  {
    name: 'has half a character in a note',
    version: upgrade({ new: [note('Logs \uD83D')] }),
    offered: '1.23.0',
  },
])('reads the other versions when one $name', async ({ version, offered = '1.22.0', ...bad }) => {
  npm = { '1.22.0': upgrade({ new: [note('Request logs')] }), '1.23.0': version };
  npmTimes = 'time' in bad ? { '1.23.0': bad.time } : {};
  for (let hour = 0; hour < 3; hour++) {
    vi.setSystemTime(START + hour * HOUR);
    await runCron();
  }
  expect(npmRequests).toHaveLength(1);
  expect(await readText('/admin/')).toContain(`Void ${offered} is out Published yesterday.`);
  expect(await readText('/admin/status')).not.toContain('npm didn’t answer');
  expect(await readText('/admin/status/upgrade')).toContain('Request logs About Request logs.');
});

it('keeps the answer that Check now got while the hourly job waited for npm in vain', async () => {
  let release = () => {};
  npmHeld = new Promise((resolve) => {
    release = resolve;
  });
  const goodNpm = npm;
  npm = 'offline';
  const job = runCron();
  await expect.poll(() => npmRequests.length).toBe(1);
  npmHeld = undefined;
  npm = goodNpm;
  vi.setSystemTime(START + 3000);
  await requestAdmin('/admin/status/check-version', '');
  release();
  await job;
  expect(npmRequests).toHaveLength(2);
  expect(await readText('/admin/')).toContain('Void 1.22.0 is out');
  expect(await readText('/admin/status')).not.toContain('npm didn’t answer');
});

it('keeps the newer answer when an older request gets its answer later', async () => {
  let release = () => {};
  npmHeld = new Promise((resolve) => {
    release = resolve;
  });
  const job = runCron();
  await expect.poll(() => npmRequests.length).toBe(1);
  npmHeld = undefined;
  npm = { '1.22.0': { ...upgrade(), deprecated: 'Use 1.22.1' }, '1.22.1': upgrade() };
  vi.setSystemTime(START + 2 * 60 * 1000);
  await requestAdmin('/admin/status/check-version', '');
  release();
  await job;
  expect(npmRequests).toHaveLength(2);
  expect(await readText('/admin/')).toContain('Void 1.22.1 is out');
  expect(await readText('/admin/status')).toContain('Checked npm today, 06:02 UTC');
});

it('uses a late answer when the request after it got none', async () => {
  let release = () => {};
  npmHeld = new Promise((resolve) => {
    release = resolve;
  });
  const job = runCron();
  await expect.poll(() => npmRequests.length).toBe(1);
  npmHeld = undefined;
  npm = 'offline';
  vi.setSystemTime(START + 2 * 60 * 1000);
  await requestAdmin('/admin/status/check-version', '');
  release();
  await job;
  expect(await readText('/admin/')).toContain('Void 1.22.0 is out');
  expect(await readText('/admin/status')).toMatch(
    /Checked npm today, 06:00 UTC npm didn’t answer today, 06:02 UTC/,
  );
});

it('offers a version only when its CLI is on npm too', async () => {
  npm = { '1.22.0': upgrade(), '1.23.0': upgrade(), '1.24.0': upgrade() };
  npmCli = { '1.23.0': null, '1.24.0': { deprecated: true } };
  await runCron();
  expect(await readText('/admin/')).toContain('Void 1.22.0 is out');
  expect(await readText('/admin/status/upgrade')).not.toContain('is out too');

  npmCli = { '1.22.0': null, '1.23.0': null, '1.24.0': null };
  vi.setSystemTime(START + HOUR);
  await requestAdmin('/admin/status/check-version', '');
  expect(await readText('/admin/')).not.toContain('is out');

  npmCli = 'offline';
  vi.setSystemTime(START + 2 * HOUR);
  await requestAdmin('/admin/status/check-version', '');
  expect(await readText('/admin/status')).toContain('npm didn’t answer today, 08:00 UTC');
});

it('asks npm after the rest of the hourly job', async () => {
  await runCron();
  expect(npmRequests).toHaveLength(1);
  expect(settingsAtRequest).toContain('usage_rollover');
});

it('shows the rest of the status when the version can’t be read', async () => {
  await env.db.execute(sql`ALTER TABLE platform_settings RENAME TO hidden_settings`);
  try {
    const response = await requestAdmin('/admin/status');
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('Traffic enabled');
  } finally {
    await env.db.execute(sql`ALTER TABLE hidden_settings RENAME TO platform_settings`);
  }
});

it('stops the daily request when an administrator turns it off, and still checks on request', async () => {
  const response = await requestAdmin('/admin/status/daily-version-check', 'daily=off');
  expect(response.status).toBe(303);
  await runCron();
  expect(npmRequests).toHaveLength(0);
  expect((await requestAdmin('/admin/status/check-version', '')).status).toBe(303);
  expect(npmRequests).toHaveLength(1);
  expect(await readText('/admin/status')).toContain('Void 1.22.0 is out');
  await requestAdmin('/admin/status/daily-version-check', 'daily=on');
  vi.setSystemTime(START + 24 * HOUR);
  await runCron();
  expect(npmRequests).toHaveLength(2);
  const events = await env.db.execute(
    sql`SELECT action, target, status FROM operator_events ORDER BY created_at`,
  );
  expect(events.rows).toEqual([
    {
      action: 'system/daily-version-check',
      target: '{"installation":"platform","on":false}',
      status: 'success',
    },
    {
      action: 'system/daily-version-check',
      target: '{"installation":"platform","on":true}',
      status: 'success',
    },
  ]);
});

it.each<{
  name: string;
  versions: Record<string, unknown>;
  runs?: string;
  offered: string | null;
  text?: string;
}>([
  {
    name: 'the newest one with the same database schema',
    versions: { '1.22.0': upgrade(), '1.23.0': upgrade(), '1.9.0': upgrade() },
    offered: '1.23.0',
    text: 'Does the database change? No The database already has the tables that 1.23.0 uses.',
  },
  {
    name: 'one with a new schema that lists this version',
    versions: {
      '1.22.0': upgrade({ schemaDigest: NEW_SCHEMA, upgradesFrom: { [OLD_SCHEMA]: ['1.21.1'] } }),
    },
    offered: '1.22.0',
    text: 'Does the database change? Yes',
  },
  {
    name: 'the newest one in between when the newest needs a step',
    versions: {
      '1.22.0': upgrade({ schemaDigest: NEW_SCHEMA, upgradesFrom: { [OLD_SCHEMA]: ['1.21.1'] } }),
      '2.0.0': upgrade({
        schemaDigest: 'c'.repeat(64),
        upgradesFrom: { [NEW_SCHEMA]: ['1.22.0'] },
      }),
    },
    offered: '1.22.0',
    text: '2.0.0 is out too. 1.21.1 can’t upgrade to it directly, so upgrade to 1.22.0 first.',
  },
  {
    name: 'the newest one without a command when no version follows directly',
    versions: { '2.0.0': upgrade({ schemaDigest: NEW_SCHEMA }) },
    offered: '2.0.0',
    text: '1.21.1 can’t upgrade directly to 2.0.0',
  },
  {
    name: 'one that was published without notes',
    versions: { '1.22.0': {} },
    offered: '1.22.0',
    text: 'No list of changes for 1.22.0',
  },
  {
    name: 'one with a field from a later format',
    versions: { '1.22.0': { voidUpgrade: { changes: 'unknown' } } },
    offered: '1.22.0',
    text: 'No list of changes for 1.22.0',
  },
  { name: 'no prerelease', versions: { '1.22.0-beta.1': upgrade() }, offered: null },
  {
    name: 'no version that npm marks as deprecated',
    versions: { '1.22.0': upgrade(), '1.22.1': { ...upgrade(), deprecated: 'Broken' } },
    offered: '1.22.0',
  },
  {
    name: 'the stable version to a platform on its prerelease',
    versions: { latest: upgrade(), '1.22.0': upgrade() },
    runs: '1.22.0-beta.1',
    offered: '1.22.0',
  },
  {
    name: 'nothing to an own build of the newest version',
    versions: { '1.21.1': upgrade() },
    runs: '1.21.1+acme-3',
    offered: null,
  },
  {
    name: 'the next version to an own build',
    versions: { '1.21.1': upgrade(), '1.22.0': upgrade() },
    runs: '1.21.1+acme-3',
    offered: '1.22.0',
  },
  {
    name: 'the stable version to an own build of its prerelease',
    versions: { '1.22.0': upgrade() },
    runs: '1.22.0-beta.1+acme',
    offered: '1.22.0',
  },
  {
    name: 'nothing to a platform newer than npm',
    versions: { '1.22.0': upgrade() },
    runs: '1.23.0',
    offered: null,
  },
])('offers $name', async ({ versions, runs, offered, text }) => {
  npm = versions;
  env = { ...env, PLATFORM_VERSION: runs ?? '1.21.1' };
  await runCron();
  const dashboard = await readText('/admin/');
  if (offered === null) {
    expect(dashboard).not.toContain('is out');
    expect(await readText('/admin/status')).toContain(`${env.PLATFORM_VERSION} Up to date`);
    expect((await requestAdmin('/admin/status/upgrade')).status).toBe(302);
    return;
  }
  expect(dashboard).toContain(`Void ${offered} is out`);
  const page = await readText('/admin/status/upgrade');
  if (text) {
    expect(page).toContain(text);
  }
  const direct = !text?.includes('can’t upgrade directly to');
  expect(page.includes(`npx void@${offered} platform upgrade ${manifest.id}`)).toBe(direct);
  if (!direct) {
    expect(page).not.toContain('Does the database change?');
  }
});

it('lists the changes of every version in between, without those of features that are off', async () => {
  npm = {
    '1.22.0': upgrade({
      new: [note('Sandbox logs', 'sandbox'), note('Request logs')],
      afterwards: [note('deploy again', 'quantum')],
    }),
    '1.22.1': { ...upgrade({ fixed: [note('lost mail')] }), deprecated: 'Use 1.23.0' },
    '1.23.0': upgrade({ fixed: [note('<b>slow</b> pages')] }),
  };
  await runCron();
  const page = await readPage('/admin/status/upgrade');
  expect(page).not.toContain('<b>slow</b>');
  const text = await readText('/admin/status/upgrade');
  expect(text).toMatch(
    /4 changes Request logs About Request logs\. 1\.22\.0 Fixed: &lt;b&gt;slow&lt;\/b&gt; pages .*1\.23\.0 Fixed: lost mail .*1\.22\.1 Afterwards: deploy again .*1\.22\.0/,
  );
  expect(text).not.toContain('Sandbox logs');
});

// The CLI records `custom` for both, so the page can't know which one it is.
it('has a command for a rollback and one for an own build when --runtime was used', async () => {
  const plain = 'npx void@1.22.0 platform upgrade secret-installation';
  const ownBuild = 'If 1.21.1 is your own build, a published version would replace it.';
  const rolledBack = async (databaseSchemaDigest: string, versions: Record<string, unknown>) => {
    manifest = {
      ...manifest,
      databaseSchemaDigest,
      runtime: { manifestSha256: 'd'.repeat(64), source: 'custom', sourceRevision: null },
    };
    await saveManifest();
    npm = versions;
    await requestAdmin('/admin/status/check-version', '');
    return readText('/admin/status/upgrade');
  };
  const next = upgrade({ schemaDigest: NEW_SCHEMA, upgradesFrom: { [OLD_SCHEMA]: ['1.21.1'] } });
  const later = upgrade({
    schemaDigest: 'c'.repeat(64),
    upgradesFrom: { [NEW_SCHEMA]: ['1.22.0'] },
  });

  // A rollback from 1.22.0 leaves its tables in the database.
  const page = await rolledBack(NEW_SCHEMA, { '1.22.0': next });
  expect(page).toContain(
    '1.21.1 was installed with --runtime, by a rollback or from your own build.',
  );
  expect(page).toContain(
    'After a rollback to a published version, run this on the computer that has the platform’s installation records.',
  );
  expect(page.split(plain)).toHaveLength(3);
  expect(page.split(`${plain} --runtime packages/platform/dist/runtime`)).toHaveLength(2);
  expect(page).toContain(`${ownBuild} Build 1.22.0 with your changes, then run this.`);
  expect(page).toContain(
    'Does the database change? No For the command without --runtime, the database already has the tables that 1.22.0 uses.',
  );

  // The CLI also refuses 2.0.0 here, because it lists 1.22.0 and not 1.21.1.
  expect(await rolledBack(NEW_SCHEMA, { '1.22.0': next, '2.0.0': later })).toContain(
    '2.0.0 is out too. 1.21.1 can’t upgrade to it directly, so upgrade to 1.22.0 first.',
  );

  expect(await rolledBack(OLD_SCHEMA, { '1.22.0': next })).toContain(
    'Does the database change? Yes The command without --runtime updates the platform’s own tables.',
  );

  const blocked = await rolledBack(NEW_SCHEMA, { '2.0.0': later });
  expect(blocked).toContain('1.21.1 can’t upgrade directly to 2.0.0');
  // The CLI also refuses an own build of 2.0.0 until its compatibility list has 1.21.1.
  expect(blocked).toContain(
    'If 1.21.1 is your own build, first check that it works with the database tables of 2.0.0. Then add 1.21.1 to the compatibility list of your 2.0.0 build.',
  );
  expect(blocked).not.toContain('npx void@');
  expect(blocked).not.toContain('Does the database change?');
});

it('forgets the answer that another version got, after an upgrade or a rollback', async () => {
  npm = { '1.22.0': upgrade(), '1.23.0': upgrade() };
  await runCron();
  vi.setSystemTime(START + HOUR);
  env = { ...env, PLATFORM_VERSION: '1.23.0' };
  expect(await readText('/admin/')).not.toContain('is out');
  await runCron();
  expect(await readText('/admin/status')).toContain('1.23.0 Up to date');
  vi.setSystemTime(START + 2 * HOUR);
  env = { ...env, PLATFORM_VERSION: '1.22.0' };
  expect(await readText('/admin/status')).not.toContain('Up to date');
  await runCron();
  expect(await readText('/admin/')).toContain('Void 1.23.0 is out');
  expect(npmRequests).toHaveLength(3);
});

it('shows the notice to administrators only, and not while the platform is paused', async () => {
  await runCron();
  const member = await createTestUser(env.db, 'version-member');
  admin = { ...admin, adminJwt: member.adminJwt };
  for (const [path, body] of [
    ['/admin/status/upgrade'],
    ['/admin/status/check-version', ''],
    ['/admin/status/daily-version-check', 'daily=off'],
  ]) {
    const response = await requestAdmin(path, body);
    expect(response.headers.get('Location')).toBe('/admin/login');
  }
  expect(npmRequests).toHaveLength(1);

  admin = await createTestUser(env.db, 'second-admin', 'github', undefined, 'free', 'admin');
  env = { ...env, PLATFORM_TRAFFIC_STATE: 'staging' } as TestEnv;
  const status = await readText('/admin/status');
  expect(status).not.toContain('is out');
  expect(status).not.toContain('Check now');
  expect((await requestAdmin('/admin/status/check-version', '')).status).toBe(503);
});

it('follows an upgrade on an open status page, from the old version to the new one', async () => {
  npm = { '1.22.0': upgrade(), '1.23.0': upgrade() };
  env = { ...env, PLATFORM_VERSION: '1.22.0' };
  await runCron();
  vi.setSystemTime(START + HOUR);
  env = { ...env, PLATFORM_VERSION: '1.21.1' };
  const context = await browser.newContext();
  try {
    await context.addCookies([
      { name: 'admin_token', value: admin.adminJwt, url: 'http://localhost' },
    ]);
    const page = await context.newPage();
    await routeAdminToApp(page, () => env);
    const refresh = page.getByRole('button', { name: 'Refresh status' });
    const version = page.locator('.void-platform-status-heading .void-versions strong');
    const check = page.getByRole('button', { name: 'Check now' });
    await requestAdmin('/admin/status/check-version', '');
    await page.goto('http://localhost/admin/status');
    await page.getByText('This platform runs 1.21.1.').waitFor();
    expect(await version.textContent()).toBe('1.21.1');

    const running = env;
    const maintenance = { ...env, PLATFORM_TRAFFIC_STATE: 'staging' } as TestEnv;
    env = maintenance;
    await refresh.click();
    await check.waitFor({ state: 'detached' });
    expect(await page.getByText('is out').count()).toBe(0);
    // The arrow in the navigation comes with the page's own data.
    await page.getByRole('link', { name: /is out/ }).waitFor({ state: 'detached' });

    const upgraded: TestEnv = { ...running, PLATFORM_VERSION: '1.22.0' };
    env = upgraded;
    await refresh.click();
    await check.waitFor();
    expect(await version.textContent()).toBe('1.22.0');

    // The page was opened during maintenance.
    env = maintenance;
    await page.goto('http://localhost/admin/status');
    await page.getByText('This page is read-only during maintenance.').waitFor();
    env = upgraded;
    await requestAdmin('/admin/status/check-version', '');
    await refresh.click();
    await page.getByText('Void 1.23.0 is out', { exact: true }).waitFor();
    expect(await version.textContent()).toBe('1.22.0');
  } finally {
    await context.close();
  }
}, 30_000);

/** `/admin/status.json` has the first two fields, and the page's own data the others. */
type StatusAnswer = {
  platformVersion?: string | null;
  checkpoint: { operation: Record<string, string> | null };
  props: { version?: { platformVersion: string } | null };
  shared: { newVersion?: object };
};
type ChangeAnswer = (path: string, body: StatusAnswer) => void;

/**
 * An open status page of a 1.21.1 platform. `answer` changes what the platform under it sends as
 * JSON, and `refreshes` has the version in each answer to the page's own request for its data.
 */
async function openStatusPage(
  run: (tab: {
    page: Page;
    refreshes: Array<string | null>;
    /** The next poll of the page, 5 seconds after the last one. */
    poll(): Promise<void>;
    /** Click **Refresh status**. */
    refresh(): Promise<void>;
    answer(change: ChangeAnswer): void;
    /** Hold back the page's own data until the returned function runs. */
    holdRefresh(): () => void;
  }) => Promise<void>,
) {
  const context = await browser.newContext();
  let change: ChangeAnswer = () => {};
  let held = Promise.resolve();
  const refreshes: Array<string | null> = [];
  try {
    await context.addCookies([
      { name: 'admin_token', value: admin.adminJwt, url: 'http://localhost' },
    ]);
    const page = await context.newPage();
    await page.clock.install();
    await routeAdminToApp(page, () => env);
    await page.goto('http://localhost/admin/status');
    await page.getByRole('button', { name: 'Check now' }).waitFor();
    await page.route('**/admin/status*', async (route) => {
      const url = route.request().url();
      const response = await app.fetch(
        new Request(url, { headers: await route.request().allHeaders() }),
        env,
      );
      const body = await response.json<StatusAnswer>();
      const path = new URL(url).pathname;
      change(path, body);
      if (path === '/admin/status') {
        refreshes.push(body.props.version?.platformVersion ?? null);
        await held;
      }
      await route.fulfill({ json: body, headers: Object.fromEntries(response.headers) });
    });
    const pollAfter = async (start: () => Promise<void>) => {
      const answered = page.waitForResponse('**/admin/status.json');
      await start();
      await (await answered).finished();
      // Long enough for several requests of a page that keeps asking.
      await page.waitForTimeout(500);
    };
    await run({
      page,
      refreshes,
      answer: (next) => {
        change = next;
      },
      holdRefresh() {
        let answerNow!: () => void;
        held = new Promise((resolve) => {
          answerNow = resolve;
        });
        return answerNow;
      },
      poll: () => pollAfter(() => page.clock.fastForward(5000)),
      refresh: () => pollAfter(() => page.getByRole('button', { name: 'Refresh status' }).click()),
    });
  } finally {
    await context.close();
  }
}

it('loads an open status page once after a rollback to a release without version checks', async () => {
  await openStatusPage(async ({ page, refreshes, poll, answer }) => {
    answer((path, body) => {
      if (path === '/admin/status.json') {
        delete body.platformVersion;
      } else {
        delete body.props.version;
        delete body.shared.newVersion;
      }
    });
    await poll();
    await poll();
    await poll();
    expect(refreshes).toEqual([null]);
    expect(await page.getByText('Traffic enabled', { exact: true }).first().isVisible()).toBe(true);
    expect(await page.getByRole('button', { name: 'Check now' }).count()).toBe(0);
  });
}, 30_000);

it('loads an open status page once when maintenance starts and once when it ends', async () => {
  await openStatusPage(async ({ page, refreshes, poll }) => {
    const running = env;
    env = { ...env, PLATFORM_TRAFFIC_STATE: 'staging' } as TestEnv;
    await poll();
    await poll();
    expect(refreshes).toEqual([null]);
    env = running;
    await poll();
    await poll();
    expect(refreshes).toEqual([null, '1.21.1']);
    expect(await page.getByRole('button', { name: 'Check now' }).count()).toBe(1);
  });
}, 30_000);

it('loads an open status page again when the first answer after an upgrade is from before it', async () => {
  await openStatusPage(async ({ page, refreshes, poll, answer }) => {
    const running = env;
    const maintenance = { ...env, PLATFORM_TRAFFIC_STATE: 'staging' } as TestEnv;
    env = maintenance;
    await poll();
    // Cloudflare rolls the new Worker out, and one that is still paused answers in between.
    env = running;
    answer((path, body) => {
      if (path === '/admin/status') {
        body.props.version = null;
      }
    });
    await poll();
    expect(refreshes).toEqual([null, null]);
    expect(await page.getByText('This page is read-only during maintenance.').count()).toBe(1);

    answer(() => {});
    await poll();
    await poll();
    expect(refreshes).toEqual([null, null, '1.21.1']);
    expect(await page.getByRole('button', { name: 'Check now' }).count()).toBe(1);
  });
}, 30_000);

it('loads the data of an open status page with Refresh status', async () => {
  await openStatusPage(async ({ page, refreshes, refresh }) => {
    npm = { '1.22.0': upgrade() };
    await requestAdmin('/admin/status/check-version', '');
    await refresh();
    expect(refreshes).toEqual(['1.21.1']);
    await page.getByText('Void 1.22.0 is out', { exact: true }).waitFor();
  });
}, 30_000);

it('keeps an open status page on screen while its data loads', async () => {
  await openStatusPage(async ({ page, refreshes, refresh, holdRefresh }) => {
    const answerNow = holdRefresh();
    await refresh();
    expect(refreshes).toEqual(['1.21.1']);
    expect(await page.getByText('Traffic enabled', { exact: true }).first().isVisible()).toBe(true);
    expect(await page.getByText('Loading platform status…').count()).toBe(0);
    answerNow();
  });
}, 30_000);

/** Hold back the requests for `url` until the returned function runs. */
async function holdRequests(page: Page, url: string): Promise<() => void> {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  await page.route(url, async (route) => {
    await opened;
    await route.fallback();
  });
  return open;
}

it('lets an administrator open another page while the version changes', async () => {
  await openStatusPage(async ({ page, refreshes, poll }) => {
    // The page also polls when it opens. Hold only the next one.
    await poll();
    const answerPoll = await holdRequests(page, '**/admin/status.json');
    const answerNavigation = await holdRequests(page, '**/admin/connected-apps');
    const cancelled: Array<string> = [];
    page.on('requestfailed', (request) => cancelled.push(new URL(request.url()).pathname));

    const polled = page.waitForRequest('**/admin/status.json');
    await page.clock.fastForward(5000);
    await polled;
    env = { ...env, PLATFORM_VERSION: '1.22.0' };
    // Without a frame, the status page stays on screen, as it does right after the click.
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    const requested = page.waitForRequest('**/admin/connected-apps');
    await page.getByRole('link', { name: 'Connected apps' }).click();
    await requested;
    const answered = page.waitForResponse('**/admin/status.json');
    answerPoll();
    await (await answered).finished();
    await page.waitForTimeout(500);
    expect(cancelled).not.toContain('/admin/connected-apps');

    answerNavigation();
    await page.clock.resume();
    await page.getByRole('heading', { name: 'Connected apps', exact: true }).waitFor();
    expect(new URL(page.url()).pathname).toBe('/admin/connected-apps');
    expect(refreshes).toEqual([]);
  });
}, 30_000);

it('loads an open status page again only if the load before it got an older version', async () => {
  await openStatusPage(async ({ page, refreshes, poll, holdRefresh }) => {
    const running = env;
    const maintenance = { ...env, PLATFORM_TRAFFIC_STATE: 'staging' } as TestEnv;
    const check = page.getByRole('button', { name: 'Check now' });
    env = maintenance;
    const answerNow = holdRefresh();
    await poll();
    env = running;
    await poll();
    expect(refreshes).toEqual([null]);
    answerNow();
    await expect.poll(() => refreshes).toEqual([null, '1.21.1']);
    await check.waitFor();

    // This load reaches the platform only after the next change.
    const send = await holdRequests(page, '**/admin/status');
    env = maintenance;
    await poll();
    env = { ...running, PLATFORM_VERSION: '1.22.0' };
    await poll();
    send();
    await page.locator('.void-versions strong', { hasText: '1.22.0' }).first().waitFor();
    await page.waitForTimeout(500);
    expect(refreshes).toEqual([null, '1.21.1', '1.22.0']);
  });
}, 30_000);

it('stops loading an open status page whose data keeps disagreeing with the live status', async () => {
  await openStatusPage(async ({ page, refreshes, poll, answer }) => {
    answer((path, body) => {
      if (path === '/admin/status.json') {
        body.platformVersion = '1.22.0';
      }
    });
    for (let count = 0; count < 7; count++) {
      await poll();
    }
    expect(refreshes).toEqual(Array(4).fill('1.21.1'));
    // 1.21.1 doesn't run anymore, and what the page knows is about 1.21.1.
    expect(await page.locator('.void-platform-status-heading .void-versions').count()).toBe(0);
    expect(await page.getByRole('button', { name: 'Check now' }).count()).toBe(0);
  });
}, 30_000);

it('names an operation of a newer release on an open status page', async () => {
  await openStatusPage(async ({ page, poll, answer }) => {
    answer((path, body) => {
      if (path === '/admin/status.json') {
        const at = '2026-12-28T06:00:00.000Z';
        body.checkpoint.operation = {
          id: 'operation',
          action: 'move',
          fromVersion: '1.21.1',
          toVersion: '1.99.0',
          phase: 'copying',
          startedAt: at,
          updatedAt: at,
        };
      }
    });
    await poll();
    const summary = page.getByRole('list', { name: 'Installation and traffic' });
    expect(await summary.getByRole('listitem').first().innerText()).toBe(
      'Operation\nOperation in progress',
    );
    expect(await page.locator('#platform-operation-heading').innerText()).toBe('Operation');
  });
}, 30_000);

it('says when it can’t compare the version of an own build with npm', async () => {
  env = { ...env, PLATFORM_VERSION: 'acme-main' };
  await runCron();
  await requestAdmin('/admin/status/check-version', '');
  expect(npmRequests).toHaveLength(0);
  const status = await readText('/admin/status');
  expect(status).toContain(
    'acme-main Void can’t tell if npm has a newer version, because acme-main isn’t a version number like 1.21.1.',
  );
  expect(status).not.toContain('Up to date');
  expect(status).not.toContain('Check now');
  expect(status).not.toContain('Look for new versions every day');
  expect(await readText('/admin/')).not.toContain('is out');
  expect((await requestAdmin('/admin/status/upgrade')).headers.get('Location')).toBe(
    '/admin/status',
  );
  // A build that has a version number is compared, whatever follows the number.
  env = { ...env, PLATFORM_VERSION: '1.21.1+acme.3' };
  await runCron();
  expect(await readText('/admin/status')).toContain('Void 1.22.0 is out');
});

/** The name of the control that has the focus. Runs in the browser. */
const focused = () => {
  const control = document.activeElement as HTMLButtonElement | HTMLInputElement | null;
  return control?.labels?.[0]?.textContent || control?.textContent;
};

it.each([390, 1440])(
  'leads from the dashboard to the command in a browser at %ipx',
  async (width) => {
    npm = {
      '1.22.0': upgrade({
        new: [note('Request <i>logs</i>')],
        fixed: [note('missing request logs'), note('x'.repeat(300))],
        afterwards: [note('Sandboxes log after a later deploy')],
      }),
    };
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    try {
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
        origin: 'http://localhost',
      });
      await context.clock.setFixedTime(START);
      await context.addCookies([
        { name: 'admin_token', value: admin.adminJwt, url: 'http://localhost' },
      ]);
      const errors: Array<string> = [];
      const page = await context.newPage();
      page.on('pageerror', (error) => errors.push(error.message));
      const { redirects } = await routeAdminToApp(page, () => env);

      await page.goto('http://localhost/admin/status');
      await page.getByText('not yet').waitFor();
      await page.getByRole('button', { name: 'Check now' }).click();
      await expect.poll(() => redirects).toEqual(['303 /admin/status#check-version']);
      expect(npmRequests).toHaveLength(1);
      await page.goto('http://localhost/admin/status#check-version');
      await expect.poll(() => page.evaluate(focused)).toBe('Check now');

      await page.goto('http://localhost/admin/');
      await page.getByText('Published yesterday. This platform runs 1.21.1.').waitFor();
      await page.getByRole('link', { name: 'See what changes' }).click();
      await page.waitForURL('**/admin/status/upgrade');
      await page.getByRole('heading', { name: '1.21.1 to 1.22.0' }).waitFor();
      expect(await page.getByText('Request <i>logs</i>', { exact: true }).count()).toBe(1);
      await page.getByRole('button', { name: 'Copy' }).click();
      await page.getByRole('button', { name: 'Copied!' }).waitFor();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        'npx void@1.22.0 platform upgrade secret-installation',
      );
      if (width > 900) {
        const link = page.getByRole('link', { name: 'Platform status, Void 1.22.0 is out' });
        await link.waitFor();
        await page.getByRole('button', { name: 'Collapse sidebar' }).click();
        expect(await link.locator('.void-new-version-mark').isVisible()).toBe(true);
      }
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);

      await page.goto('http://localhost/admin/status');
      await page.getByRole('switch', { name: 'Look for new versions every day' }).click();
      await expect.poll(() => redirects.length).toBe(2);
      expect(redirects[1]).toBe('303 /admin/status#daily-version-check');
      await page.goto('http://localhost/admin/status#daily-version-check');
      await expect.poll(() => page.evaluate(focused)).toBe('Look for new versions every day');
      expect(
        await page.getByRole('switch', { name: 'Look for new versions every day' }).isChecked(),
      ).toBe(false);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  },
  30_000,
);
