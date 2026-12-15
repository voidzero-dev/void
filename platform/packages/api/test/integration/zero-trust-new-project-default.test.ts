import { eq, sql } from 'drizzle-orm';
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
import { app } from '../../src/index.ts';
import { platformSettings } from '../../src/schema.ts';
import { readZeroTrustConfigurationStrict } from '../../src/zero-trust/configuration.ts';
import { configurePlatformZeroTrust } from '../../src/zero-trust/installation.ts';
import {
  clearTables,
  createOperatorToken,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { gateZeroTrustInput, setupGate } from './security-gate-fixtures.ts';
import type { GateSetup } from './security-gate-fixtures.ts';

let env: TestEnv;
beforeAll(async () => {
  env = await setupEnv();
});
afterAll(teardownEnv);
beforeEach(async () => {
  await clearTables(env.db);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const {
  existingProjects: _enabled,
  protectNewProjects: _choice,
  ...reconfigure
} = gateZeroTrustInput;

async function savedDefault() {
  return (await readZeroTrustConfigurationStrict(env.db))?.protectNewProjects;
}

/** A configure through the operator route, as `void platform zero-trust configure` sends it. */
async function operatorConfigure(s: GateSetup, body: Record<string, unknown>) {
  const admin = await createTestUser(
    env.db,
    `default-admin-${crypto.randomUUID()}`,
    'github',
    undefined,
    'free',
    'admin',
  );
  const token = await createOperatorToken(env.db, admin);
  return app.fetch(
    new Request('http://localhost/operator/v1/zero-trust/configure', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...reconfigure, publicApproval: undefined, ...body }),
    }),
    s.platform,
  );
}

describe('the new-project default', () => {
  it('protects new projects in a first configuration without a choice', async () => {
    await setupGate(env, { gateOn: false, zeroTrust: { protectNewProjects: undefined } });
    expect(await savedDefault()).toBe(true);
  });

  it('keeps the saved default when a configure omits the choice', async () => {
    const s = await setupGate(env, { gateOn: false });
    expect((await operatorConfigure(s, {})).status).toBe(200);
    expect(await savedDefault()).toBe(true);

    expect((await operatorConfigure(s, { protectNewProjects: false })).status).toBe(200);
    expect(await savedDefault()).toBe(false);
    expect((await operatorConfigure(s, {})).status).toBe(200);
    expect(await savedDefault()).toBe(false);
  });

  it('keeps public new projects for an installation saved before the change', async () => {
    const s = await setupGate(env, { gateOn: false, zeroTrust: { protectNewProjects: false } });
    // An older version saved every field; only the configure input changed.
    await env.db
      .update(platformSettings)
      .set({ value: sql`${platformSettings.value} - 'publicApproval'` })
      .where(eq(platformSettings.key, 'zeroTrust.configuration'));
    await configurePlatformZeroTrust(s.platform, env.db, reconfigure);
    expect(await readZeroTrustConfigurationStrict(env.db)).toMatchObject({
      protectNewProjects: false,
      publicApproval: 'project',
    });
  });

  it('recommends protecting new projects from the checked status', async () => {
    const s = await setupGate(env, {
      gateOn: false,
      zeroTrust: { protectNewProjects: false, publicApproval: 'admin' },
    });
    const admin = await createTestUser(
      env.db,
      'default-status-admin',
      'github',
      undefined,
      'free',
      'admin',
    );
    const checked = await app.fetch(
      new Request('http://localhost/operator/v1/zero-trust?check=true', {
        headers: { Authorization: `Bearer ${await createOperatorToken(env.db, admin)}` },
      }),
      s.platform,
    );
    expect(await checked.json()).toMatchObject({
      recommendations: [expect.stringContaining('--protect-new-projects')],
    });
  });
});
