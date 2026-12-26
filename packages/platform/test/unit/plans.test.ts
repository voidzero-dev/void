import { describe, expect, test } from 'vite-plus/test';
import {
  BUILD_INSTANCE_FREE,
  BUILD_INSTANCE_LARGE,
  createDefaultPlanCatalog,
  parsePlanLimitsPatch,
  parsePlatformPlanCatalog,
  parsePlatformPlanId,
  PLAN_EDITABLE_LIMIT_KEYS,
  PLAN_LIMITS,
  validatePlanLimits,
} from '../../src/plans.ts';
import type { PlanLimits } from '../../src/plans.ts';

describe('installation plan contract', () => {
  test('preserves every existing built-in plan and its exact default limits', () => {
    const catalog = createDefaultPlanCatalog();
    expect(catalog.defaultPlanId).toBe('free');
    expect(catalog.plans.map((plan) => plan.id)).toEqual([
      'free',
      'solo',
      'pro',
      'standard',
      'sponsored',
      'custom',
    ]);
    expect(catalog.plans.map((plan) => plan.limits)).toEqual(Object.values(PLAN_LIMITS));
    expect(PLAN_LIMITS.standard).toEqual({
      ...PLAN_LIMITS.pro,
      maxProjects: 20,
      resourcesPerProject: 20,
    });
    expect(PLAN_LIMITS.free).toEqual({
      requestsPerMonth: 3_000_000,
      cpuMsPerRequest: 10,
      maxCpuMsPerRequest: 10,
      subRequestsPerInvocation: 50,
      deploysPerDay: 100,
      aiNeuronsPerMonth: 100_000,
      retainedDeployments: 1,
      sandboxRuntimeSecondsPerMonth: 1,
      sandboxMaxConcurrentInstances: 1,
      sandboxMaxSnapshots: 10,
      sandboxMaxSnapshotBytes: 20_000_000_000,
      workflowsPerProject: 3,
      workflowSchedulesPerProject: 1,
      workflowMaxConcurrentInstances: 5,
      browserRuntimeSecondsPerMonth: 3 * 3600,
      browserRequestsPer10Seconds: 1,
      imageTransformationsPerMonth: 1000,
      concurrentBuilds: 1,
      buildTimeoutMinutes: 10,
      maxProjects: 0,
      resourcesPerProject: 0,
    });
    expect(new Set(catalog.plans.map((plan) => plan.sandboxMaxInstanceType))).toEqual(
      new Set(['standard-4']),
    );
    expect(catalog.plans.map((plan) => plan.buildInstanceType)).toEqual([
      BUILD_INSTANCE_FREE,
      ...Array(5).fill(BUILD_INSTANCE_LARGE),
    ]);
    expect(createDefaultPlanCatalog('custom').defaultPlanId).toBe('custom');
    const limits = catalog.plans[0].limits as { requestsPerMonth: number };
    limits.requestsPerMonth = 2;
    expect(createDefaultPlanCatalog().plans[0].limits.requestsPerMonth).toBe(3_000_000);
  });

  test('accepts explicit unlimited and integer quotas but excludes unenforced storage', () => {
    expect(parsePlanLimitsPatch({ requestsPerMonth: 0, buildTimeoutMinutes: 42 })).toEqual({
      requestsPerMonth: 0,
      buildTimeoutMinutes: 42,
    });
    expect(PLAN_EDITABLE_LIMIT_KEYS).toHaveLength(21);
    expect(PLAN_EDITABLE_LIMIT_KEYS).toContain('sandboxMaxSnapshots');
    expect(PLAN_EDITABLE_LIMIT_KEYS).toContain('sandboxMaxSnapshotBytes');
    expect(PLAN_EDITABLE_LIMIT_KEYS).toContain('maxProjects');
    expect(PLAN_EDITABLE_LIMIT_KEYS).toContain('resourcesPerProject');
    expect(PLAN_EDITABLE_LIMIT_KEYS).toContain('imageTransformationsPerMonth');
    expect(PLAN_EDITABLE_LIMIT_KEYS).toContain('workflowsPerProject');
    expect(PLAN_EDITABLE_LIMIT_KEYS).toContain('workflowSchedulesPerProject');
    expect(PLAN_EDITABLE_LIMIT_KEYS).toContain('workflowMaxConcurrentInstances');
    expect(() => parsePlanLimitsPatch({ buildTimeoutMinutes: 61 })).toThrow(
      '60-minute platform maximum',
    );
    for (const key of ['d1StorageBytes', 'r2StorageBytes', 'kvStorageBytes', 'typo']) {
      expect(() => parsePlanLimitsPatch({ [key]: 2 })).toThrow('Unknown or unenforced');
    }
    for (const value of [-1, 0.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '10', null]) {
      expect(() => parsePlanLimitsPatch({ requestsPerMonth: value })).toThrow(
        'nonnegative safe integer',
      );
    }
  });

  test('fills Browser Run limits into catalogs saved before they existed without lifting quotas', () => {
    const catalog = createDefaultPlanCatalog();
    const withoutBrowser = (limits: PlanLimits) =>
      Object.fromEntries(
        Object.entries(limits).filter(
          ([key]) =>
            key !== 'browserRuntimeSecondsPerMonth' && key !== 'browserRequestsPer10Seconds',
        ),
      );
    const saved = {
      ...catalog,
      plans: [
        ...catalog.plans.map((plan) => ({ ...plan, limits: withoutBrowser(plan.limits) })),
        { ...catalog.plans[2], id: 'team', limits: withoutBrowser(catalog.plans[2].limits) },
      ],
    };

    const parsed = parsePlatformPlanCatalog(saved);
    expect(
      Object.fromEntries(
        parsed.plans.map((plan) => [plan.id, plan.limits.browserRuntimeSecondsPerMonth]),
      ),
    ).toEqual({
      free: PLAN_LIMITS.free.browserRuntimeSecondsPerMonth,
      solo: PLAN_LIMITS.solo.browserRuntimeSecondsPerMonth,
      pro: PLAN_LIMITS.pro.browserRuntimeSecondsPerMonth,
      standard: PLAN_LIMITS.standard.browserRuntimeSecondsPerMonth,
      sponsored: PLAN_LIMITS.sponsored.browserRuntimeSecondsPerMonth,
      custom: PLAN_LIMITS.custom.browserRuntimeSecondsPerMonth,
      // A copied plan cannot be traced to its source; it gets the Free default, never unlimited.
      team: PLAN_LIMITS.free.browserRuntimeSecondsPerMonth,
    });
    expect(
      Object.fromEntries(
        parsed.plans.map((plan) => [plan.id, plan.limits.browserRequestsPer10Seconds]),
      ),
    ).toEqual({
      free: 1,
      solo: 300,
      pro: 300,
      standard: 300,
      sponsored: 300,
      custom: 0,
      // Free's rate would throttle every app of a copied plan.
      team: 300,
    });
    expect(parsePlatformPlanCatalog(catalog)).toEqual(catalog);
  });

  test('fills the Images limit into saved catalogs without lifting a copied plan', () => {
    const catalog = createDefaultPlanCatalog();
    const withoutImages = ({ imageTransformationsPerMonth: _, ...limits }: PlanLimits) => limits;
    const custom = catalog.plans.find((plan) => plan.id === 'custom')!;
    const parsed = parsePlatformPlanCatalog({
      ...catalog,
      plans: [
        ...catalog.plans.map((plan) => ({ ...plan, limits: withoutImages(plan.limits) })),
        { ...custom, id: 'team', limits: withoutImages(custom.limits) },
      ],
    });
    expect(
      Object.fromEntries(
        parsed.plans.map((plan) => [plan.id, plan.limits.imageTransformationsPerMonth]),
      ),
    ).toEqual({
      free: 1000,
      solo: 10_000,
      pro: 50_000,
      standard: 50_000,
      sponsored: 0,
      custom: 0,
      team: 1000,
    });
  });

  test('fills Sandbox snapshot limits into catalogs saved before they existed', () => {
    const catalog = createDefaultPlanCatalog();
    const withoutSnapshots = ({
      sandboxMaxSnapshots: _count,
      sandboxMaxSnapshotBytes: _bytes,
      ...limits
    }: PlanLimits) => limits;
    const custom = catalog.plans.find((plan) => plan.id === 'custom')!;
    const parsed = parsePlatformPlanCatalog({
      ...catalog,
      plans: [
        ...catalog.plans.map((plan) => ({ ...plan, limits: withoutSnapshots(plan.limits) })),
        // Copied from the unlimited custom plan, but it reads the Free defaults.
        { ...custom, id: 'team', limits: withoutSnapshots(custom.limits) },
      ],
    });
    expect(
      Object.fromEntries(
        parsed.plans.map((plan) => [
          plan.id,
          [plan.limits.sandboxMaxSnapshots, plan.limits.sandboxMaxSnapshotBytes],
        ]),
      ),
    ).toEqual({
      free: [10, 20_000_000_000],
      solo: [10, 20_000_000_000],
      pro: [10, 20_000_000_000],
      standard: [10, 20_000_000_000],
      sponsored: [0, 0],
      custom: [0, 0],
      team: [10, 20_000_000_000],
    });
  });

  test('accepts only the Browser Run request rates the proxy can enforce', () => {
    expect(parsePlanLimitsPatch({ browserRequestsPer10Seconds: 0 })).toEqual({
      browserRequestsPer10Seconds: 0,
    });
    expect(() => parsePlanLimitsPatch({ browserRequestsPer10Seconds: 30 })).toThrow(
      'browserRequestsPer10Seconds must be 0 (unlimited), 1, or 300.',
    );
    expect(() =>
      validatePlanLimits({ ...PLAN_LIMITS.pro, browserRequestsPer10Seconds: 2 }),
    ).toThrow('browserRequestsPer10Seconds must be 0 (unlimited), 1, or 300.');
  });

  test('uses stable bounded IDs and checks the CPU default against its ceiling', () => {
    expect(parsePlatformPlanId('team-42')).toBe('team-42');
    for (const id of ['Team', '3plan', 'a/b', 'a'.repeat(65), '__proto__']) {
      expect(() => parsePlatformPlanId(id)).toThrow('Plan IDs');
    }
    expect(() => validatePlanLimits({ ...PLAN_LIMITS.free, cpuMsPerRequest: 11 })).toThrow(
      'must not exceed',
    );
    expect(() => validatePlanLimits({ ...PLAN_LIMITS.free, cpuMsPerRequest: 0 })).toThrow(
      'unlimited ceiling',
    );
    expect(() =>
      validatePlanLimits({ ...PLAN_LIMITS.free, cpuMsPerRequest: 0, maxCpuMsPerRequest: 0 }),
    ).not.toThrow();
  });

  test('rejects corrupt saved limits, duplicate IDs, an archived default and stale reconciliation', () => {
    const catalog = createDefaultPlanCatalog();
    expect(parsePlatformPlanCatalog(catalog)).toEqual(catalog);
    expect(() =>
      parsePlatformPlanCatalog({ ...catalog, plans: [...catalog.plans, catalog.plans[0]] }),
    ).toThrow('Duplicate');
    expect(() =>
      parsePlatformPlanCatalog({
        ...catalog,
        plans: catalog.plans.map((plan) => ({ ...plan, archived: true })),
      }),
    ).toThrow('default plan');
    expect(() =>
      parsePlatformPlanCatalog({
        ...catalog,
        plans: [{ ...catalog.plans[0], limits: { requestsPerMonth: 0 } }],
      }),
    ).toThrow('all supported fields');
    expect(() =>
      parsePlatformPlanCatalog({
        ...catalog,
        reconciliation: { revision: 1, planIds: ['free'], cursor: null, complete: false },
      }),
    ).toThrow('reconciliation state');
    expect(() =>
      parsePlatformPlanCatalog({
        ...catalog,
        reconciliation: { revision: 0, planIds: ['missing'], cursor: null, complete: false },
      }),
    ).toThrow('missing');
  });
});

test('upgrades saved Workflow limits by plan id while preserving explicit limits and copied plans', () => {
  const catalog = createDefaultPlanCatalog();
  const plans = catalog.plans.map((plan) => {
    const {
      workflowsPerProject: _definitions,
      workflowSchedulesPerProject: _schedules,
      workflowMaxConcurrentInstances: _concurrency,
      ...limits
    } = plan.limits;
    return { ...plan, limits };
  });
  const saved = {
    ...catalog,
    plans: [
      ...plans,
      {
        ...plans[0],
        id: 'team',
        limits: { ...plans[0].limits, workflowMaxConcurrentInstances: 17 },
      },
    ],
  };
  expect(
    parsePlatformPlanCatalog(saved).plans.map((p) => [
      p.id,
      p.limits.workflowsPerProject,
      p.limits.workflowSchedulesPerProject,
      p.limits.workflowMaxConcurrentInstances,
    ]),
  ).toEqual([
    ['free', 3, 1, 5],
    ['solo', 12, 3, 25],
    ['pro', 32, 10, 100],
    ['standard', 32, 10, 100],
    ['sponsored', 0, 0, 0],
    ['custom', 0, 0, 0],
    ['team', 3, 1, 17],
  ]);
});
