import { createDefaultPlanCatalog, PLAN_LIMITS } from '@void/platform/plans';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import app from '../../src/index.ts';
import { PLAN_CATALOG_SETTING, readPlanCatalog, writePlanCatalog } from '../../src/plans.ts';
import { getPlatformSetting, setPlatformSetting } from '../../src/platform-settings.ts';
import { projects } from '../../src/schema.ts';
import {
  clearTables,
  createTestPreviewProject,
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

/** A catalog saved before `maxProjects` existed, with a plan copied from `pro`. */
function catalogSavedBeforeMaxProjects() {
  const catalog = createDefaultPlanCatalog('free');
  const pro = catalog.plans.find((plan) => plan.id === 'pro')!;
  return {
    ...catalog,
    plans: [...catalog.plans, { ...pro, id: 'team', name: 'Team' }].map((plan) => {
      const { maxProjects: _, ...limits } = plan.limits;
      return { ...plan, limits };
    }),
  };
}

async function withTeamLimit(maxProjects: number) {
  const catalog = createDefaultPlanCatalog('free');
  const pro = catalog.plans.find((plan) => plan.id === 'pro')!;
  await writePlanCatalog(
    env.db,
    {
      ...catalog,
      plans: [
        ...catalog.plans,
        { ...pro, id: 'team', name: 'Team', limits: { ...pro.limits, maxProjects } },
      ],
    },
    { images: false },
  );
}

function createProjectAs(jwt: string, slug: string) {
  return app.fetch(
    new Request('http://localhost/projects', {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug }),
    }),
    env,
  );
}

describe('maxProjects', () => {
  it('refuses a project over the plan limit, not counting previews or deletions', async () => {
    await withTeamLimit(2);
    const user = await createTestUser(env.db, 'limited', 'github', undefined, 'team');
    await createTestProject(env.db, user.id, 'first-project');
    await createTestPreviewProject(env.db, user.id, 'preview-0123456789abcdef0123');
    const leaving = await createTestProject(env.db, user.id, 'leaving-project');
    await env.db.update(projects).set({ status: 'deleting' }).where(eq(projects.id, leaving.id));

    expect((await createProjectAs(user.jwt, 'second-project')).status).toBe(201);
    const refused = await createProjectAs(user.jwt, 'third-project');
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({
      error: 'project_limit_reached',
      message:
        'Your plan allows 2 projects. Delete one, or ask a platform administrator for a plan with a higher limit.',
    });
    expect(await env.db.select().from(projects).where(eq(projects.slug, 'third-project'))).toEqual(
      [],
    );
  });

  it('keeps accounts on plans without the limit unbounded', async () => {
    const user = await createTestUser(env.db, 'unbounded', 'github', undefined, 'pro');
    for (const slug of ['one-project', 'two-project', 'three-project']) {
      expect((await createProjectAs(user.jwt, slug)).status).toBe(201);
    }
  });

  it('upgrades a saved catalog without limiting existing plans', async () => {
    await setPlatformSetting(env.db, PLAN_CATALOG_SETTING, catalogSavedBeforeMaxProjects());
    const limits = Object.fromEntries(
      (await readPlanCatalog(env.db)).plans.map((plan) => [plan.id, plan.limits.maxProjects]),
    );
    expect(limits).toEqual({
      free: 0,
      solo: 0,
      pro: 0,
      standard: PLAN_LIMITS.standard.maxProjects,
      sponsored: 0,
      custom: 0,
      team: 0,
    });
    expect(PLAN_LIMITS.standard.maxProjects).toBe(20);
  });

  it('saves the limit only where it differs from the default, so earlier runtimes can read the catalog', async () => {
    await withTeamLimit(5);
    const saved = (await getPlatformSetting(env.db, PLAN_CATALOG_SETTING)) as {
      plans: Array<{ id: string; limits: Record<string, number> }>;
    };
    expect(
      Object.fromEntries(saved.plans.map((plan) => [plan.id, plan.limits.maxProjects])),
    ).toEqual({
      free: undefined,
      solo: undefined,
      pro: undefined,
      standard: undefined,
      sponsored: undefined,
      custom: undefined,
      team: 5,
    });
    expect(
      (await readPlanCatalog(env.db)).plans.find((plan) => plan.id === 'standard')?.limits
        .maxProjects,
    ).toBe(20);
  });
});
