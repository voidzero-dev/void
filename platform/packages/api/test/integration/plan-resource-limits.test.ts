import { createDefaultPlanCatalog, PLAN_LIMITS } from '@void/platform/plans';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import { assertProjectLimitsRollbackSafe } from '../../../../../packages/void/src/cli/platform-installer-database.ts';
import {
  PLAN_CATALOG_SETTING,
  readPlanCatalog,
  resourceLimitError,
  writePlanCatalog,
} from '../../src/plans.ts';
import { getPlatformSetting, setPlatformSetting } from '../../src/platform-settings.ts';
import { resources } from '../../src/schema.ts';
import {
  clearTables,
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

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

const STORAGE = {
  d1StorageBytes: 1024 ** 3,
  r2StorageBytes: 5 * 1024 ** 3,
  kvStorageBytes: 1024 ** 3,
};

/** A catalog as runtimes before `resourcesPerProject` saved it: storage limits, no new limit. */
function catalogSavedWithStorageLimits() {
  const catalog = createDefaultPlanCatalog('free');
  const pro = catalog.plans.find((plan) => plan.id === 'pro')!;
  return {
    ...catalog,
    plans: [...catalog.plans, { ...pro, id: 'team', name: 'Team' }].map((plan) => {
      const { resourcesPerProject: _, ...limits } = plan.limits;
      return { ...plan, limits: { ...limits, ...STORAGE } };
    }),
  };
}

describe('resourcesPerProject and the removed storage limits', () => {
  it('upgrades a saved catalog with storage limits without limiting existing plans', async () => {
    await setPlatformSetting(env.db, PLAN_CATALOG_SETTING, catalogSavedWithStorageLimits());
    const catalog = await readPlanCatalog(env.db);
    expect(
      Object.fromEntries(catalog.plans.map((plan) => [plan.id, plan.limits.resourcesPerProject])),
    ).toEqual({ free: 0, solo: 0, pro: 0, standard: 20, sponsored: 0, custom: 0, team: 0 });
    expect(PLAN_LIMITS.standard.resourcesPerProject).toBe(20);
    for (const plan of catalog.plans) {
      expect(plan.limits).not.toHaveProperty('d1StorageBytes');
    }
  });

  it('saves what earlier runtimes require: storage limits as 0 and the new limit only when set', async () => {
    const catalog = createDefaultPlanCatalog('free');
    const pro = catalog.plans.find((plan) => plan.id === 'pro')!;
    await writePlanCatalog(
      env.db,
      {
        ...catalog,
        plans: [
          ...catalog.plans,
          { ...pro, id: 'team', name: 'Team', limits: { ...pro.limits, resourcesPerProject: 5 } },
        ],
      },
      { images: true },
    );
    const saved = (await getPlatformSetting(env.db, PLAN_CATALOG_SETTING)) as {
      plans: Array<{ id: string; limits: Record<string, number> }>;
    };
    for (const plan of saved.plans) {
      expect(plan.limits).toMatchObject({
        d1StorageBytes: 0,
        r2StorageBytes: 0,
        kvStorageBytes: 0,
      });
    }
    expect(
      Object.fromEntries(saved.plans.map((plan) => [plan.id, plan.limits.resourcesPerProject])),
    ).toEqual({
      free: undefined,
      solo: undefined,
      pro: undefined,
      standard: undefined,
      sponsored: undefined,
      custom: undefined,
      team: 5,
    });
    const team = (await readPlanCatalog(env.db)).plans.find((plan) => plan.id === 'team');
    expect(team?.limits.resourcesPerProject).toBe(5);
  });

  it('words the error for a project without resources', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'fresh-app');
    const limits = { ...PLAN_LIMITS.standard, resourcesPerProject: 1 };
    const manifest = { version: 3 as const, bindings: { d1: ['DB'], kv: ['CACHE'] } };
    expect(await resourceLimitError(env.db, project.id, manifest, limits)).toBe(
      "This deployment adds 2 resources (D1 DB, KV CACHE), and your plan allows 1 resource per project. A project keeps its resources until it is deleted, so removing a binding doesn't free one. Ask a platform administrator for a plan with a higher limit.",
    );
  });

  it('matches a queue by its queue name, as provisioning does', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'queue-app');
    await env.db.insert(resources).values({
      id: 'res_queue',
      project_id: project.id,
      type: 'queue',
      cf_id: 'queue-uuid',
      binding_name: 'jobs',
    });
    const limits = { ...PLAN_LIMITS.standard, resourcesPerProject: 1 };
    const manifest = (queue: string) => ({
      version: 3 as const,
      bindings: {},
      queues: [{ name: queue, bindingName: 'JOBS' }],
    });
    expect(await resourceLimitError(env.db, project.id, manifest('jobs'), limits)).toBeNull();
    expect(await resourceLimitError(env.db, project.id, manifest('emails'), limits)).toBe(
      "This deployment adds 1 resource (Queue JOBS) to the 1 the project has, and your plan allows 1 resource per project. A project keeps its resources until it is deleted, so removing a binding doesn't free one. Ask a platform administrator for a plan with a higher limit.",
    );
  });
});

it('clears the rollback guard once each limit is set back to the default it names', async () => {
  // The installer runs this check against the platform database before a rollback.
  const rollbackGuard = () =>
    assertProjectLimitsRollbackSafe(
      env.db.$client as unknown as Parameters<typeof assertProjectLimitsRollbackSafe>[0],
      ['projectLimits'],
    );
  const setLimit = async (
    id: string,
    key: 'maxProjects' | 'resourcesPerProject',
    value: number,
  ) => {
    const catalog = await readPlanCatalog(env.db);
    await writePlanCatalog(
      env.db,
      {
        ...catalog,
        plans: catalog.plans.map((plan) =>
          plan.id === id ? { ...plan, limits: { ...plan.limits, [key]: value } } : plan,
        ),
      },
      { images: false },
    );
  };
  const catalog = createDefaultPlanCatalog('standard');
  const { builtin: _, ...standard } = catalog.plans.find((plan) => plan.id === 'standard')!;
  await writePlanCatalog(
    env.db,
    { ...catalog, plans: [...catalog.plans, { ...standard, id: 'employee', name: 'Employee' }] },
    { images: false },
  );
  await setLimit('standard', 'resourcesPerProject', 5);

  let refusal: string | null = null;
  try {
    await rollbackGuard();
  } catch (error) {
    refusal = (error as Error).message;
  }
  // The copy keeps the 20 it was copied with, which is not its own default of 0.
  expect(refusal).toContain(
    'employee (maxProjects is 20, default 0; resourcesPerProject is 20, default 0), standard (resourcesPerProject is 5, default 20)',
  );
  for (const [, id, limits] of refusal!.matchAll(/(\S+) \(([^)]+)\)/g)) {
    for (const [, key, value] of limits.matchAll(/(\w+) is \d+, default (\d+)/g)) {
      await setLimit(id, key as 'maxProjects' | 'resourcesPerProject', Number(value));
    }
  }
  await rollbackGuard();
});

it('saves Sandbox snapshot limits only when set and blocks a rollback past them', async () => {
  const catalog = createDefaultPlanCatalog('standard');
  const pro = catalog.plans.find((plan) => plan.id === 'pro')!;
  await writePlanCatalog(
    env.db,
    {
      ...catalog,
      plans: [
        ...catalog.plans,
        { ...pro, id: 'team', name: 'Team', limits: { ...pro.limits, sandboxMaxSnapshots: 3 } },
      ],
    },
    { images: true },
  );
  const saved = (await getPlatformSetting(env.db, PLAN_CATALOG_SETTING)) as {
    plans: Array<{ id: string; limits: Record<string, number> }>;
  };
  // Runtimes from before these limits require exactly their own keys, so a plan at its
  // defaults leaves them out.
  expect(
    Object.fromEntries(
      saved.plans.map((plan) => [
        plan.id,
        [plan.limits.sandboxMaxSnapshots, plan.limits.sandboxMaxSnapshotBytes],
      ]),
    ),
  ).toEqual({
    free: [undefined, undefined],
    solo: [undefined, undefined],
    pro: [undefined, undefined],
    standard: [undefined, undefined],
    sponsored: [undefined, undefined],
    custom: [undefined, undefined],
    team: [3, undefined],
  });
  const team = (await readPlanCatalog(env.db)).plans.find((plan) => plan.id === 'team');
  expect(team?.limits).toMatchObject({
    sandboxMaxSnapshots: 3,
    sandboxMaxSnapshotBytes: 20_000_000_000,
  });

  const client = env.db.$client as unknown as Parameters<typeof assertProjectLimitsRollbackSafe>[0];
  // A runtime with project limits but not snapshot limits can't read the catalog.
  await assertProjectLimitsRollbackSafe(client, ['projectLimits']);
  await expect(assertProjectLimitsRollbackSafe(client, ['sandboxSnapshotLimits'])).rejects.toThrow(
    'Sandbox snapshot limits saved on these plans: team (sandboxMaxSnapshots is 3, default 10).',
  );
});
