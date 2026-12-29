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
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { createInstallationTable, securityOff } from './security-fixtures.ts';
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
  await createInstallationTable(env);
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

    const status = await operator(s, '/zero-trust');
    expect(await status.json()).toMatchObject({ waitingApproval: 1 });
    const listed = await operator(s, '/zero-trust/public-requests');
    expect(await listed.json()).toEqual({
      requests: [
        {
          projectId: s.project.id,
          slug: s.project.slug,
          requestedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
        },
      ],
      page: 1,
      limit: 20,
      total: 1,
      totalPages: 1,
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

  it('counts and pages every waiting request past the first page', async () => {
    const s = await setupApproval();
    expect((await ownerAsksPublic(s)).status).toBe(202);
    const [first] = await requests(s);
    // 50 more requests, each a minute newer than the last, so the order is fixed.
    const projects = await Promise.all(
      Array.from({ length: 50 }, (_, index) =>
        createTestProject(env.db, s.user.id, `waiting-approval-${index + 1}`),
      ),
    );
    await env.db.insert(securityPublicRequests).values(
      projects.map((project, index) => ({
        ...first,
        id: crypto.randomUUID(),
        project_id: project.id,
        created_at: new Date(Date.parse(first.created_at) + (index + 1) * 60_000).toISOString(),
      })),
    );
    const later = projects.map((project) => project.slug);

    const status = await operator(s, '/zero-trust');
    expect(await status.json()).toMatchObject({ waitingApproval: 51 });

    const firstPage = await (
      await operator(s, '/zero-trust/public-requests?limit=50')
    ).json<{ requests: Array<{ slug: string }> }>();
    expect(firstPage).toMatchObject({ page: 1, limit: 50, total: 51, totalPages: 2 });
    expect(firstPage.requests.map((request) => request.slug)).toEqual([
      s.project.slug,
      ...later.slice(0, 49),
    ]);
    const lastPage = await operator(s, '/zero-trust/public-requests?limit=50&page=2');
    expect(await lastPage.json()).toMatchObject({
      requests: [{ slug: later[49] }],
      page: 2,
      total: 51,
    });

    // The dashboard shows the total and pages through the rest (20 a page),
    // without rerunning the Cloudflare check on every page.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const admin = await createTestUser(
      env.db,
      'approval-pages',
      'github',
      undefined,
      'free',
      'admin',
    );
    const page = await app.fetch(
      new Request('http://localhost/admin/zero-trust?check=1&page=3', {
        headers: { Cookie: `admin_token=${admin.adminJwt}` },
      }),
      s.platform,
    );
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toMatch(/>Public requests<\/h2><span\b[^>]*>51<\/span>/);
    expect(html.replaceAll('<!-- -->', '')).toContain('>3 / 3<');
    expect(html).toContain('href="/admin/zero-trust?page=2"');
    expect(html).toContain(`>${later[49]}<`);
    expect(html).not.toContain(`>${later[38]}<`);
  }, 20_000);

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
