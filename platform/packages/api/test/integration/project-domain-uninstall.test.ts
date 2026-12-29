import { readFileSync } from 'node:fs';
import { PLATFORM_DISABLED_KEY, PLATFORM_DISABLED_VALUE } from '@void/platform';
import { sql } from 'drizzle-orm';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';
import {
  readPendingProjectCleanupConnection,
  readPlatformProjectSlugsConnection,
} from '../../../../../packages/void/src/cli/platform-installer-database.ts';
import { assertPlatformProjectsGone } from '../../../../../packages/void/src/cli/platform-teardown.ts';
import type { QueryConnection } from '../../../../../packages/void/src/cli/platform-zero-trust-uninstall.ts';
import { projectCleanupJobs } from '../../src/schema.ts';
import { clearTables, setupEnv, teardownEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import {
  createProjectDomainPlatform,
  removeOnOlderPlatform,
  runHourly,
} from './project-domain-fixture.ts';
import { OWN } from './project-domain-zone.ts';

const GUIDE = readFileSync(
  new URL('../../../../../docs/guide/platform/installation/uninstall.md', import.meta.url),
  'utf8',
);
const ANCHOR = 'unfinished-cleanup';

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(async () => {
  await teardownEnv();
});
beforeEach(async () => {
  await clearTables(env.db);
  for (const key of ['previews', `domain:${OWN}`, PLATFORM_DISABLED_KEY]) {
    await env.ROUTING.delete(key);
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Entry = Readonly<{ id: string; pattern?: string; name?: string; comment?: string }>;

async function cloudflare<Result>(path: string, method = 'GET'): Promise<Result> {
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, { method });
  expect(response.status).toBe(200);
  return (await response.json<{ result: Result }>()).result;
}

/** What `void platform uninstall --purge-resources` checks before it changes anything. */
const uninstallCheck = () => {
  const connection = (env.db as unknown as { $client: QueryConnection }).$client;
  return assertPlatformProjectsGone(
    () => readPlatformProjectSlugsConnection(connection),
    () => readPendingProjectCleanupConnection(connection),
  );
};

/** Do what the guide says, with its own SQL, route patterns, record names and comment. */
async function followGuide(): Promise<void> {
  const [, section] = GUIDE.split(`{#${ANCHOR}}`);
  const steps = section.split('\n### ')[0];
  const [list, remove] = [...steps.matchAll(/```sql\n([^]*?)```/g)].map(([, text]) => text);
  const bullet = (start: string) =>
    [
      ...steps
        .split(start)[1]
        .split('\n')[0]
        .matchAll(/`([^`]+)`/g),
    ].map(([, text]) => text);
  const { rows } = await env.db.execute<{ kind: string; payload: { hostname: string } }>(
    sql.raw(list),
  );
  expect(rows.map(({ kind }) => kind)).toEqual(['project-domain']);
  const { hostname } = rows[0].payload;
  const fill = (text: string) =>
    text.replace('<hostname>', hostname).replace('<installation-id>', 'installation-test');
  const patterns = new Set(bullet('- The Workers routes').map(fill));
  const [comment, ...names] = bullet('- The DNS records').map(fill).reverse();
  const [{ id: zone }] = await cloudflare<ReadonlyArray<Entry>>(`/zones?name=${hostname}`);
  for (const route of await cloudflare<ReadonlyArray<Entry>>(`/zones/${zone}/workers/routes`)) {
    if (patterns.has(route.pattern!)) {
      await cloudflare(`/zones/${zone}/workers/routes/${route.id}`, 'DELETE');
    }
  }
  for (const record of await cloudflare<ReadonlyArray<Entry>>(`/zones/${zone}/dns_records`)) {
    if (names.includes(record.name!) && record.comment === comment) {
      await cloudflare(`/zones/${zone}/dns_records/${record.id}`, 'DELETE');
    }
  }
  await env.db.execute(sql.raw(remove));
}

describe('an uninstall while Cloudflare still has the domain of a deleted project', () => {
  it.each(['Cloudflare refused the deletion', 'an older platform version removed it'] as const)(
    'names steps that work without the platform: %s',
    async (reason) => {
      const fixture = await createProjectDomainPlatform(env, { zeroTrust: false });
      await fixture.deploy(true);
      await fixture.give();
      const theirs = { route: `docs.${OWN}/*`, record: `docs.${OWN}` };
      fixture.zone.routes.push({ id: 'route', pattern: theirs.route, script: 'docs' });
      fixture.zone.records.push({ id: 'record', type: 'A', name: theirs.record });
      if (reason === 'an older platform version removed it') {
        await removeOnOlderPlatform(env, OWN);
        await fixture.deleteProject();
      } else {
        fixture.zone.broken = 500;
        await fixture.deleteProject();
        fixture.zone.broken = undefined;
      }
      expect(fixture.zone.routes).toHaveLength(3);
      expect(fixture.zone.records).toHaveLength(3);

      await expect(uninstallCheck()).rejects.toThrow(`project-domain: 1 job`);
      await expect(uninstallCheck()).rejects.toThrow(`installation/uninstall#${ANCHOR}`);
      await followGuide();

      expect(fixture.zone.routes.map(({ pattern }) => pattern)).toEqual([theirs.route]);
      expect(fixture.zone.records.map(({ name }) => name)).toEqual([theirs.record]);
      await expect(uninstallCheck()).resolves.toBeUndefined();
    },
  );

  it('ends after the disabled platform is enabled, as the error says', async () => {
    const fixture = await createProjectDomainPlatform(env, { zeroTrust: false });
    await fixture.deploy(true);
    await fixture.give();
    await removeOnOlderPlatform(env, OWN);
    await fixture.deleteProject();
    const runLater = async () => {
      await env.db.update(projectCleanupJobs).set({ next_attempt_at: new Date(0).toISOString() });
      // Another isolate, which hasn't read yet whether the platform is disabled.
      await runHourly({ ...fixture.bindings, ROUTING: new Proxy(fixture.bindings.ROUTING, {}) });
    };

    await env.ROUTING.put(PLATFORM_DISABLED_KEY, PLATFORM_DISABLED_VALUE);
    await runLater();
    await expect(uninstallCheck()).rejects.toThrow(
      'A disabled platform does none of this. Turn it on with `void platform enable`.',
    );
    expect(fixture.zone.records).toHaveLength(2);

    await env.ROUTING.delete(PLATFORM_DISABLED_KEY);
    await runLater();
    await expect(uninstallCheck()).resolves.toBeUndefined();
    expect([...fixture.zone.records, ...fixture.zone.routes]).toEqual([]);
  });
});
