import { DEFAULT_SECURITY_MODEL, SECURITY_MODEL_IDS } from '@void/platform/security-models';
import { defaultSecurityPolicy } from '@void/platform/security-policy';
import type { SecurityPolicy } from '@void/platform/security-policy';
import { eq } from 'drizzle-orm';
import { chromium } from 'playwright';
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
import { installationAdminActor, userActor } from '../../src/project-audit.ts';
import {
  operatorEvents,
  projectAuditEvents,
  projects,
  projectZeroTrust,
  securityFindings,
  securityPublicRequests,
} from '../../src/schema.ts';
import { setProjectSecurityCeiling } from '../../src/security/operator.ts';
import { recordProtectionChange } from '../../src/security/public-gate.ts';
import { routeAdminToApp } from './admin-browser.ts';
import { clearTables, createTestUser, setupEnv, teardownEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import {
  createInstallationTable,
  insertSecurityFinding,
  liveProject,
  saveSecurityPolicy,
  securityBindings,
  securityOff,
  storedSecurityPolicy,
} from './security-fixtures.ts';
import { askPublic, setupGate } from './security-gate-fixtures.ts';

let env: TestEnv;
let onEnv: TestEnv;
let cookie: string;

beforeAll(async () => {
  env = await setupEnv();
  await createInstallationTable(env);
});
afterAll(teardownEnv);
beforeEach(async () => {
  await clearTables(env.db);
  onEnv = {
    ...securityBindings(env),
    SITE_DOMAIN: 'apps.example.com',
    PLATFORM_INSTALLATION_ID: 'installation-test',
  };
  const admin = await createTestUser(env.db, 'sec-admin', 'github', undefined, 'free', 'admin');
  cookie = admin.adminJwt;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function text(html: string): string {
  return html.replaceAll('<!-- -->', '');
}

async function get(path: string, bindings: TestEnv = onEnv): Promise<Response> {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      headers: { Cookie: `admin_token=${cookie}` },
      redirect: 'manual',
    }),
    bindings,
  );
}

async function post(
  path: string,
  fields: Record<string, string> = {},
  bindings: TestEnv = onEnv,
): Promise<Response> {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: {
        Cookie: `admin_token=${cookie}`,
        Origin: 'http://localhost',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(fields).toString(),
      redirect: 'manual',
    }),
    bindings,
  );
}

async function readPolicy(): Promise<SecurityPolicy> {
  return (await storedSecurityPolicy(env)) as unknown as SecurityPolicy;
}

describe('admin security pages', () => {
  it('capability off: shows the install command, hides the nav item, refuses every write (I13)', async () => {
    const { project } = await liveProject(env);
    const offEnv = securityOff(env);
    expect(text(await (await get('/admin/security', offEnv)).text())).toContain(
      'void platform feature security-audits on',
    );
    expect(text(await (await get('/admin/users', offEnv)).text())).not.toContain('/admin/security');
    for (const path of [
      '/admin/security/policy',
      '/admin/security/budget',
      '/admin/security/probe',
      `/admin/projects/${project.id}/security/model`,
      `/admin/projects/${project.id}/security/rescan`,
    ]) {
      expect([path, (await post(path, {}, offEnv)).status]).toEqual([path, 501]);
    }
    expect(await env.db.select().from(operatorEvents)).toEqual([]);
  });

  it('applies a budget change after its preview, by revision', async () => {
    await saveSecurityPolicy(env, { revision: 4 });
    const fields = {
      expectedRevision: '4',
      platformCapOn: 'yes',
      platformMonthlyUsd: '250',
      projectDefaultMonthlyUsd: '40',
    };
    const preview = await post('/admin/security/budget', { ...fields, step: 'preview' });
    expect(preview.status).toBe(200);
    expect((await readPolicy()).budgets.platformCapOn).toBe(false);

    expect((await post('/admin/security/budget', { ...fields, step: 'apply' })).status).toBe(302);
    expect((await readPolicy()).budgets).toMatchObject({
      platformCapOn: true,
      platformMonthlyUsd: 250,
    });
    expect((await env.db.select().from(operatorEvents)).map((event) => event.action)).toEqual([
      'security/budget',
    ]);
    // The old revision is refused, so a stale form cannot overwrite a newer change.
    expect((await post('/admin/security/budget', { ...fields, step: 'apply' })).status).toBe(409);
  });

  it('preserves saved token and spend limits through an admin policy edit', async () => {
    const limits = {
      ...defaultSecurityPolicy().limits,
      maxInputTokens: 1_200_000,
      maxScanUsd: 2.58,
    };
    await saveSecurityPolicy(env, { revision: 4, limits });
    const fields = {
      expectedRevision: '4',
      mode: 'all',
      defaultModel: DEFAULT_SECURITY_MODEL,
      concurrency: '5',
      timeoutMinutes: String(limits.timeoutMinutes),
      ...Object.fromEntries(SECURITY_MODEL_IDS.map((id) => ['allow:' + id, 'yes'])),
    };
    const path = '/admin/security/policy';
    expect((await post(path, { ...fields, step: 'preview' })).status).toBe(200);
    expect((await post(path, { ...fields, step: 'apply' })).status).toBe(302);
    expect((await readPolicy()).limits).toEqual({ ...limits, concurrency: 5 });
  });

  it('flags repeated protection changes from the project history while an urgent finding is open', async () => {
    const { project, owner: ownerUser } = await liveProject(env, 'churning-app');
    const owner = ownerUser.id;
    await recordProtectionChange(env.db, {
      projectId: project.id,
      protectedNow: true,
      actor: userActor(owner, 'owner'),
    });
    await recordProtectionChange(env.db, {
      projectId: project.id,
      protectedNow: false,
      actor: installationAdminActor('admin-user'),
    });
    expect(text(await (await get('/admin/security/scans')).text())).not.toContain(
      'Protection changed 2 or more times',
    );
    await insertSecurityFinding(env, project.id, { severity: 'critical' });
    expect(text(await (await get('/admin/security/scans')).text())).toContain(
      'Protection changed 2 or more times in 7 days while urgent findings are open, so some deploys may not have been scanned: churning-app (2 changes).',
    );
    await setProjectSecurityCeiling(env.db, {
      projectId: project.id,
      userId: 'admin-user',
      cents: 5000,
    });
    expect(
      (
        await env.db
          .select()
          .from(projectAuditEvents)
          .where(eq(projectAuditEvents.project_id, project.id))
          .orderBy(projectAuditEvents.created_at, projectAuditEvents.seq)
      ).map((event) => ({
        action: event.action,
        actor: [event.actor_kind, event.actor_user_id, event.actor_role],
        details: event.details,
      })),
    ).toEqual([
      { action: 'protection_on', actor: ['user', owner, 'owner'], details: {} },
      { action: 'protection_off', actor: ['installation_admin', 'admin-user', null], details: {} },
      {
        action: 'cap_changed',
        actor: ['installation_admin', 'admin-user', null],
        details: { capKind: 'ceiling', oldCents: null, newCents: 5000 },
      },
    ]);
  });

  it('offers no bypass while findings hold a public request, and refuses one (I6)', async () => {
    const s = await setupGate(env);
    await askPublic(s);
    const { project } = s;
    expect(text(await (await get(`/admin/projects/${project.id}`)).text())).toContain(
      'Bypass scan',
    );
    await env.db.insert(securityFindings).values({
      id: 'sf_hold',
      project_id: project.id,
      number: 12,
      fingerprint_key: 'fp-hold',
      verdict: 'confirmed',
      severity: 'critical',
      title: 'Hold',
      category: 'sqli',
      file: 'src/a.ts',
      line_start: 1,
      first_scan_id: 'ss_x',
      last_seen_scan_id: 'ss_x',
    });
    await env.db
      .update(securityPublicRequests)
      .set({ state: 'held_findings', blockers: 1, blocker_ids: ['F-12'] })
      .where(eq(securityPublicRequests.project_id, project.id));
    expect(text(await (await get(`/admin/projects/${project.id}`)).text())).not.toContain(
      'Bypass scan',
    );
    const refused = await post(`/admin/projects/${project.id}/security/bypass`, { reason: 'x' });
    expect(refused.status).toBe(409);
    const [zt] = await env.db
      .select()
      .from(projectZeroTrust)
      .where(eq(projectZeroTrust.project_id, project.id));
    expect(zt?.desired_protected).toBe(true);
  });
  it('keeps finding IDs, project slugs and the limit inputs on one line', async () => {
    const s = await setupGate(env);
    await askPublic(s);
    await env.db
      .update(projects)
      .set({ slug: 'sa-callcap-55118' })
      .where(eq(projects.id, s.project.id));
    await env.db.insert(securityFindings).values({
      id: 'sf_wrap',
      project_id: s.project.id,
      number: 3,
      fingerprint_key: 'fp-wrap',
      verdict: 'confirmed',
      severity: 'high',
      title:
        'Unauthenticated GET /api/users returns every user record (names, emails) and POST /api/users inserts rows into D1',
      category: 'auth',
      file: 'routes/api/users/index.ts',
      line_start: 6,
      first_scan_id: 'ss_x',
      last_seen_scan_id: 'ss_x',
    });
    const browser = await chromium.launch();
    try {
      for (const width of [1280, 390]) {
        const context = await browser.newContext({ viewport: { width, height: 844 } });
        await context.addCookies([{ name: 'admin_token', value: cookie, url: 'http://localhost' }]);
        const page = await context.newPage();
        await routeAdminToApp(page, onEnv);
        const open = async (path: string) => {
          await page.goto(`http://localhost/admin/security${path}`);
        };
        const lines = (text: string) =>
          page
            .getByText(text, { exact: true })
            .first()
            .evaluate((node) => node.getClientRects().length);
        await open('');
        const concurrency = (await page
          .getByRole('textbox', { name: 'Scans at once' })
          .boundingBox())!;
        const timeout = (await page.getByRole('textbox', { name: 'Timeout' }).boundingBox())!;
        if (width === 1280) {
          // Side by side on a wide screen; on a phone the row wraps and the inputs stack.
          expect(timeout.y).toBeCloseTo(concurrency.y, 0);
        }
        await open('/findings');
        expect(await lines('F-3')).toBe(1);
        expect(await lines('sa-callcap-55118')).toBe(1);
        await open('/requests');
        expect(await lines('sa-callcap-55118')).toBe(1);
        await context.close();
      }
    } finally {
      await browser.close();
    }
  }, 60_000);
});
