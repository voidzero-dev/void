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
import type { ApiEnv } from '../../src/env.ts';
import { app } from '../../src/index.ts';
import { platformSettings, securityPublicRequests } from '../../src/schema.ts';
import { reconcilePendingPublicRequests } from '../../src/security/public-gate-flow.ts';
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
import { securityOff } from './security-fixtures.ts';
import {
  askPublic,
  gateZeroTrustInput,
  setupGate,
  succeededScan,
  ztRow,
} from './security-gate-fixtures.ts';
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

const { existingProjects: _enabled, ...reconfigure } = gateZeroTrustInput;

/** Approval alone: a first configuration (default `admin`) with security audits off. */
async function setupApproval() {
  const s = await setupGate(env, { gateOn: false, zeroTrust: { publicApproval: undefined } });
  return { ...s, platform: securityOff(s.platform as never) as unknown as ApiEnv['Bindings'] };
}

async function operator(s: GateSetup, path: string, body?: unknown): Promise<Response> {
  const admin = await createTestUser(
    env.db,
    `approval-admin-${crypto.randomUUID()}`,
    'github',
    undefined,
    'free',
    'admin',
  );
  const token = await createOperatorToken(env.db, admin);
  return app.fetch(
    new Request(`http://localhost/operator/v1${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    s.platform,
  );
}

async function ownerAsksPublic(s: GateSetup): Promise<Response> {
  return app.fetch(
    new Request(`http://localhost/projects/${s.project.id}/zero-trust`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${s.user.jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ protected: false }),
    }),
    s.platform,
  );
}

async function requests(s: GateSetup) {
  return env.db
    .select()
    .from(securityPublicRequests)
    .where(eq(securityPublicRequests.project_id, s.project.id));
}

describe('zeroTrust.publicApproval', () => {
  it('keeps project approval for an installation saved before the setting', async () => {
    const s = await setupGate(env, { gateOn: false, zeroTrust: { publicApproval: 'admin' } });
    // A configuration saved by an older version has no field.
    await env.db
      .update(platformSettings)
      .set({ value: sql`${platformSettings.value} - 'publicApproval'` })
      .where(eq(platformSettings.key, 'zeroTrust.configuration'));
    expect(await readZeroTrustConfigurationStrict(env.db)).toMatchObject({
      publicApproval: 'project',
    });

    // Configuring again without the flag keeps it.
    await configurePlatformZeroTrust(s.platform, env.db, {
      ...reconfigure,
      publicApproval: undefined,
    });
    expect(await readZeroTrustConfigurationStrict(env.db)).toMatchObject({
      publicApproval: 'project',
    });
    const result = await askPublic(s);
    expect(result.held).toBe(false);
    expect((await ztRow(s)).desired_protected).toBe(false);
    expect(await requests(s)).toEqual([]);
  });

  it('holds an owner request for a platform administrator, who approves it', async () => {
    const s = await setupApproval();
    expect(await readZeroTrustConfigurationStrict(env.db)).toMatchObject({
      publicApproval: 'admin',
    });

    const asked = await ownerAsksPublic(s);
    expect(asked.status).toBe(202);
    expect(await asked.json()).toMatchObject({
      publicRequest: { state: 'waiting_approval' },
      message: expect.stringContaining('a platform administrator must approve'),
    });
    expect((await ztRow(s)).desired_protected).toBe(true);

    const listed = await operator(s, '/zero-trust');
    expect(await listed.json()).toMatchObject({
      waitingApproval: [
        {
          projectId: s.project.id,
          slug: s.project.slug,
          requestedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
        },
      ],
    });

    const approved = await operator(s, `/zero-trust/projects/${s.project.id}`, {
      protected: false,
    });
    expect(approved.status).toBe(200);
    expect((await ztRow(s)).desired_protected).toBe(false);
    expect(await requests(s)).toEqual([
      expect.objectContaining({ state: 'passed', approved_at: expect.any(String) }),
    ]);
  });

  it('cancels the request when a platform administrator rejects it', async () => {
    const s = await setupApproval();
    expect((await ownerAsksPublic(s)).status).toBe(202);

    const rejected = await operator(s, `/zero-trust/projects/${s.project.id}`, {
      protected: true,
    });
    expect(rejected.status).toBe(200);
    expect((await ztRow(s)).desired_protected).toBe(true);
    expect(await requests(s)).toEqual([
      expect.objectContaining({ state: 'canceled', cancel_cause: 'protect' }),
    ]);
  });

  it('cancels a waiting request once approval is turned off, keeping the project protected', async () => {
    const s = await setupApproval();
    expect((await ownerAsksPublic(s)).status).toBe(202);
    await configurePlatformZeroTrust(s.platform, env.db, {
      ...reconfigure,
      publicApproval: 'project',
    });

    await reconcilePendingPublicRequests(s.platform, env.db);
    expect(await requests(s)).toEqual([
      expect.objectContaining({ state: 'canceled', cancel_cause: 'gate_off' }),
    ]);
    expect((await ztRow(s)).desired_protected).toBe(true);
    // Asking again now applies at once.
    expect((await ownerAsksPublic(s)).status).toBe(200);
    expect((await ztRow(s)).desired_protected).toBe(false);
  });

  it('waits for approval after a clean scan when the scan gate is on', async () => {
    const s = await setupGate(env, { zeroTrust: { publicApproval: 'admin' } });
    await succeededScan(s);

    const held = await askPublic(s);
    expect(held).toMatchObject({ held: true, publicRequest: { state: 'waiting_approval' } });
    expect((await ztRow(s)).desired_protected).toBe(true);

    const approved = await operator(s, `/zero-trust/projects/${s.project.id}`, {
      protected: false,
    });
    expect(approved.status).toBe(200);
    expect((await ztRow(s)).desired_protected).toBe(false);
  });

  it('recommends admin approval from the checked status', async () => {
    const s = await setupGate(env, { gateOn: false });
    const unchecked = await operator(s, '/zero-trust');
    expect(await unchecked.json()).toMatchObject({ recommendations: [] });
    const checked = await operator(s, '/zero-trust?check=true');
    expect(await checked.json()).toMatchObject({
      recommendations: [expect.stringContaining('--public-approval admin')],
    });
  });
});
