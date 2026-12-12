import { createDefaultPlanCatalog } from '@void/platform/plans';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vite-plus/test';
import { getProjectResources } from '../../src/db.ts';
import type { ApiEnv } from '../../src/env.ts';
import { writePlanCatalog } from '../../src/plans.ts';
import { prepareManagedWorkflows } from '../../src/provisioning/workflows.ts';
import {
  createTestDeployment,
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv;
let projectId: string;
let deploymentId: string;
beforeAll(async () => {
  env = await setupEnv();
  projectId = (await createTestProject(env.db, (await createTestUser(env.db)).id)).id;
  deploymentId = (await createTestDeployment(env.db, projectId, 'uploading')).id;
  await env.db.execute(sql`CREATE TABLE __void_platform_installation (
    singleton boolean PRIMARY KEY, installation_id text NOT NULL,
    ownership_nonce text NOT NULL, lifecycle_manifest jsonb NOT NULL
  )`);
  await env.db.execute(sql`INSERT INTO __void_platform_installation VALUES
    (true, 'workflow-fixture', 'owner', '{"managedWorkflows":0}')`);
});
afterAll(async () => {
  await env.db.execute(sql`DROP TABLE IF EXISTS __void_platform_installation`);
  await teardownEnv();
});

async function expectWritesBlocked(message: string) {
  const provider = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Unexpected provider call'));
  try {
    await expect(
      writePlanCatalog(env.db, createDefaultPlanCatalog(), { images: false }),
    ).rejects.toThrow(message);
    await expect(
      prepareManagedWorkflows(
        env as unknown as ApiEnv['Bindings'],
        env.db,
        projectId,
        deploymentId,
        [{ className: 'JobWorkflow', bindingName: 'WORKFLOW_JOB' }],
      ),
    ).rejects.toThrow(message);
    expect(await getProjectResources(env.db, projectId)).toHaveLength(0);
    expect(provider).not.toHaveBeenCalled();
  } finally {
    provider.mockRestore();
  }
}

it('refuses stale writes after rollback and accepts a catalog after a compatible upgrade', async () => {
  await expectWritesBlocked('active platform runtime');
  // A released CLI can rewrite a downgraded checkpoint and drop the protocol field.
  await env.db.execute(sql`UPDATE __void_platform_installation SET lifecycle_manifest='{}'`);
  await expectWritesBlocked('active platform runtime');
  await env.db.execute(
    sql`UPDATE __void_platform_installation SET lifecycle_manifest='{"managedWorkflows":1}'`,
  );
  await writePlanCatalog(env.db, createDefaultPlanCatalog(), { images: false });
});

it.runIf(Boolean(process.env.VOID_TEST_DATABASE_URL))(
  'rejects a first write immediately during a concurrent rollback',
  async () => {
    await env.db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended('void-platform-lifecycle-v1:workflow-fixture:owner', 0))`,
      );
      await expectWritesBlocked('Finish the installation lifecycle operation');
    });
  },
);
