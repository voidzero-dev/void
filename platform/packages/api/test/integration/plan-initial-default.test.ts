import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createDefaultPlanCatalog } from '@void/platform/plans';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import type { DbOrTx } from '../../src/db.ts';
import { createUserForPlatform } from '../../src/db.ts';
import { initialPlanDefaultFor, PLAN_CATALOG_SETTING, readPlanCatalog } from '../../src/plans.ts';
import { getPlatformSetting, setPlatformSetting } from '../../src/platform-settings.ts';
import { clearTables, setupEnv, teardownEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const MIGRATION = await readFile(
  resolve(import.meta.dirname, '../../drizzle/0075_keep_custom_initial_plan.sql'),
  'utf8',
);
const INSTALLATION = 'installation-a1b2c3d4';
const installationDefault = initialPlanDefaultFor({ PLATFORM_INSTALLATION_ID: INSTALLATION });

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});

beforeEach(async () => {
  await clearTables(env.db);
});

afterAll(async () => {
  await teardownEnv();
});

class Rollback extends Error {}

/** Runs `run` in a transaction that is always rolled back, so test-only tables never leak. */
async function inRolledBackTransaction(run: (tx: DbOrTx) => Promise<void>): Promise<void> {
  await expect(
    env.db.transaction(async (tx) => {
      await run(tx);
      throw new Rollback();
    }),
  ).rejects.toBeInstanceOf(Rollback);
}

/** The table the Void CLI creates in an installation's database before migrating it. */
async function markInstallerManaged(tx: DbOrTx): Promise<void> {
  await tx.execute(sql`CREATE TABLE "__void_platform_installation" ("singleton" boolean)`);
}

async function existingAccount(tx: DbOrTx): Promise<void> {
  await tx.execute(
    sql`INSERT INTO users (id, provider, provider_id, login, role, plan) VALUES ('owner', 'github', 'owner-id', 'owner', 'admin', 'custom')`,
  );
}

function signUp(tx: DbOrTx, id: string) {
  return createUserForPlatform(tx, 'github', id, `user-${id}`, null, INSTALLATION, {
    additionalSignupAllowed: true,
    bootstrapGitHubId: id,
  });
}

describe('initial plan for self-hosted installations', () => {
  it('gives new installations the bounded standard plan', async () => {
    const owner = await env.db.transaction((tx) => signUp(tx, 'owner-id'));
    const member = await env.db.transaction((tx) => signUp(tx, 'member-id'));
    expect([owner.plan, member.plan]).toEqual(['standard', 'standard']);
    const catalog = await readPlanCatalog(env.db, installationDefault);
    expect(catalog.defaultPlanId).toBe('standard');
    expect(catalog.plans.find((plan) => plan.id === 'standard')?.limits).toEqual({
      ...catalog.plans.find((plan) => plan.id === 'pro')?.limits,
      maxProjects: 20,
      resourcesPerProject: 20,
    });
  });

  it('keeps custom as the signup default of an upgraded installation with accounts', async () => {
    await inRolledBackTransaction(async (tx) => {
      await markInstallerManaged(tx);
      await existingAccount(tx);
      await tx.execute(sql.raw(MIGRATION));

      expect((await signUp(tx, 'member-id')).plan).toBe('custom');
      // Every built-in plan reads back with the limits it had before the upgrade.
      expect(await readPlanCatalog(tx, installationDefault)).toEqual(
        createDefaultPlanCatalog('custom'),
      );
      const saved = (await getPlatformSetting(tx, PLAN_CATALOG_SETTING)) as {
        plans: Array<{ limits: Record<string, number> }>;
      };
      // Only the limits every catalog-aware runtime requires, so Workers of the previous
      // release keep reading the catalog while the upgrade rolls out.
      expect(Object.keys(saved.plans[0].limits).sort()).toEqual(
        [
          'aiNeuronsPerMonth',
          'buildTimeoutMinutes',
          'concurrentBuilds',
          'cpuMsPerRequest',
          'd1StorageBytes',
          'deploysPerDay',
          'kvStorageBytes',
          'maxCpuMsPerRequest',
          'r2StorageBytes',
          'requestsPerMonth',
          'retainedDeployments',
          'sandboxMaxConcurrentInstances',
          'sandboxRuntimeSecondsPerMonth',
          'subRequestsPerInvocation',
        ].sort(),
      );
    });
  });

  it("never changes an operator's own plan that is called standard", async () => {
    // Saved before the built-in existed: a copy of Free with Images off, so the
    // Images limit is absent and the plan read Free's 1,000 before the upgrade.
    const catalog = createDefaultPlanCatalog('free');
    const free = catalog.plans.find((plan) => plan.id === 'free')!;
    const { imageTransformationsPerMonth: _, ...limits } = free.limits;
    await setPlatformSetting(env.db, PLAN_CATALOG_SETTING, {
      ...catalog,
      plans: [
        ...catalog.plans
          .filter((plan) => plan.id !== 'standard')
          .map(({ limits: { imageTransformationsPerMonth: _images, ...rest }, ...plan }) => ({
            ...plan,
            limits: rest,
          })),
        { ...free, id: 'standard', name: 'Our standard', limits },
      ],
    });
    const standard = (await readPlanCatalog(env.db, installationDefault)).plans.find(
      (plan) => plan.id === 'standard',
    );
    expect(standard?.limits).toEqual(free.limits);
    expect(standard?.limits.imageTransformationsPerMonth).toBe(1000);
    expect(standard).not.toHaveProperty('builtin');
  });

  it('keeps a saved catalog', async () => {
    await inRolledBackTransaction(async (tx) => {
      await markInstallerManaged(tx);
      await existingAccount(tx);
      const saved = { ...createDefaultPlanCatalog('pro'), revision: 3 };
      await setPlatformSetting(tx, PLAN_CATALOG_SETTING, saved);
      await tx.execute(sql.raw(MIGRATION));
      expect(await readPlanCatalog(tx, installationDefault)).toEqual(saved);
    });
  });

  it('saves nothing for a new installation or for Void Cloud', async () => {
    await inRolledBackTransaction(async (tx) => {
      await markInstallerManaged(tx);
      await tx.execute(sql.raw(MIGRATION));
      expect(await getPlatformSetting(tx, PLAN_CATALOG_SETTING)).toBeNull();
    });
    await inRolledBackTransaction(async (tx) => {
      await existingAccount(tx);
      await tx.execute(sql.raw(MIGRATION));
      expect(await getPlatformSetting(tx, PLAN_CATALOG_SETTING)).toBeNull();
    });
  });
});
