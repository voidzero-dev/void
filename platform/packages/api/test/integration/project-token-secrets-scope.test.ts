import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vite-plus/test';
import { savePlatformConnection } from '../../../../../packages/void/src/cli/platform-registry.ts';
import { runSecretCommand } from '../../../../../packages/void/src/cli/secret.ts';
import { defineEnv, string } from '../../../../../packages/void/src/runtime/env/public.ts';
import { getProjectSecrets } from '../../src/db.ts';
import app from '../../src/index.ts';
import { projectAuditEvents } from '../../src/schema.ts';
import {
  clearTables,
  createTestProject,
  createTestProjectSecret,
  createTestUser,
  mockCfApi,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const API_URL = 'http://localhost:8787';
const SECRET_VALUE = 'store-value-that-must-never-be-returned';

let env: TestEnv;
const roots: Array<string> = [];
const savedEnv = { ...process.env };

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(async () => {
  await teardownEnv();
});
beforeEach(async () => {
  await clearTables(env.db);
  defineEnv({ API_TOKEN: string(), WEBHOOK_SECRET: string(), KEEP_ME: string() });
  // The CLI talks to this API in-process: every request to API_URL is served by `app`.
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).origin !== API_URL) {
      throw new Error(`Unexpected request to ${request.url}`);
    }
    return app.fetch(request, env);
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  process.env = { ...savedEnv };
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function request(jwt: string, path: string, method = 'GET', body?: unknown) {
  return app.fetch(
    new Request(`${API_URL}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${jwt}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
  );
}

async function createToken(ownerJwt: string, projectId: string, body: Record<string, unknown>) {
  const response = await request(ownerJwt, `/projects/${projectId}/tokens`, 'POST', body);
  expect(response.status).toBe(201);
  return response.json<{ id: string; name: string; scopes: Array<string>; token: string }>();
}

/**
 * A fresh CI checkout running the CLI with a CI token, as the guide's recipe
 * does. `.void` is gitignored, so there is no project link: the project comes
 * from `VOID_PROJECT`, passed as `--project`.
 */
function ciCheckout(project: { slug: string }, token: string): string {
  const root = mkdtempSync(join(tmpdir(), 'void-token-secrets-'));
  roots.push(root);
  writeFileSync(join(root, 'env.ts'), 'export {};\n');
  // What `void connect "$VOID_API_URL" --no-login` saves in a fresh CI environment.
  process.env.VOID_PLATFORM_REGISTRY_DIR = join(root, 'platforms');
  savePlatformConnection({
    accountId: null,
    apiUrl: API_URL,
    applicationDomain: null,
    displayName: 'Test platform',
    installationId: null,
    kind: 'connected',
    proxyUrl: null,
  });
  process.env.VOID_TOKEN = token;
  process.env.VOID_API_URL = API_URL;
  process.env.VOID_PROJECT = project.slug;
  process.env.CI = 'true';
  return root;
}

async function secretNames(projectId: string) {
  return (await getProjectSecrets(env.db, projectId)).map((secret) => secret.name);
}

it('lets a secrets-scoped token put, sync and delete through the CLI, keeping secrets missing from the sync file', async () => {
  const owner = await createTestUser(env.db, 'scope-owner');
  const project = await createTestProject(env.db, owner.id, 'scoped-secrets');
  await createTestProjectSecret(env.db, env, project.id, 'KEEP_ME', 'set-by-a-person');
  const credential = await createToken(owner.jwt, project.id, {
    name: 'store-sync',
    scopes: ['secrets'],
  });
  expect(credential.scopes).toEqual(['secrets']);
  const root = ciCheckout(project, credential.token);

  await runSecretCommand(root, {
    action: 'put',
    name: 'API_TOKEN',
    value: SECRET_VALUE,
    projectName: process.env.VOID_PROJECT,
  });
  const file = join(root, 'from-store.env');
  writeFileSync(file, `API_TOKEN=${SECRET_VALUE}-2\nWEBHOOK_SECRET=${SECRET_VALUE}-3\n`);
  await runSecretCommand(root, {
    action: 'sync',
    file,
    projectName: process.env.VOID_PROJECT,
    yes: true,
  });
  // A partial read from the store: the file lacks KEEP_ME and API_TOKEN.
  writeFileSync(file, `WEBHOOK_SECRET=${SECRET_VALUE}-4\n`);
  await runSecretCommand(root, {
    action: 'sync',
    file,
    projectName: process.env.VOID_PROJECT,
    yes: true,
  });
  expect(await secretNames(project.id)).toEqual(['API_TOKEN', 'KEEP_ME', 'WEBHOOK_SECRET']);

  await runSecretCommand(root, {
    action: 'delete',
    name: 'WEBHOOK_SECRET',
    projectName: process.env.VOID_PROJECT,
  });
  expect(await secretNames(project.id)).toEqual(['API_TOKEN', 'KEEP_ME']);

  // Every write is audited as the issuing owner, naming the token.
  const audit = await env.db
    .select()
    .from(projectAuditEvents)
    .where(eq(projectAuditEvents.project_id, project.id));
  const byToken = { credential: { id: credential.id, name: 'store-sync' } };
  expect(
    audit.map((event) => ({
      action: event.action,
      actor: [event.actor_kind, event.actor_user_id, event.actor_role],
      details: event.details,
    })),
  ).toEqual(
    expect.arrayContaining(
      [
        ['secret_set', 'API_TOKEN'],
        ['secret_set', 'API_TOKEN'],
        ['secret_set', 'WEBHOOK_SECRET'],
        ['secret_set', 'WEBHOOK_SECRET'],
        ['secret_deleted', 'WEBHOOK_SECRET'],
      ].map(([action, secret]) => ({
        action,
        actor: ['user', owner.id, 'owner'],
        details: { secret, ...byToken },
      })),
    ),
  );
  expect(audit.filter((event) => event.details.credential)).toHaveLength(5);
  expect(JSON.stringify(audit)).not.toContain(SECRET_VALUE);

  // Write-only: the token sees names, never a value.
  const listed = await request(credential.token, `/projects/${project.id}/secrets`);
  expect(listed.status).toBe(200);
  expect(await listed.json()).toEqual([{ name: 'API_TOKEN' }, { name: 'KEEP_ME' }]);
  for (const path of [`/projects/${project.id}/secrets/API_TOKEN`, `/projects/${project.id}/env`]) {
    const read = await request(credential.token, path);
    expect(read.status).toBe(403);
    expect(await read.text()).not.toContain(SECRET_VALUE);
  }
});

it('refuses a secrets token on the deploy endpoints and points at a deploy token, while a deploy token still deploys', async () => {
  const owner = await createTestUser(env.db, 'two-token-owner');
  const project = await createTestProject(env.db, owner.id, 'two-tokens');
  mockCfApi();
  const secrets = await createToken(owner.jwt, project.id, { scopes: ['secrets'] });
  const deploy = await createToken(owner.jwt, project.id, {});
  // Runtimes before secrets tokens accept only the `deploy` audience for CI
  // credentials, so after a platform rollback a secrets token is rejected
  // rather than treated as a deploy token.
  const audience = (token: string) =>
    (
      JSON.parse(atob(token.split('.')[1].replaceAll('-', '+').replaceAll('_', '/'))) as {
        aud: string;
      }
    ).aud;
  expect([audience(secrets.token), audience(deploy.token)]).toEqual(['project-secrets', 'deploy']);
  const upload = {
    modules: [{ name: 'index.js', size: 18, sha256: 'a'.repeat(64) }],
  };

  // Enough to find the project and manage its secrets.
  for (const path of [
    '/projects',
    `/projects/resolve?slug=${project.slug}`,
    `/projects/${project.id}`,
    `/projects/${project.id}/secrets`,
  ]) {
    expect((await request(secrets.token, path)).status).toBe(200);
  }

  const deployCalls: Array<[string, string, unknown?]> = [
    ['POST', 'deploy', {}],
    ['POST', 'deploy/preflight', {}],
    ['POST', 'deploy/upload-urls', {}],
    ['POST', 'deploy/worker-upload-urls', upload],
    ['POST', 'database', {}],
    ['POST', 'prerender-token', {}],
    ['GET', 'resources'],
    ['GET', 'deployments'],
    ['GET', 'security'],
  ];
  for (const [method, path, body] of deployCalls) {
    const response = await request(secrets.token, `/projects/${project.id}/${path}`, method, body);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'forbidden',
      message:
        "This is a secrets token: it can only list, set and delete this project's secrets. To deploy, use a deploy token from `void project token create` without --allow secrets.",
    });
  }

  const uploads = await request(
    deploy.token,
    `/projects/${project.id}/deploy/worker-upload-urls`,
    'POST',
    upload,
  );
  expect(uploads.status).toBe(200);
  const finalize = await request(deploy.token, `/projects/${project.id}/deploy`, 'POST', {});
  expect(finalize.status).not.toBe(403);
});

it('keeps a secrets-scoped token to its own project', async () => {
  const owner = await createTestUser(env.db, 'two-project-owner');
  const project = await createTestProject(env.db, owner.id, 'token-home');
  const other = await createTestProject(env.db, owner.id, 'token-elsewhere');
  await createTestProjectSecret(env.db, env, other.id, 'API_TOKEN', 'other-project-value');
  const { token } = await createToken(owner.jwt, project.id, { scopes: ['secrets'] });

  const own = await request(token, `/projects/${project.id}/secrets/API_TOKEN`, 'PUT', {
    value: SECRET_VALUE,
  });
  expect(own.status).toBe(200);

  const before = await getProjectSecrets(env.db, other.id);
  for (const method of ['PUT', 'DELETE']) {
    const response = await request(
      token,
      `/projects/${other.id}/secrets/API_TOKEN`,
      method,
      method === 'PUT' ? { value: 'overwritten' } : undefined,
    );
    expect(response.status).toBe(403);
  }
  expect(await getProjectSecrets(env.db, other.id)).toEqual(before);
});

it('rejects secret writes from a token created without the secrets scope', async () => {
  const owner = await createTestUser(env.db, 'deploy-only-owner');
  const project = await createTestProject(env.db, owner.id, 'deploy-only');
  await createTestProjectSecret(env.db, env, project.id, 'API_TOKEN', 'set-by-a-person');
  const credential = await createToken(owner.jwt, project.id, { name: 'deploy' });
  expect(credential.scopes).toEqual([]);

  const before = await getProjectSecrets(env.db, project.id);
  for (const method of ['PUT', 'DELETE']) {
    const response = await request(
      credential.token,
      `/projects/${project.id}/secrets/API_TOKEN`,
      method,
      method === 'PUT' ? { value: SECRET_VALUE } : undefined,
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'forbidden',
      message:
        'This credential cannot change secrets. Ask the project owner for a token created with `void project token create --allow secrets`.',
    });
  }
  expect(await getProjectSecrets(env.db, project.id)).toEqual(before);
});

it('carries the secrets scope over when a token is renewed, and rejects unknown scopes', async () => {
  const owner = await createTestUser(env.db, 'renew-owner');
  const project = await createTestProject(env.db, owner.id, 'renewed-scope');
  const credential = await createToken(owner.jwt, project.id, { scopes: ['secrets'] });

  const renewed = await request(
    owner.jwt,
    `/projects/${project.id}/tokens/${credential.id}/renew`,
    'POST',
    { expiresInDays: 7 },
  );
  expect(renewed.status).toBe(200);
  const replacement = await renewed.json<{ token: string; scopes: Array<string> }>();
  expect(replacement.scopes).toEqual(['secrets']);
  const put = await request(replacement.token, `/projects/${project.id}/secrets/API_TOKEN`, 'PUT', {
    value: SECRET_VALUE,
  });
  expect(put.status).toBe(200);

  const invalid = await request(owner.jwt, `/projects/${project.id}/tokens`, 'POST', {
    scopes: ['members'],
  });
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toEqual({ error: 'scopes must be a list of: secrets' });
});
