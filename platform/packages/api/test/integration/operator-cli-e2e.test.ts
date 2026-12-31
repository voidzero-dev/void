import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY, projectBindingCatalog } from '@void/platform';
import type { PlatformCapabilities } from '@void/platform';
import { createDefaultPlanCatalog } from '@void/platform/plans';
import { ProxyKeyring } from '@void/platform/platform-key';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, onTestFinished, test, vi } from 'vite-plus/test';
import { savePlatformConnection } from '../../../../../packages/void/src/cli/platform-registry.ts';
import { aiLoggingKey } from '../../src/ai-logging-policy.ts';
import { createProject, getUser } from '../../src/db.ts';
import type { ApiEnv } from '../../src/env.ts';
import { app } from '../../src/index.ts';
import { readPlanCatalog, writePlanCatalog } from '../../src/plans.ts';
import { deriveAiUsageTag, deriveProxyToken } from '../../src/proxy-token.ts';
import { deployments, operatorEvents } from '../../src/schema.ts';
import {
  cfSuccess,
  clearTables,
  createTestProject,
  createTestUser,
  readBudgetNamespace,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { installPlatformRecord, saveSecurityPolicy } from './security-fixtures.ts';
import { createUsageCounterFixture } from './usage-counter-fixture.ts';

const cli = fileURLToPath(
  new URL('../../../../../packages/void/dist/cli/cli.mjs', import.meta.url),
);
let env: TestEnv;
let server: Server;
let origin: string;
let operatorToken: string;
let requests: number;

beforeAll(async () => {
  env = await setupEnv();
  server = createServer(async (incoming, outgoing) => {
    requests++;
    try {
      const parts: Array<Buffer> = [];
      for await (const part of incoming) {
        parts.push((Buffer as BufferConstructor).from(part));
      }
      const body = (Buffer as BufferConstructor).concat(parts);
      const response = await app.fetch(
        new Request(`${origin}${incoming.url}`, {
          method: incoming.method,
          headers: incoming.headers as Record<string, string>,
          ...(body.length ? { body } : {}),
        }),
        env,
      );
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end((Buffer as BufferConstructor).from(await response.arrayBuffer()));
    } catch (error) {
      outgoing.writeHead(500, { 'Content-Type': 'application/json' });
      outgoing.end(JSON.stringify({ error: 'fixture_failure', message: String(error) }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('No fixture port.');
  }
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  await teardownEnv();
});

beforeEach(async () => {
  requests = 0;
  await clearTables(env.db);
  env.USAGE_COUNTER = createUsageCounterFixture(env as unknown as ApiEnv['Bindings']);
  await env.ROUTING.put('signup:enabled', 'false');
  const admin = await createTestUser(
    env.db,
    'terminal-admin',
    'github',
    undefined,
    'free',
    'admin',
  );
  const response = await app.fetch(
    new Request(`${origin}/operator/v1/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.jwt}`, 'Content-Type': 'application/json' },
      body: '{}',
    }),
    env,
  );
  const session = await response.json<{ token: string }>();
  operatorToken = session.token;
});

function run(
  args: Array<string>,
  input?: string,
  environment: Record<string, string | undefined> = {},
) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'platform', ...args], {
      env: {
        ...process.env,
        VOID_API_URL: origin,
        VOID_OPERATOR_TOKEN: operatorToken,
        // `vp run` forces color; combining it with NO_COLOR emits a Node warning
        // on stderr and corrupts the JSON error response this fixture asserts.
        FORCE_COLOR: undefined,
        NO_COLOR: '1',
        ...environment,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error('Operator CLI fixture timed out.'));
    }, 15_000);
    child.stdout.on('data', (data) => {
      stdout += String(data);
    });
    child.stderr.on('data', (data) => {
      stderr += String(data);
    });
    child.on('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timeout);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

/** An installed platform with these features on, whose Workers didn't get the settings yet. */
async function installFeatures(
  capabilities: Partial<PlatformCapabilities>,
  answerCloudflare: (path: string, method: string) => Promise<Response> | Response,
): Promise<void> {
  const previous = env;
  env = {
    ...env,
    PLATFORM_INSTALLATION_ID: 'team-a1b2c3d4',
    PLATFORM_ZONE: JSON.stringify({ name: 'example.app', dedicated: true }),
    SANDBOX_CONCURRENCY_COUNTER: readBudgetNamespace().namespace,
    SITE_DOMAIN: 'example.app',
  } as TestEnv;
  await installPlatformRecord(env, 'team-a1b2c3d4', capabilities);
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const { url, method } = new Request(input, init);
    return answerCloudflare(new URL(url).pathname, method);
  });
  onTestFinished(async () => {
    vi.unstubAllGlobals();
    await env.ROUTING.delete(PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY);
    env = previous;
  });
}

test.each([
  ['pending_deployment', 'deployment_timed_out', 1, 'changed after the preview', []],
  ['deployment_timed_out', 'active', 0, 'already on', []],
  ['deployment_timed_out', 'deployment_timed_out', 0, 'Void set the fallback origin.', ['PUT']],
] as const)(
  'built CLI repairs custom domains only as its preview said: %s, then %s',
  async (shown, now, code, message, writes) => {
    let reads = 0;
    const sent: Array<string> = [];
    await installFeatures({ customDomains: true }, (path, method) => {
      if (!path.endsWith('/fallback_origin')) {
        return cfSuccess([]);
      }
      if (method !== 'GET') {
        sent.push(method);
        return cfSuccess({ origin: 'cname.example.app', status: 'active' });
      }
      reads++;
      return cfSuccess({ origin: 'cname.example.app', status: reads === 1 ? shown : now });
    });
    const output = await run(['feature', 'custom-domains', 'on', '--yes']);
    expect(output.code, output.stderr + output.stdout).toBe(code);
    expect(output.stdout + output.stderr).toContain(message);
    expect(sent).toEqual(writes);
  },
);

test('built CLI only says that custom domains are off when someone turned them off meanwhile', async () => {
  let reads = 0;
  await installFeatures({ customDomains: true }, async (path) => {
    if (!path.endsWith('/fallback_origin')) {
      return cfSuccess([]);
    }
    reads++;
    // The first read is for the preview.
    if (reads === 2) {
      await env.db.execute(sql`
        UPDATE __void_platform_installation SET lifecycle_manifest = jsonb_set(
          lifecycle_manifest, '{deployment,capabilities,customDomains}', 'false'
        )`);
    }
    return cfSuccess({ origin: 'cname.example.app', status: 'active' });
  });
  const output = await run(['feature', 'custom-domains', 'on', '--yes']);
  expect(output.code).toBe(1);
  const stderr = output.stderr.replaceAll(/\W+/g, ' ');
  expect(stderr).toContain('Custom domains are off now Void changed nothing');
  expect(stderr).not.toContain('Workers');
  const published = await env.ROUTING.get(PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY);
  expect(JSON.parse(published!)).toMatchObject({
    deployment: { capabilities: { customDomains: false } },
  });
});

test('built CLI publishes custom domains that are on while Cloudflare does not respond', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await installFeatures({ customDomains: true }, (path) =>
    path.endsWith('/fallback_origin')
      ? new Response('<html>Unavailable</html>', { status: 503 })
      : cfSuccess([]),
  );
  const published = () => env.ROUTING.get(PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY);
  const planned = await run(['feature', 'custom-domains', 'on', '--plan']);
  expect(planned.code).toBe(1);
  // The terminal's width breaks the lines.
  const oneLine = (text: string) => text.replaceAll(/\W+/g, ' ');
  expect(oneLine(planned.stderr)).toContain('Void doesn t know if it is cname example app');
  expect(await published()).toBeNull();

  const output = await run(['feature', 'custom-domains', 'on', '--yes']);
  expect(output.code).toBe(1);
  expect(oneLine(output.stderr)).toContain('and the platform s Workers have it now');
  expect(JSON.parse((await published())!)).toMatchObject({
    deployment: { capabilities: { customDomains: true } },
  });
});

test('built CLI publishes security audits that are already on', async () => {
  await installFeatures({ sandbox: true, securityAudits: true }, () => cfSuccess([]));
  await saveSecurityPolicy(env, { mode: 'all' });
  const output = await run(['feature', 'security-audits', 'on', '--yes']);
  expect(output.code, output.stderr + output.stdout).toBe(0);
  expect(output.stdout + output.stderr).toContain('already on');
  const published = await env.ROUTING.get(PLATFORM_REMOTE_INSTALLATION_MANIFEST_KEY);
  expect(JSON.parse(published!)).toMatchObject({
    deployment: { capabilities: { securityAudits: true } },
  });
});

test('built CLI previews, grants and revokes an approved project binding', async () => {
  const catalog = projectBindingCatalog([{ name: 'repository', service: 'bridge' }], []);
  const previous = env;
  env = {
    ...env,
    PLATFORM_INSTALLATION_ID: 'example',
    PLATFORM_PROJECT_BINDINGS: JSON.stringify(catalog),
    PLATFORM_BINDING_SERVICE: 'api',
  };
  onTestFinished(() => {
    env = previous;
  });
  const { id } = await createProject(env.db, (await createTestUser(env.db)).id, 'repository');
  async function command(...args: Array<string>) {
    const output = await run(['bindings', ...args, '--json']);
    expect(output.code, output.stderr + output.stdout).toBe(0);
    return JSON.parse(output.stdout) as { grants: Array<{ id: string }>; enabled: boolean };
  }
  await command('enable', '--yes');
  const grant = ['grant', catalog[0].id, id, 'REPO'];
  await command(...grant, '--plan');
  expect((await command('list')).grants).toHaveLength(0);
  await command(...grant, '--yes');
  const status = await command('list');
  expect(status.grants).toMatchObject([{ projectId: id, alias: 'REPO' }]);
  await command('revoke', status.grants[0].id, '--yes');
  expect((await command('list')).grants).toHaveLength(0);
  expect((await command('disable', '--yes')).enabled).toBe(false);
});

test('built CLI configures the logging policy enforced by the actual AI proxy', async () => {
  const proxyUrl = new URL('../../../proxy/src/index.ts', import.meta.url).href;
  const { default: proxy } = (await import(/* @vite-ignore */ proxyUrl)) as {
    default: { fetch(request: Request, env: unknown): Promise<Response> };
  };
  // Hosted Void Cloud does not set the uncached auth-database flag.
  const uncached = env.PLATFORM_AUTH_DATABASE_UNCACHED;
  delete env.PLATFORM_AUTH_DATABASE_UNCACHED;
  onTestFinished(() => {
    env.PLATFORM_AUTH_DATABASE_UNCACHED = uncached;
  });
  const owner = await createTestUser(env.db, 'ai-customer');
  const project = await createTestProject(env.db, owner.id, 'private-ai');
  const command = ['project', 'ai-logging', project.id, 'metadata'];
  const preview = await run([...command, '--plan', '--json']);
  expect(preview.code, preview.stderr).toBe(0);
  expect(JSON.parse(preview.stdout)).toMatchObject({ dryRun: true, mode: 'metadata' });
  const original = await run(['project', 'show', project.id, '--json']);
  expect(JSON.parse(original.stdout)).toMatchObject({ aiLogging: { mode: 'inherit' } });
  const saved = await run([...command, '--yes', '--json']);
  expect(saved.code, saved.stderr).toBe(0);
  expect(JSON.parse(saved.stdout)).toMatchObject({ mode: 'metadata' });
  // The proxy reads only the published ROUTING value, which the API wrote.
  expect(await env.ROUTING.get(aiLoggingKey(project.id))).toBe('metadata');

  const ai = {
    run: vi.fn(async () => ({ response: 'ok' })),
    models: vi.fn(),
    toMarkdown: vi.fn(),
    gateway: vi.fn(),
  };
  const api = {
    fetch: (input: string | Request, init?: RequestInit) =>
      app.fetch(new Request(input, init), env),
  };
  const aiToken = await deriveProxyToken(ProxyKeyring.fromRoot(env.JWT_SECRET), project.id, 1);
  const request = () =>
    new Request('https://ai-proxy/ai/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: project.id,
        aiToken,
        model: 'test-model',
        inputs: { prompt: 'private' },
        options: {
          gateway: { collectLog: true },
          extraHeaders: { 'cf-aig-collect-log-payload': 'true' },
        },
      }),
    });
  const bindings = {
    ...env,
    AI: ai,
    API: api as Fetcher,
    PLATFORM_PROXY_KEY: await ProxyKeyring.serialize(env.JWT_SECRET),
  };
  expect((await proxy.fetch(request(), bindings)).status).toBe(200);
  expect(ai.run).toHaveBeenLastCalledWith(
    'test-model',
    { prompt: 'private' },
    expect.objectContaining({
      gateway: {
        id: 'void',
        collectLog: true,
        metadata: {
          projectId: await deriveAiUsageTag(ProxyKeyring.fromRoot(env.JWT_SECRET), project.id),
        },
      },
      extraHeaders: { 'cf-aig-collect-log-payload': 'false' },
    }),
  );
  // A new policy applies without a deploy. Output wording and the KV cache time are
  // unit tested (operator-cli, proxy).
  const changed = await run(['project', 'ai-logging', project.id, 'off', '--yes', '--json']);
  expect(changed.code, changed.stderr).toBe(0);
  expect((await proxy.fetch(request(), bindings)).status).toBe(200);
  expect(ai.run).toHaveBeenLastCalledWith(
    'test-model',
    { prompt: 'private' },
    expect.objectContaining({
      gateway: expect.objectContaining({ collectLog: false }),
    }),
  );
  const audit = await run(['system', 'events', '--json']);
  expect(audit.code, audit.stderr).toBe(0);
  expect(JSON.stringify(JSON.parse(audit.stdout))).toContain(`projects/${project.id}/ai-logging`);
});

test('built CLI lists the features of a platform for someone who only connected to it', async () => {
  const previous = env;
  const home = await mkdtemp(join(tmpdir(), 'void-status-home-'));
  onTestFinished(async () => {
    env = previous;
    await rm(home, { recursive: true, force: true });
  });
  env = {
    ...env,
    PLATFORM_CAPABILITIES: JSON.stringify({
      ai: true,
      customDomains: false,
      email: false,
      githubActions: false,
      githubOAuth: true,
      googleOAuth: false,
      managedBuilds: false,
      sandbox: true,
      aiSearch: true,
    }),
    PLATFORM_INSTALLATION_ID: 'example-a1b2c3d4',
    PLATFORM_VERSION: '1.21.1',
  };
  // Signed out: no token of any kind, only the connection `void connect` saves.
  const signedOut = {
    HOME: home,
    VOID_PLATFORM_REGISTRY_DIR: join(home, 'platforms'),
    VOID_API_URL: undefined,
    VOID_OPERATOR_TOKEN: undefined,
    VOID_TOKEN: undefined,
  };
  savePlatformConnection(
    {
      accountId: null,
      apiUrl: origin,
      applicationDomain: null,
      displayName: 'Example',
      installationId: 'example-a1b2c3d4',
      kind: 'connected',
      proxyUrl: null,
    },
    signedOut.VOID_PLATFORM_REGISTRY_DIR,
  );

  const text = await run(['status'], undefined, signedOut);
  expect(text.code, text.stderr).toBe(0);
  expect(text.stdout).toMatch(/^Features +AI +on$/m);
  expect(text.stdout).toMatch(/^ +Sandboxes +on$/m);
  expect(text.stdout).toMatch(/^ +Images +off$/m);
  expect(text.stdout).toMatch(/^ +AI Search +on$/m);
  expect(text.stdout).not.toContain('unknown');

  const output = await run(['status', '--json'], undefined, signedOut);
  expect(output.code, output.stderr).toBe(0);
  const { features } = JSON.parse(output.stdout) as { features: Record<string, boolean | null> };
  expect(features).toMatchObject({ ai: true, sandbox: true, images: false, aiSearch: true });
  // A deploy reads `/capabilities`, so both have to agree on every feature it can ask for.
  const deploy = await fetch(`${origin}/capabilities`).then((response) =>
    response.json<Record<string, unknown>>(),
  );
  expect(features).toMatchObject({
    aiSearch: deploy.aiSearch,
    images: deploy.images,
    vectorize: deploy.vectorize,
  });
});

test('built CLI authenticates, previews, changes access, and reads the actual database audit', async () => {
  const status = await run(['auth', 'status', '--json']);
  expect(status.code).toBe(0);
  expect(JSON.parse(status.stdout)).toMatchObject({ user: { login: 'terminal-admin' } });
  const list = await run(['user', 'list', '--json']);
  expect(list.code).toBe(0);
  expect(JSON.parse(list.stdout).users[0].login).toBe('terminal-admin');

  const preview = await run(['signup', 'restrict', '--plan', '--json']);
  expect(preview.code).toBe(0);
  expect(JSON.parse(preview.stdout)).toMatchObject({ dryRun: true, action: 'signup.restrict' });
  expect(await env.ROUTING.get('signup:enabled')).toBe('false');
  const restricted = await run(['signup', 'restrict', '--yes', '--json']);
  expect(restricted.code).toBe(0);
  expect(await env.ROUTING.get('signup:enabled')).toBe('true');
  const events = await run(['system', 'events', '--json']);
  expect(events.code).toBe(0);
  expect(JSON.parse(events.stdout)).toMatchObject({
    total: 1,
    events: [{ login: 'terminal-admin', status: 'success' }],
  });
});

test('built CLI requires acknowledgement, exposes API validation, and honors revoked sessions', async () => {
  const mutation = await run(['signup', 'restrict', '--json']);
  expect(mutation.code).toBe(1);
  expect(await env.ROUTING.get('signup:enabled')).not.toBe('true');
  const invalid = await run(['user', 'list', '--limit', '101', '--json']);
  expect(invalid.code).toBe(1);
  expect(invalid.stdout).toBe('');
  expect(JSON.parse(invalid.stderr)).toHaveProperty('message');
  const requestsBefore = requests;
  const status = await run(['auth', 'status', '--typo', '--json']);
  expect(status.code).toBe(1);
  expect(requests).toBe(requestsBefore);
  await app.fetch(
    new Request(`${origin}/operator/v1/session/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    }),
    env,
  );
  const revoked = await run(['user', 'list', '--json']);
  expect(revoked.code).toBe(1);
  expect(JSON.parse(revoked.stderr)).toMatchObject({ error: 'unauthorized', status: 401 });
});

test('built CLI exits unsuccessfully and reports releases it could not materialize', async () => {
  const user = await createTestUser(env.db, 'snapshot-owner');
  const project = await createTestProject(env.db, user.id, 'snapshots');
  const id = 'dpl_missing_snapshot';
  await env.db.insert(deployments).values({ id, project_id: project.id, bundle_stored: true });

  const result = await run(['system', 'materialize-durable-snapshots', '--yes', '--json']);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stderr)).toMatchObject({
    error: 'partial_failure',
    details: { failed: 1, complete: true, releases: [{ deployment: id }] },
  });
});

test('built CLI previews, grants, and removes platform administrator access', async () => {
  const user = await createTestUser(env.db, 'new-admin');
  const preview = await run(['user', 'role', user.id, 'admin', '--plan', '--json']);
  expect(preview.code, preview.stderr).toBe(0);
  expect(JSON.parse(preview.stdout)).toMatchObject({
    action: 'user.role',
    dryRun: true,
    previousRole: 'user',
    role: 'admin',
    target: { id: user.id },
  });
  expect(await getUser(env.db, user.id)).toMatchObject({ role: 'user' });

  for (const role of ['admin', 'user']) {
    const result = await run(['user', 'role', user.id, role, '--yes', '--json']);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ action: 'user.role', role, changed: true });
    expect(await getUser(env.db, user.id)).toMatchObject({ role });
  }
});

test('built CLI adds the built-in standard plan to a catalog saved before it existed', async () => {
  const older = createDefaultPlanCatalog('custom');
  await writePlanCatalog(env.db, {
    ...older,
    plans: older.plans.filter((plan) => plan.id !== 'standard'),
  });
  const reset = await run(['config', 'plans', 'reset', 'standard', '--yes', '--json']);
  expect(reset.code, reset.stderr).toBe(0);
  const defaulted = await run(['config', 'plans', 'default', 'standard', '--yes', '--json']);
  expect(defaulted.code, defaulted.stderr).toBe(0);
  const catalog = await readPlanCatalog(env.db);
  expect(catalog.defaultPlanId).toBe('standard');
  expect(catalog.plans.find((plan) => plan.id === 'standard')).toEqual(
    createDefaultPlanCatalog().plans.find((plan) => plan.id === 'standard'),
  );
  const missing = await run(['config', 'plans', 'set', 'nonexistent', '--yes', '--json']);
  expect(missing.code).toBe(1);
});

test('built CLI previews, saves, shows and audits a Sandbox size limit', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'void-size-cli-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'team-plan.json');
  await writeFile(file, JSON.stringify({ sandboxMaxInstanceType: 'standard-2' }));
  const set = ['config', 'plans', 'set', 'standard', '--file', file];
  const saved = async () =>
    (await readPlanCatalog(env.db)).plans.find((plan) => plan.id === 'standard')
      ?.sandboxMaxInstanceType;

  const preview = await run([...set, '--plan']);
  expect(preview.code, preview.stderr).toBe(0);
  expect(preview.stdout).toContain('Largest Sandbox: standard-4 → standard-2\n');
  expect(await saved()).toBe('standard-4');

  const applied = await run([...set, '--yes', '--json']);
  expect(applied.code, applied.stderr).toBe(0);
  expect(await saved()).toBe('standard-2');

  const shown = await run(['config', 'plans', 'show', 'standard']);
  expect(shown.stdout).toContain('Largest Sandbox: standard-2\n');
  const json = await run(['config', 'plans', 'show', 'standard', '--json']);
  expect(JSON.parse(json.stdout)).toMatchObject({ plan: { sandboxMaxInstanceType: 'standard-2' } });

  const events = await env.db.select().from(operatorEvents);
  const event = events.find(({ action }) => action === 'config/plans/standard/set');
  expect(event?.status).toBe('success');
  expect(JSON.parse(event!.target)).toMatchObject({ sandboxMaxInstanceType: 'standard-2' });
});

test('built CLI manages plans and refreshes existing app limits against recorded usage', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'void-plan-cli-'));
  try {
    const preview = await run([
      'config',
      'plans',
      'add',
      'team',
      '--copy',
      'pro',
      '--name',
      'Team',
      '--plan',
      '--json',
    ]);
    expect(preview.code, preview.stderr).toBe(0);
    expect(JSON.parse(preview.stdout)).toMatchObject({ dryRun: true, expectedRevision: 0 });
    expect((await readPlanCatalog(env.db)).revision).toBe(0);
    const add = await run([
      'config',
      'plans',
      'add',
      'team',
      '--copy',
      'pro',
      '--name',
      'Team',
      '--yes',
      '--json',
    ]);
    expect(add.code, add.stderr).toBe(0);
    const owner = await createTestUser(env.db, 'plan-cli-owner');
    const project = await createTestProject(env.db, owner.id, 'plan-cli-project');
    await env.ROUTING.put(
      project.slug,
      JSON.stringify({ workerName: 'existing-worker', projectId: project.id, userId: owner.id }),
    );
    const assigned = await run(['user', 'plan', owner.id, 'team', '--yes', '--json']);
    expect(assigned.code, assigned.stderr).toBe(0);
    const counter = env.USAGE_COUNTER.get(env.USAGE_COUNTER.idFromName(owner.id));
    expect(
      (
        await counter.fetch(
          new Request('https://do/record', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              userId: owner.id,
              events: [
                {
                  projectId: project.id,
                  userId: owner.id,
                  slug: project.slug,
                  requests: 3,
                  responseBytes: 0,
                },
              ],
            }),
          }),
        )
      ).status,
    ).toBe(200);
    const file = join(directory, 'team.json');
    await writeFile(
      file,
      JSON.stringify({
        name: 'Team Plus',
        limits: {
          requestsPerMonth: 2,
          cpuMsPerRequest: 80,
        },
      }),
    );
    const updated = await run([
      'config',
      'plans',
      'set',
      'team',
      '--file',
      file,
      '--yes',
      '--json',
    ]);
    expect(updated.code, updated.stderr).toBe(0);
    expect(JSON.parse(updated.stdout)).toMatchObject({
      affectedAccounts: 1,
      reconciliation: { complete: true },
    });
    expect(JSON.parse((await env.ROUTING.get(project.slug))!)).toMatchObject({
      workerName: 'existing-worker',
      limits: { cpuMs: 80 },
      suspended: 'requests_exceeded',
    });
    const archived = await run(['config', 'plans', 'archive', 'team', '--yes', '--json']);
    expect(archived.code, archived.stderr).toBe(0);
    const blocked = await run(['user', 'plan', owner.id, 'team', '--yes', '--json']);
    expect(blocked.code).toBe(1);
    const restored = await run(['config', 'plans', 'restore', 'team', '--yes', '--json']);
    expect(restored.code, restored.stderr).toBe(0);
    const defaulted = await run(['config', 'plans', 'default', 'team', '--yes', '--json']);
    expect(defaulted.code, defaulted.stderr).toBe(0);
    const removed = await run([
      'config',
      'plans',
      'remove',
      'team',
      '--replacement',
      'pro',
      '--yes',
      '--json',
    ]);
    expect(removed.code, removed.stderr).toBe(0);
    expect(await getUser(env.db, owner.id)).toMatchObject({ plan: 'pro', suspended_reason: null });
    expect((await readPlanCatalog(env.db)).defaultPlanId).toBe('pro');
    expect(await (await counter.fetch(new Request('https://do/state'))).json()).toMatchObject({
      plan: 'pro',
      totalRequests: 3,
    });
    expect(JSON.parse((await env.ROUTING.get(project.slug))!).suspended).toBeUndefined();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
