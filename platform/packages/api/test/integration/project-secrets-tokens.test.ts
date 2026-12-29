import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { and, eq, isNull } from 'drizzle-orm';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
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
import { importLegacyAuthentication } from '../../src/auth/configuration.ts';
import { getProjectSecrets } from '../../src/db.ts';
import { app } from '../../src/index.ts';
import { readProjectAuditLog } from '../../src/project-audit.ts';
import { deployments, platformAuthSettings, projectCredentials, users } from '../../src/schema.ts';
import {
  clearTables,
  createOperatorToken,
  createTestCiCredential,
  createTestDeployment,
  createTestProject,
  createTestUser,
  mockCfApi,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const ENDED =
  'This project token has expired or been revoked. Ask the project owner to issue a new one.';
const DEPLOY_ONLY =
  'This project token can only deploy. To set secrets, ask the project owner to create a token with `void project token create --secrets`.';
const secretsOnly = (slug: string) =>
  `This project token can only set the secrets of ${slug}, with \`void secret put\` or \`void secret sync\` from a version of Void that supports it. To deploy, create a token with \`void project token create\`. For anything else, sign in with your account.`;

let env: TestEnv;
let owner: Awaited<ReturnType<typeof createTestUser>>;
let project: { id: string; slug: string };

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(teardownEnv);
beforeEach(async () => {
  await clearTables(env.db);
  owner = await createTestUser(env.db, 'jun');
  project = await createTestProject(env.db, owner.id, 'storefront');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function call(method: string, path: string, token: string, body?: unknown) {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    env,
  );
}

const setSecret = (token: string, name = 'STRIPE_KEY', named: string = project.id) =>
  call('PUT', `/projects/${named}/secrets/${name}`, token, { value: 'new-value' });

type IssuedToken = { id: string; token: string; name: string; scopes: Array<string> };

async function createToken(scope: 'deploy' | 'secrets', name?: string): Promise<IssuedToken> {
  const path = `/projects/${project.id}/tokens${scope === 'secrets' ? '/secrets' : ''}`;
  const response = await call('POST', path, owner.jwt, {
    name,
    expiresInDays: 90,
  });
  expect(response.status).toBe(201);
  return response.json<IssuedToken>();
}

/** A request that waits for its body after the API has checked its token. */
function pausedCall(method: string, path: string, token: string) {
  let send!: (body: unknown) => void;
  let admitted!: () => void;
  const reading = new Promise<void>((resolve) => {
    admitted = resolve;
  });
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const sent = new Promise<unknown>((resolve) => {
          send = resolve;
        });
        admitted();
        controller.enqueue(new TextEncoder().encode(JSON.stringify(await sent)));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const request = new Request(`http://localhost${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body,
    duplex: 'half',
  } as RequestInit);
  const response = Promise.resolve(app.fetch(request, env));
  return {
    admitted: reading,
    finish: (value: unknown) => {
      send(value);
      return response;
    },
  };
}

async function transferProject() {
  const admin = await createTestUser(env.db, 'mira', 'github', undefined, 'free', 'admin');
  const next = await createTestUser(env.db, 'noor');
  const transfer = await call(
    'POST',
    `/operator/v1/projects/${project.id}/owner`,
    await createOperatorToken(env.db, admin),
    { userId: next.id },
  );
  expect(transfer.status, await transfer.clone().text()).toBe(200);
}

const secretNames = async (id = project.id) =>
  (await getProjectSecrets(env.db, id)).map(({ name }) => name);

describe('a project token that sets secrets', () => {
  it('sets a secret of its project, named by ID or by slug', async () => {
    const issued = await createToken('secrets', 'secrets-job');
    expect(issued).toMatchObject({ name: 'secrets-job', scopes: ['secrets'] });
    expect((await setSecret(issued.token)).status).toBe(200);
    expect((await setSecret(issued.token, 'SMTP_PASSWORD', project.slug)).status).toBe(200);
    expect(await secretNames()).toEqual(['SMTP_PASSWORD', 'STRIPE_KEY']);

    const { entries } = await readProjectAuditLog(env.db, project.id, {
      page: 1,
      limit: 10,
      offset: 0,
    });
    expect(entries).toHaveLength(2);
    expect(entries[1]).toMatchObject({
      action: 'secret_set',
      actor_kind: 'user',
      actor_user_id: owner.id,
      details: { secret: 'STRIPE_KEY', projectToken: { id: issued.id, name: 'secrets-job' } },
    });
    expect(JSON.stringify(entries)).not.toContain('new-value');
  });

  it('names no token in the audit log when a signed-in user sets a secret', async () => {
    expect((await setSecret(owner.jwt)).status).toBe(200);
    const page = { page: 1, limit: 10, offset: 0 };
    const { entries } = await readProjectAuditLog(env.db, project.id, page);
    expect(entries[0].details).toEqual({ secret: 'STRIPE_KEY' });
  });

  it('reaches no other route', async () => {
    mockCfApi();
    const { token } = await createToken('secrets');
    const routes = new Set(
      app.routes
        .filter(({ path }) => /^\/(?:projects|project-invitations|me|usage)(?:\/|$)/.test(path))
        .map(({ method, path }) => `${method === 'ALL' ? 'GET' : method} ${path}`),
    );
    expect(routes.size).toBeGreaterThan(80);
    const reached: Array<string> = [];
    for (const route of routes) {
      const [method, pattern] = route.split(' ');
      for (const named of [project.id, project.slug]) {
        const path = pattern
          .replace(/:(?:id|projectId)\b/, named)
          .replace('*', 'probe')
          .replaceAll(/:[A-Za-z]+/g, 'VOID_PROBE');
        const response = await call(method, path, token, method === 'GET' ? undefined : {});
        const body = await response.json<{ message?: string }>();
        if (response.status !== 403 || !body.message?.startsWith(secretsOnly(project.slug))) {
          reached.push(`${route} ${response.status}`);
        }
      }
    }
    // An empty body is refused by the route itself.
    expect(reached).toEqual(Array(2).fill('PUT /projects/:id/secrets/:name 400'));
    expect(await secretNames()).toEqual([]);
  });

  it('is refused for another project of the same owner', async () => {
    const other = await createTestProject(env.db, owner.id, 'reports');
    const { token } = await createToken('secrets');
    for (const named of [other.id, other.slug]) {
      const response = await setSecret(token, 'STRIPE_KEY', named);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ message: secretsOnly('storefront') });
    }
    expect(await secretNames(other.id)).toEqual([]);
  });

  it('explains an invalid secret name', async () => {
    const { token } = await createToken('secrets');
    const response = await setSecret(token, 'stripe-key');
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_secret_name' });
  });

  it('keeps active tokens visible past a full page of newer revoked tokens', async () => {
    const deploy = await createToken('deploy', 'ci');
    const revoked = new Date(Date.now() + 1000).toISOString();
    await env.db.insert(projectCredentials).values(
      Array.from({ length: 101 }, (_, i): typeof projectCredentials.$inferInsert => ({
        id: `history-${i}`,
        token_hash: `hash-${i}`,
        project_id: project.id,
        issued_by: owner.id,
        name: `job-${i}`,
        kind: i < 99 ? 'ci' : 'secrets',
        scopes: i < 99 ? ['deploy'] : ['secrets'],
        created_at: revoked,
        revoked_at: revoked,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      })),
    );
    const list = await call(
      'GET',
      `/projects/${project.id}/tokens?scopes=deploy,secrets`,
      owner.jwt,
    );
    const tokens = await list.json<Array<IssuedToken>>();
    expect(tokens.some(({ id }) => id === deploy.id)).toBe(true);
    expect(tokens).toHaveLength(101);
  });

  it('is listed, keeps its scope when renewed, and ends when renewed or revoked', async () => {
    const deploy = await createToken('deploy', 'ci');
    const first = await createToken('secrets', 'secrets-job');
    const renewal = await call(
      'POST',
      `/projects/${project.id}/tokens/${first.id}/renew?scopes=deploy,secrets`,
      owner.jwt,
      { expiresInDays: 90 },
    );
    expect(renewal.status).toBe(200);
    const second = await renewal.json<IssuedToken>();
    expect(second).toMatchObject({ name: 'secrets-job', scopes: ['secrets'] });

    const path = `/projects/${project.id}/tokens?scopes=deploy,secrets`;
    const list = await call('GET', path, owner.jwt);
    const listed = await list.json<Array<IssuedToken & { revokedAt: string | null }>>();
    expect(
      Object.fromEntries(listed.map((row) => [row.id, [row.scopes, row.revokedAt !== null]])),
    ).toEqual({
      [deploy.id]: [['deploy'], false],
      [first.id]: [['secrets'], true],
      [second.id]: [['secrets'], false],
    });

    expect((await setSecret(second.token)).status).toBe(200);
    const revoked = await call('DELETE', `/projects/${project.id}/tokens/${second.id}`, owner.jwt);
    expect(revoked.status).toBe(200);
    for (const { token } of [first, second]) {
      const response = await setSecret(token, 'SMTP_PASSWORD');
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({
        error: 'deploy_credential_revoked',
        message: ENDED,
      });
    }
    expect(await secretNames()).toEqual(['STRIPE_KEY']);
  });

  it('ends when it expires', async () => {
    const { id, token } = await createToken('secrets');
    await env.db
      .update(projectCredentials)
      .set({ expires_at: new Date(Date.now() - 1).toISOString() })
      .where(eq(projectCredentials.id, id));
    const response = await setSecret(token);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ message: ENDED });
    expect(await secretNames()).toEqual([]);
  });

  it('ends when the project gets another owner', async () => {
    const { token } = await createToken('secrets');
    await transferProject();
    const response = await setSecret(token);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ message: ENDED });
    expect(await secretNames()).toEqual([]);
  });

  it('is refused while its owner is suspended', async () => {
    const { token } = await createToken('secrets');
    const suspend = (reason: string | null) =>
      env.db.update(users).set({ suspended_reason: reason }).where(eq(users.id, owner.id));
    await suspend('administrator');
    const response = await setSecret(token);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'account_suspended' });
    expect(await secretNames()).toEqual([]);
    await suspend(null);
    expect((await setSecret(token)).status).toBe(200);
  });

  it('sets no secret during a deployment', async () => {
    const { token } = await createToken('secrets');
    const pending = await createTestDeployment(env.db, project.id, 'pending');
    await env.db
      .update(deployments)
      .set({ status: 'pending' })
      .where(eq(deployments.id, pending.id));
    const cloudflare = mockCfApi();
    const response = await setSecret(token);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: 'deployment_in_progress',
      deployment: pending.id,
    });
    expect(cloudflare).not.toHaveBeenCalled();
    expect(await secretNames()).toEqual([]);
  });

  it.each([
    ['revoked', 'DELETE', ''],
    ['renewed', 'POST', '/renew?scopes=deploy,secrets'],
  ])('sets no secret when it is %s after the request was admitted', async (_, method, action) => {
    const { id, token } = await createToken('secrets');
    const paused = pausedCall('PUT', `/projects/${project.id}/secrets/STRIPE_KEY`, token);
    await paused.admitted;
    const path = `/projects/${project.id}/tokens/${id}${action}`;
    expect((await call(method, path, owner.jwt)).status).toBe(200);
    const response = await paused.finish({ value: 'new-value' });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ message: ENDED });
    expect(await secretNames()).toEqual([]);
  });

  it('sets no secret when the project gets another owner after the request was admitted', async () => {
    const { token } = await createToken('secrets');
    const paused = pausedCall('PUT', `/projects/${project.id}/secrets/STRIPE_KEY`, token);
    await paused.admitted;
    await transferProject();
    const response = await paused.finish({ value: 'new-value' });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ message: ENDED });
    expect(await secretNames()).toEqual([]);
    const page = { page: 1, limit: 10, offset: 0 };
    const { entries } = await readProjectAuditLog(env.db, project.id, page);
    expect(entries.map(({ action }) => action)).toEqual(['owner_changed']);
  });

  it('is hidden from a CLI that calls every token a deploy token', async () => {
    const deploy = await createToken('deploy', 'ci');
    const { id, token } = await createToken('secrets', 'secrets-job');
    const path = `/projects/${project.id}/tokens`;
    const list = await call('GET', path, owner.jwt);
    expect((await list.json<Array<IssuedToken>>()).map((row) => row.id)).toEqual([deploy.id]);

    const renewal = await call('POST', `${path}/${id}/renew`, owner.jwt, {});
    expect(renewal.status).toBe(426);
    expect(await renewal.json()).toMatchObject({
      error: 'cli_outdated',
      message: expect.stringContaining('The token still works.'),
    });
    expect((await setSecret(token)).status).toBe(200);
    expect((await call('POST', `${path}/${deploy.id}/renew`, owner.jwt, {})).status).toBe(200);
  });
});

describe('a project token that deploys', () => {
  it('connects no database when it is revoked after the request was admitted', async () => {
    const { id, token } = await createToken('deploy');
    const cloudflare = mockCfApi();
    const paused = pausedCall('POST', `/projects/${project.id}/database`, token);
    await paused.admitted;
    const path = `/projects/${project.id}/tokens/${id}`;
    expect((await call('DELETE', path, owner.jwt)).status).toBe(200);
    const response = await paused.finish({ connectionString: 'postgres://u:p@db.example.com/app' });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ message: ENDED });
    expect(cloudflare).not.toHaveBeenCalled();
  });

  it('is created without a scope', async () => {
    const issued = await createToken('deploy');
    expect(issued).toMatchObject({ name: 'CI deploy', scopes: ['deploy'] });
    expect((await call('GET', `/projects/${project.id}/secrets`, issued.token)).status).toBe(200);
  });

  it('sets no secret, and says which token does', async () => {
    const { token } = await createToken('deploy');
    for (const named of [project.id, project.slug]) {
      const response = await setSecret(token, 'STRIPE_KEY', named);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: 'forbidden', message: DEPLOY_ONLY });
    }
    expect(await secretNames()).toEqual([]);
  });

  it('does not name its project by slug', async () => {
    const { token } = await createToken('deploy');
    expect((await call('GET', `/projects/${project.slug}`, token)).status).toBe(403);
    expect((await call('GET', `/projects/${project.id}`, token)).status).toBe(200);
  });
});

describe('a signed-in owner whose project gets another owner while a request waits', () => {
  it.each([
    ['PUT', 'secrets/STRIPE_KEY', 'secret_set'],
    ['POST', 'database', 'database_url_set'],
    ['PUT', 'database-url', 'database_url_set'],
  ])('%s /%s is recorded with the role they have now', async (method, route, action) => {
    mockCfApi();
    const paused = pausedCall(method, `/projects/${project.id}/${route}`, owner.jwt);
    await paused.admitted;
    await transferProject();
    const connectionString = 'postgres://user:password@db.example.com/app';
    const response = await paused.finish({ value: 'new-value', connectionString });
    expect(response.status, await response.clone().text()).toBe(200);
    const page = { page: 1, limit: 10, offset: 0 };
    const { entries } = await readProjectAuditLog(env.db, project.id, page);
    expect(entries.find((entry) => entry.action === action)).toMatchObject({
      actor_user_id: owner.id,
      actor_role: 'admin',
    });
  });
});

/** The built CLI against the API, as a CI job runs it. */
// Each test starts the CLI several times.
describe('the CLI', { timeout: 60_000 }, () => {
  const voidPackage = fileURLToPath(new URL('../../../../../packages/void', import.meta.url));
  const cli = join(voidPackage, 'dist/cli/cli.mjs');
  const access = { id: 'service-token-id', secret: 'service-token-secret' };
  const issuer = 'https://company.cloudflareaccess.com';
  const temporary: Array<string> = [];
  // The CLI sends Access credentials only over HTTPS, so a preload sends this origin to the server.
  const origin = 'https://platform.example.com';
  let server: Server;
  let address: string;
  let requests: Array<string>;
  /** Answers instead of the API, as an older platform would. */
  let olderPlatform:
    | ((path: string, method?: string) => Promise<Response> | Response | undefined)
    | undefined;
  /** Signs what Cloudflare Access adds to an admitted request; null without Access in front. */
  let signAssertion: (() => Promise<string>) | null;

  beforeAll(async () => {
    server = createServer(async (incoming, outgoing) => {
      const path = incoming.url ?? '/';
      requests.push(`${incoming.method} ${path}`);
      const chunks: Array<Uint8Array> = [];
      for await (const chunk of incoming) {
        chunks.push(chunk as Uint8Array);
      }
      const headers = new Headers(incoming.headers as Record<string, string>);
      let response: Response;
      if (
        signAssertion &&
        (headers.get('CF-Access-Client-Id') !== access.id ||
          headers.get('CF-Access-Client-Secret') !== access.secret)
      ) {
        response = new Response('Forbidden', { status: 403 });
      } else {
        if (signAssertion) {
          headers.set('Cf-Access-Jwt-Assertion', await signAssertion());
        }
        response =
          (await olderPlatform?.(path, incoming.method)) ??
          (await app.fetch(
            new Request(`${origin}${path}`, {
              method: incoming.method,
              headers,
              ...(chunks.length ? { body: await new Blob(chunks as Array<BlobPart>).text() } : {}),
            }),
            { ...env, PROXY_URL: 'https://proxy.example.com' },
          ));
      }
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(await response.text());
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
    });
  });

  beforeEach(() => {
    requests = [];
    olderPlatform = undefined;
    signAssertion = null;
  });

  afterEach(async () => {
    for (const directory of temporary.splice(0)) {
      await rm(directory, { recursive: true, force: true });
    }
  });

  /** A fresh checkout with no project link and no saved login. */
  async function checkout() {
    const directory = await mkdtemp(join(tmpdir(), 'void-secrets-token-'));
    temporary.push(directory);
    const root = join(directory, 'app');
    await mkdir(join(root, 'node_modules'), { recursive: true });
    await symlink(voidPackage, join(root, 'node_modules/void'), 'junction');
    await writeFile(join(root, 'package.json'), '{"name":"storefront","type":"module"}');
    await writeFile(
      join(root, 'env.ts'),
      `import { defineEnv, string } from 'void/env';
export default defineEnv({ STRIPE_KEY: string(), SMTP_PASSWORD: string(), CRM_TOKEN: string() });
`,
    );
    const preload = join(directory, 'platform.mjs');
    await writeFile(
      preload,
      `const send = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const response = await send(String(url).replace(${JSON.stringify(origin)}, ${JSON.stringify(address)}), init);
  return Object.defineProperty(response, 'url', { value: String(url) });
};
`,
    );
    const file = join(directory, 'production.env');
    await writeFile(file, 'STRIPE_KEY=sk-value\nSMTP_PASSWORD=smtp-value\n');
    const run = (
      args: Array<string>,
      token: string | undefined,
      options: { input?: string; environment?: Record<string, string> } = {},
    ) =>
      new Promise<{ code: number | null; output: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [cli, ...args], {
          cwd: root,
          timeout: 30_000,
          env: {
            PATH: process.env.PATH,
            HOME: directory,
            USERPROFILE: directory,
            CI: '1',
            NO_COLOR: '1',
            NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
            VOID_API_URL: origin,
            VOID_PLATFORM_REGISTRY_DIR: join(directory, 'platforms'),
            ...(token ? { VOID_TOKEN: token } : {}),
            ...options.environment,
          },
        });
        let output = '';
        child.stdout.on('data', (data) => {
          output += String(data);
        });
        child.stderr.on('data', (data) => {
          output += String(data);
        });
        child.on('error', reject);
        child.on('close', (code) => {
          resolve({ code, output });
        });
        child.stdin.end(options.input);
      });
    return { file, run };
  }

  it('creates the token, sets secrets with it, renews and revokes it', async () => {
    const { file, run } = await checkout();
    expect(await run(['connect', origin, '--no-login'], undefined)).toMatchObject({ code: 0 });
    const target = ['--project', 'storefront'];
    const create = ['project', 'token', 'create', ...target, '--expires-in', '90'];

    const created = await run([...create, '--name', 'secrets-job', '--secrets'], owner.jwt);
    expect(created, created.output).toMatchObject({ code: 0 });
    expect(created.output).toMatch(/Token \S+ is valid until \d{4}-\d{2}-\d{2}\.\n/);
    expect(created.output).toContain('Can    set the secrets of storefront');
    expect(created.output).toContain('Can’t  read or delete them, or deploy');
    expect(created.output).toContain(`VOID_API_URL=${origin}`);
    expect(created.output).toContain('✓ Project token created.');
    expect(created.output).not.toMatch(/deploy (?:credential|access)/);
    const token = /VOID_TOKEN=(void_p_\S+)/.exec(created.output)![1];

    requests = [];
    const synced = await run(['secret', 'sync', file, ...target, '--yes'], token);
    expect(synced, synced.output).toMatchObject({ code: 0 });
    expect(synced.output).toContain('✓ Synced 2 secrets.');
    expect(requests.sort()).toEqual([
      'GET /.well-known/void-platform',
      'PUT /projects/storefront/secrets/SMTP_PASSWORD',
      'PUT /projects/storefront/secrets/STRIPE_KEY',
    ]);
    const put = await run(['secret', 'put', 'CRM_TOKEN', ...target], token, { input: 'crm-value' });
    expect(put, put.output).toMatchObject({ code: 0 });
    expect(await secretNames()).toEqual(['CRM_TOKEN', 'SMTP_PASSWORD', 'STRIPE_KEY']);
    for (const args of [
      ['secret', 'list'],
      ['secret', 'delete', 'CRM_TOKEN'],
    ]) {
      const refused = await run([...args, ...target], token);
      expect(refused.code).toBe(1);
      expect(refused.output.replaceAll(/\s+/g, ' ')).toContain(secretsOnly('storefront'));
    }

    const deploys = await run([...create, '--name', 'ci'], owner.jwt);
    expect(deploys.output).toMatch(/Token \S+ is valid until/);
    expect(deploys.output).toContain('✓ Project token created.');
    expect(deploys.output).not.toMatch(/credential/i);
    const listed = await run(['project', 'token', 'list', ...target], owner.jwt);
    expect(listed.output).toMatch(/id +status +expires +can +name/);
    expect(listed.output).toMatch(/active +\d{4}-\d{2}-\d{2} +secrets +secrets-job/);
    expect(listed.output).toMatch(/active +\d{4}-\d{2}-\d{2} +deploy +ci/);

    const [{ id }] = await env.db
      .select()
      .from(projectCredentials)
      .where(eq(projectCredentials.name, 'secrets-job'));
    const renewed = await run(['project', 'token', 'renew', id, ...target], owner.jwt);
    expect(renewed, renewed.output).toMatchObject({ code: 0 });
    expect(renewed.output).toContain('Can    set the secrets of storefront');

    const replacement = /VOID_TOKEN=(void_p_\S+)/.exec(renewed.output)![1];
    const sync = ['secret', 'sync', file, ...target, '--yes'];
    expect(await run(sync, replacement)).toMatchObject({ code: 0 });

    const [{ id: replacementId }] = await env.db
      .select()
      .from(projectCredentials)
      .where(
        and(eq(projectCredentials.name, 'secrets-job'), isNull(projectCredentials.revoked_at)),
      );
    const revoked = await run(['project', 'token', 'revoke', replacementId, ...target], owner.jwt);
    expect(revoked, revoked.output).toMatchObject({ code: 0 });
    for (const old of [token, replacement]) {
      const ended = await run(sync, old);
      expect(ended.code).toBe(1);
      expect(ended.output.replaceAll(/\s+/g, ' ')).toContain(`secret: ${ENDED}`);
    }
  });

  it('sets secrets through Cloudflare Access with a service token', async () => {
    const { token } = await createToken('secrets');
    const pair = await generateKeyPair('RS256', { extractable: true });
    const jwk = {
      ...(await exportJWK(pair.publicKey)),
      alg: 'RS256',
      kid: 'company-key',
      use: 'sig',
    };
    await importLegacyAuthentication(env.db, env);
    await env.db.update(platformAuthSettings).set({
      protection: {
        teamDomain: issuer,
        applications: [
          { origin, audience: 'api-aud' },
          { origin: 'https://proxy.example.com', audience: 'proxy-aud' },
        ],
      },
      admission: { mode: 'company', access: true, connections: [] },
    });
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      if (String(input) === `${issuer}/cdn-cgi/access/certs`) {
        return Response.json({ keys: [jwk] });
      }
      throw new Error('Unexpected outbound request');
    });
    signAssertion = () =>
      new SignJWT({ type: 'app', common_name: 'ci.access' })
        .setIssuer(issuer)
        .setAudience('api-aud')
        .setSubject('')
        .setIssuedAt()
        .setExpirationTime('5m')
        .setProtectedHeader({ alg: 'RS256', kid: 'company-key' })
        .sign(pair.privateKey);
    const environment = {
      VOID_ACCESS_ORIGIN: origin,
      CF_ACCESS_CLIENT_ID: access.id,
      CF_ACCESS_CLIENT_SECRET: access.secret,
    };
    const { file, run } = await checkout();
    const connected = await run(['connect', origin, '--no-login'], token, { environment });
    expect(connected, connected.output).toMatchObject({ code: 0 });
    const args = ['secret', 'sync', file, '--project', 'storefront', '--yes'];
    const synced = await run(args, token, { environment });
    expect(synced, synced.output).toMatchObject({ code: 0 });
    expect(await secretNames()).toEqual(['SMTP_PASSWORD', 'STRIPE_KEY']);
    // The Access service token alone still sets nothing.
    expect((await run(args, undefined, { environment })).code).toBe(1);
  });

  it('creates no token when the request reaches an older platform', async () => {
    const { run } = await checkout();
    await run(['connect', origin, '--no-login'], undefined);
    // During an upgrade, discovery can come from the new version and this request reach the old one.
    olderPlatform = (path, method) => {
      if (method !== 'POST') {
        return;
      }
      return path === `/projects/${project.id}/tokens`
        ? call(method, path, owner.jwt, {})
        : new Response('404 Not Found', { status: 404 });
    };
    const { code, output } = await run(
      ['project', 'token', 'create', '--project', 'storefront', '--secrets', '--json'],
      owner.jwt,
    );
    expect(output).not.toContain('void_p_');
    expect(code).toBe(1);
    expect(output.replaceAll(/\s+/g, ' ')).toContain('Ask its administrator to upgrade with');
    expect(await env.db.select().from(projectCredentials)).toEqual([]);
  });

  it.each([
    [200, 'Void revoked it.'],
    [503, 'Revoke it now with `void project token revoke'],
  ])(
    'shows no token that deploys instead, when revoking it answers %i',
    async (status, expected) => {
      const { run } = await checkout();
      await run(['connect', origin, '--no-login'], undefined);
      olderPlatform = (path, method) => {
        if (method === 'POST') {
          return call(method, `/projects/${project.id}/tokens`, owner.jwt, {});
        }
        return method === 'DELETE' && status !== 200
          ? Response.json({ error: 'platform_disabled' }, { status })
          : undefined;
      };
      const { code, output } = await run(
        ['project', 'token', 'create', '--project', 'storefront', '--secrets', '--json'],
        owner.jwt,
      );
      expect(output).not.toContain('void_p_');
      expect(code).toBe(1);
      expect(output.replaceAll(/\s+/g, ' ')).toContain(expected);
      const [row] = await env.db.select().from(projectCredentials);
      expect(row.revoked_at !== null).toBe(status === 200);
    },
  );

  it.each([[{}], [[]], [null]])('shows no token when the platform answers %j', async (answer) => {
    const { run } = await checkout();
    await run(['connect', origin, '--no-login'], undefined);
    olderPlatform = (_, method) => (method === 'POST' ? Response.json(answer) : undefined);
    const { code, output } = await run(
      ['project', 'token', 'create', '--project', 'storefront', '--secrets'],
      owner.jwt,
    );
    expect(code).toBe(1);
    expect(output.replaceAll(/\s+/g, ' ')).toContain('The platform gave an unexpected answer');
    expect(output).not.toMatch(/undefined|null/);
  });

  it('says which command creates a token that sets secrets', async () => {
    const { run } = await checkout();
    await run(['connect', origin, '--no-login'], undefined);
    const { token } = await createTestCiCredential(env.db, {
      projectId: project.id,
      userId: owner.id,
    });
    const { code, output } = await run(
      ['secret', 'put', 'STRIPE_KEY=value', '--project', 'storefront'],
      token,
    );
    expect(code).toBe(1);
    expect(output).toContain('void project token create --secrets');
    expect(await secretNames()).toEqual([]);
  });
});
