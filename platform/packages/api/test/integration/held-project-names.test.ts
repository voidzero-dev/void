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
import app from '../../src/index.ts';
import { heldProjectNames, projects } from '../../src/schema.ts';
import {
  clearTables,
  createTestProject,
  createTestUser,
  mockCfApi,
  setupEnv,
  skipOrphanSweepDelay,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});

afterAll(async () => {
  await teardownEnv();
});

beforeEach(async () => {
  skipOrphanSweepDelay();
  await clearTables(env.db);
  mockCfApi();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function mailEnv(): TestEnv {
  return { ...env, EMAIL_SENDER_DOMAIN: 'mail.example.com' };
}

async function request(path: string, jwt: string, init: RequestInit = {}): Promise<Response> {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
    }),
    mailEnv(),
  );
}

const createProject = (jwt: string, slug: string) =>
  request('/projects', jwt, { method: 'POST', body: JSON.stringify({ slug }) });

const setAlias = (jwt: string, projectId: string, alias: string) =>
  request(`/projects/${projectId}/email/alias`, jwt, {
    method: 'PUT',
    body: JSON.stringify({ alias }),
  });

/** Delete a project with slug `team-wiki` and alias `wiki-mail` owned by a new user. */
async function deleteNamedProject() {
  const formerOwner = await createTestUser(env.db, 'former-owner');
  const project = await createTestProject(env.db, formerOwner.id, 'team-wiki');
  await env.db
    .update(projects)
    .set({ email_alias: 'wiki-mail' })
    .where(eq(projects.id, project.id));
  const deleted = await request(`/projects/${project.id}`, formerOwner.jwt, { method: 'DELETE' });
  expect(deleted.status).toBe(200);
  return formerOwner;
}

describe('names of deleted projects', () => {
  it('holds the slug and email alias from other users for 30 days', async () => {
    await deleteNamedProject();
    const [held] = await env.db
      .select()
      .from(heldProjectNames)
      .where(eq(heldProjectNames.name, 'team-wiki'));
    const days = (Date.parse(held.held_until) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThanOrEqual(30);

    const claimant = await createTestUser(env.db, 'claimant');
    const slugClaim = await createProject(claimant.jwt, 'team-wiki');
    expect(slugClaim.status).toBe(409);
    expect(await slugClaim.json()).toEqual({
      error: 'project_slug_held',
      message: expect.stringMatching(
        /^This name belonged to a deleted project and is held for its former owner until \d{4}-\d{2}-\d{2}\.$/,
      ),
    });
    // The alias is a mailbox too: neither a slug nor another alias may take it.
    expect((await createProject(claimant.jwt, 'wiki-mail')).status).toBe(409);
    const own = await createTestProject(env.db, claimant.id, 'claimant-app');
    const aliasClaim = await setAlias(claimant.jwt, own.id, 'team-wiki');
    expect(aliasClaim.status).toBe(409);
    expect(await aliasClaim.json()).toEqual({
      error: 'email_alias_held',
      message: expect.stringMatching(
        /^This name belonged to a deleted project and is held for its former owner until \d{4}-\d{2}-\d{2}\.$/,
      ),
    });
    expect((await setAlias(claimant.jwt, own.id, 'wiki-mail')).status).toBe(409);
  });

  it('lets the former owner and platform administrators claim a held name', async () => {
    const formerOwner = await deleteNamedProject();
    expect((await createProject(formerOwner.jwt, 'team-wiki')).status).toBe(201);

    const admin = await createTestUser(env.db, 'admin', 'github', undefined, 'free', 'admin');
    const project = await createTestProject(env.db, admin.id, 'admin-app');
    expect((await setAlias(admin.jwt, project.id, 'wiki-mail')).status).toBe(200);
  });

  it('frees a name when its hold ends', async () => {
    await deleteNamedProject();
    await env.db.update(heldProjectNames).set({ held_until: '2020-01-01T00:00:00Z' });

    const claimant = await createTestUser(env.db, 'claimant');
    expect((await createProject(claimant.jwt, 'team-wiki')).status).toBe(201);
  });
});
