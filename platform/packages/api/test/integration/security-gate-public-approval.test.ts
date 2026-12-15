import { eq } from 'drizzle-orm';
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
import { securityFindings, securityScanBypasses } from '../../src/schema.ts';
import { mintSecurityPageToken } from '../../src/security/page-token.ts';
import { bypassPublicRequest } from '../../src/security/public-gate-flow.ts';
import { clearTables, setupEnv, teardownEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { insertSecurityFinding } from './security-fixtures.ts';
import { askPublic, setupGate, ztRow } from './security-gate-fixtures.ts';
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

/** The scan gate on, approval `admin`, and an open request waiting for a scan. */
async function setupHeld(publicApproval: 'admin' | 'project' = 'admin') {
  const s = await setupGate(env, { zeroTrust: { publicApproval } });
  await askPublic(s);
  return s;
}

async function ownerPost(s: GateSetup, path: string, body: unknown) {
  const response = await app.fetch(
    new Request(`http://localhost/projects/${s.project.id}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s.user.jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    s.platform,
  );
  return { status: response.status, body: await response.json<Record<string, unknown>>() };
}

async function finding(s: GateSetup) {
  const [row] = await env.db
    .select({ state: securityFindings.state, override: securityFindings.severity_override })
    .from(securityFindings)
    .where(eq(securityFindings.project_id, s.project.id));
  return row;
}

describe('publicApproval: admin and the scan gate', () => {
  it('offers the bypass on the project security page only under project approval', async () => {
    const page = async (publicApproval: 'admin' | 'project') => {
      await clearTables(env.db);
      const s = await setupHeld(publicApproval);
      const { token } = await mintSecurityPageToken(
        { userId: s.user.id, projectId: s.project.id },
        env.JWT_SECRET,
        Date.now(),
      );
      const path = `/security/projects/${s.project.slug}`;
      const redeemed = await app.fetch(
        new Request(`http://localhost${path}?t=${token}`, { redirect: 'manual' }),
        s.platform,
      );
      const cookie = redeemed.headers.get('set-cookie')!.split(';')[0];
      const response = await app.fetch(
        new Request(`http://localhost${path}`, { headers: { Cookie: cookie } }),
        s.platform,
      );
      expect(response.status).toBe(200);
      return response.text();
    };

    const admin = await page('admin');
    expect(admin).not.toContain('void project zero-trust bypass');
    expect(admin).not.toContain('/bypass"');
    const project = await page('project');
    expect(project).toContain('void project zero-trust bypass');
    expect(project).toContain('/bypass"');
  });

  it('tells project members who moves the request on', async () => {
    const status = async (s: GateSetup) => {
      const response = await app.fetch(
        new Request(`http://localhost/projects/${s.project.id}/security`, {
          headers: { Authorization: `Bearer ${s.user.jwt}` },
        }),
        s.platform,
      );
      return response.json<Record<string, unknown>>();
    };
    expect(await status(await setupHeld())).toMatchObject({ publicApproval: 'admin' });
    await clearTables(env.db);
    expect(await status(await setupHeld('project'))).toMatchObject({ publicApproval: 'project' });
  });

  it('lets only a platform administrator bypass the scan', async () => {
    const s = await setupHeld();
    const refused = await ownerPost(s, '/zero-trust/public-request/bypass', {
      reason: 'launch day',
    });
    expect(refused).toMatchObject({
      status: 403,
      body: { message: expect.stringContaining('Only a platform administrator can bypass') },
    });
    expect(await env.db.select().from(securityScanBypasses)).toHaveLength(0);
    expect((await ztRow(s)).desired_protected).toBe(true);

    const bypassed = await bypassPublicRequest(s.platform, env.db, {
      projectId: s.project.id,
      reason: 'launch day',
      actor: { kind: 'installation_admin', userId: s.user.id, role: null },
    });
    expect(bypassed.publicRequest).toMatchObject({ state: 'bypassed' });
    expect((await ztRow(s)).desired_protected).toBe(false);
  });

  it('keeps a project member from clearing an urgent finding by hand, but not from fixing it', async () => {
    const s = await setupHeld();
    await insertSecurityFinding(env, s.project.id, { number: 1 });
    const base = '/security/findings/F-1';

    const downgrade = await ownerPost(s, `${base}/severity`, {
      severity: 'low',
      comment: 'not reachable',
      expectedRevision: 1,
    });
    expect(downgrade).toMatchObject({
      status: 403,
      body: { message: expect.stringContaining('lower the severity of an urgent finding') },
    });
    const accepted = await ownerPost(s, `${base}/resolve`, {
      reason: 'accepted_risk',
      comment: 'internal only',
      expectedRevision: 1,
    });
    expect(accepted).toMatchObject({
      status: 403,
      body: { message: expect.stringContaining('Resolve it as fixed') },
    });
    expect(await finding(s)).toEqual({ state: 'open', override: null });

    // A fix still needs a clean scan before the request moves on, so members keep it.
    const fixed = await ownerPost(s, `${base}/resolve`, {
      reason: 'fixed',
      comment: 'patched',
      expectedRevision: 1,
    });
    expect(fixed.status).toBe(200);
    expect(await finding(s)).toMatchObject({ state: 'resolved' });
  });

  it('leaves project members in charge on installations with project approval', async () => {
    const s = await setupHeld('project');
    await insertSecurityFinding(env, s.project.id, { number: 1 });
    const accepted = await ownerPost(s, '/security/findings/F-1/resolve', {
      reason: 'accepted_risk',
      comment: 'internal only',
      expectedRevision: 1,
    });
    expect(accepted.status).toBe(200);
  });
});
