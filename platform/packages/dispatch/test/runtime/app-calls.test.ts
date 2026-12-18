/**
 * App-to-app calls (record 0105) end to end: the real dispatch Worker and two real Void apps,
 * built as a managed platform build and packaged with `void/deploy` as a deploy would, run in
 * Miniflare. The dashboard calls the inbox with `callApp()`, through its `__VOID_APP_*` service
 * binding to dispatch's `AppCallDispatcher`, which delivers the call to the inbox's Worker.
 *
 * The harness does what the API does at deploy: it binds each app in a caller's `apps` to
 * `AppCallDispatcher` with props naming the caller and target, sets the platform bindings, writes
 * each project's routing entry (`callsApps`, and `appCallers` and `appCallRoutes` from the manifest),
 * stores the person grant key, and runs the inbox's migrations through `/__void/migrate/*`.
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { appCallBindingName } from '@void/deploy-core';
import type { DeployArtifact } from '@void/deploy-core';
import { hmacKey } from '@void/deploy-core/async';
import { VoidHeader } from '@void/edge';
import { encodePersonGrant } from '@void/edge/app-call';
import type { AppCallBindingProps, PersonGrant } from '@void/edge/app-call';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { rolldown } from 'rolldown';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';

const workspaceRoot = fileURLToPath(new URL('../../../../../', import.meta.url));
const fixtures = fileURLToPath(new URL('./fixtures/app-calls/', import.meta.url));
const voidPackage = join(workspaceRoot, 'packages/void');
const vp = join(voidPackage, 'node_modules/vite-plus/bin/vp');
const voidCli = join(voidPackage, 'dist/cli/cli.mjs');

const TEAM_DOMAIN = 'https://app-calls.cloudflareaccess.com';
const AUDIENCE = 'app-calls-aud';
const GRANT_KEY = 'app-calls-person-grant-key';
const PROXY_TOKEN = 'app-calls-proxy-token';
const FILE_BYTES = 26_214_400;
const PAUSE_MS = 1500;
/** The nesting probe stops here if workerd hasn't refused first. */
const NESTING_CAP = 1024;

type Person = { email: string; name: string; sub: string };
const ALICE: Person = { email: 'alice@company.test', name: 'Alice', sub: 'alice-sub' };
const BOB: Person = { email: 'bob@company.test', name: 'Bob', sub: 'bob-sub' };
const CAROL: Person = { email: 'carol@company.test', name: 'Carol', sub: 'carol-sub' };
const DAVE: Person = { email: 'dave@company.test', name: 'Dave', sub: 'dave-sub' };

/** The projects on the installation, by slug. `other` has no Worker; it's only a listed caller. */
const PROJECT_IDS: Record<string, string> = {
  dashboard: 'prj_dashboard',
  inbox: 'prj_inbox',
  'inbox-existing': 'prj_inbox_existing',
  'inbox-create': 'prj_inbox_create',
  other: 'prj_other',
};

/** What a fixture's `routes/api/*` answer with: see `fixtures/app-calls/inbox/lib/seen.ts`. */
type InboxVisit = {
  path: string;
  caller: { app: string } | null;
  person: { email: string; name: string | null; sub: string | null } | null;
  user: { id: string; email: string; emailVerified: boolean } | null;
};

/** What the dashboard's `routes/raw.ts` says the callee answered. */
type RawAnswer = { status: number; headers: Record<string, string>; body: string };

type LocalD1 = {
  prepare(sql: string): {
    bind(...values: Array<unknown>): {
      all<Row>(): Promise<{ results: Array<Row> }>;
      run(): Promise<{ success: boolean }>;
    };
  };
};
type LocalKV = {
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
};
type LocalFetch = (url: string, init?: Record<string, unknown>) => Promise<Response>;
type LocalPlatform = {
  ready: Promise<unknown>;
  dispatchFetch: LocalFetch;
  getWorker(name: string): Promise<{ fetch: LocalFetch }>;
  getD1Database(binding: string, worker: string): Promise<LocalD1>;
  getKVNamespace(binding: string, worker: string): Promise<LocalKV>;
  dispose(): Promise<void>;
};
type MiniflareModule = {
  Miniflare: new (options: Record<string, unknown>) => LocalPlatform;
  convertV4MiniflareOptions(options: Record<string, unknown>): Record<string, unknown>;
};

type Tenant = {
  slug: string;
  artifact: DeployArtifact;
  vars: Record<string, string>;
};

/**
 * The manifest's app-call fields as the API reads them: each caller's project, and every route in
 * router order with the callers its `allowApps` grants. The API copies `appCallRoutes` into the
 * routing entry as it is.
 */
type AppCallManifest = {
  apps?: Record<string, { project: string }>;
  callers?: Record<string, { project: string }>;
  appCallRoutes?: Array<{ pattern: string; methods?: Array<string>; apps: Array<string> }>;
};

let workDir: string;
let platform: LocalPlatform;
let routing: LocalKV;
let signingKey: CryptoKey;
const routingEntries: Record<string, Record<string, unknown>> = {};

/** Runs a Node script, as `vp` and the Void CLI are, in `cwd`. */
function runNode(cwd: string, args: Array<string>, env: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { ...process.env, NODE_ENV: 'production', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`node ${args.join(' ')} exited with ${String(code)}\n${output}`));
      }
    });
  });
}

const PACKAGE_SCRIPT = `
import { writeFile } from 'node:fs/promises';
import { prepareDeployArtifact } from 'void/deploy';
const { artifact } = await prepareDeployArtifact(process.cwd());
await writeFile('artifact.json', JSON.stringify(artifact));
`;

/**
 * Builds a fixture app as the platform's managed build does, and packages it with
 * `prepareDeployArtifact`, which reads `apps`, `callers` and every route file's `allowApps`.
 */
async function buildApp(name: 'dashboard' | 'inbox'): Promise<DeployArtifact> {
  const root = join(workDir, name);
  await cp(join(fixtures, name), root, { recursive: true });
  await mkdir(join(root, 'node_modules'));
  await symlink(voidPackage, join(root, 'node_modules/void'), 'junction');
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', name: `app-calls-${name}` }),
  );
  await writeFile(
    join(root, 'vite.config.mjs'),
    "import { voidPlugin } from 'void';\nexport default { plugins: [voidPlugin()] };\n",
  );
  const env = { VOID_DEPLOY_PROJECT_ID: PROJECT_IDS[name], VOID_DEPLOY_BUILD: '1' };
  if (name === 'inbox') {
    // The Better Auth tables, as an app with auth generates them before it deploys.
    await runNode(root, [voidCli, 'db', 'generate'], env);
  }
  await runNode(root, [vp, 'build'], env);
  await runNode(root, ['--input-type=module', '-e', PACKAGE_SCRIPT], env);
  return JSON.parse(await readFile(join(root, 'artifact.json'), 'utf8')) as DeployArtifact;
}

async function bundleDispatch(): Promise<string> {
  const build = await rolldown({
    input: join(fixtures, 'dispatch.ts'),
    external: [/^cloudflare:/, /^node:/],
    platform: 'neutral',
  });
  try {
    const { output } = await build.generate({ format: 'esm', codeSplitting: false });
    const entry = output.find((chunk) => chunk.type === 'chunk' && chunk.isEntry);
    if (!entry || entry.type !== 'chunk') {
      throw new Error('The dispatch bundle is missing');
    }
    return entry.code;
  } finally {
    await build.close();
  }
}

function tenantBinding(slug: string): string {
  return `TENANT_${slug.toUpperCase().replaceAll('-', '_')}`;
}

/** The uploaded Worker modules, main module first, as the platform uploads `workerFiles`. */
function tenantModules(tenant: Tenant) {
  const files = tenant.artifact.workerFiles ?? {};
  const main = tenant.artifact.manifest.workerMain ?? 'index.js';
  const names = [main, ...Object.keys(files).filter((name) => name !== main)];
  return names.flatMap((name) => {
    if (name.endsWith('.map')) {
      return [];
    }
    if (!/\.m?js$/.test(name)) {
      throw new Error(`Unexpected Worker module ${name}`);
    }
    return [
      {
        type: 'ESModule',
        path: join(workDir, 'deployed', tenant.slug, name),
        contents: Buffer.from(files[name], 'base64'),
      },
    ];
  });
}

/** The `__VOID_APP_*` bindings the API gives a caller's production Worker (`appCallBindings`). */
function appBindings(tenant: Tenant) {
  return Object.fromEntries(
    Object.entries(tenant.artifact.manifest.apps ?? {}).map(([name, { project }]) => {
      const props: AppCallBindingProps = {
        caller: PROJECT_IDS[tenant.slug],
        target: { projectId: PROJECT_IDS[project], slug: project },
      };
      return [
        appCallBindingName(name),
        { name: 'dispatch', entrypoint: 'AppCallDispatcher', props },
      ];
    }),
  );
}

/** The production routing entry the API writes at cutover (`resolveAppCallRouting`). */
function routingEntry(tenant: Tenant): Record<string, unknown> {
  const { apps, callers, appCallRoutes }: AppCallManifest = tenant.artifact.manifest;
  const appCallers = Object.fromEntries(
    Object.entries(callers ?? {}).map(([app, { project }]) => [PROJECT_IDS[project], app]),
  );
  return {
    workerName: tenant.slug,
    projectId: PROJECT_IDS[tenant.slug],
    userId: 'usr_owner',
    zeroTrust: {
      teamDomain: TEAM_DOMAIN,
      audiences: [{ hostname: '*.void.app', audience: AUDIENCE }],
    },
    ...(apps && Object.keys(apps).length > 0 ? { callsApps: true } : {}),
    ...(Object.keys(appCallers).length > 0 ? { appCallers } : {}),
    ...(Object.keys(appCallers).length > 0 && appCallRoutes ? { appCallRoutes } : {}),
  };
}

async function putRouting(slug: string, entry: Record<string, unknown>): Promise<void> {
  await routing.put(slug, JSON.stringify(entry));
}

async function accessToken(person: Person): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  // Issued a while ago, so the token still passes dispatch's `iat` check while a test moves
  // dispatch's clock back.
  return await new SignJWT({ type: 'app', email: person.email, name: person.name })
    .setSubject(person.sub)
    .setIssuer(TEAM_DOMAIN)
    .setAudience(AUDIENCE)
    .setIssuedAt(now - 300)
    .setExpirationTime(now + 3600)
    .setProtectedHeader({ alg: 'RS256', kid: 'app-calls' })
    .sign(signingKey);
}

/** A browser request to a project's public hostname, through dispatch and Access. */
async function visit(
  slug: string,
  path: string,
  person: Person | null,
  init: Record<string, unknown> = {},
): Promise<Response> {
  const headers = new Headers(init.headers as Record<string, string> | undefined);
  if (person) {
    headers.set('Cf-Access-Jwt-Assertion', await accessToken(person));
  }
  return await platform.dispatchFetch(`https://${slug}.void.app${path}`, { ...init, headers });
}

/** The dashboard's `routes/call.ts`: `callApp(app, path)` for `person`. */
function callFromDashboard(
  app: string,
  path: string,
  person: Person | null,
  init: Record<string, unknown> = {},
): Promise<Response> {
  return visit('dashboard', `/call?app=${app}&path=${encodeURIComponent(path)}`, person, init);
}

/** The dashboard's `routes/raw.ts`: a call through the binding that bypasses the SDK. */
async function rawCall(app: string, path: string, headers: Record<string, string>) {
  const dashboard = await platform.getWorker('dashboard');
  const response = await dashboard.fetch(
    `https://dashboard.void.app/raw?app=${app}&path=${encodeURIComponent(path)}`,
    { headers: { 'x-raw-headers': JSON.stringify(headers) } },
  );
  expect(response.status).toBe(200);
  return (await response.json()) as RawAnswer;
}

async function visitsOf(slug: string): Promise<Array<InboxVisit>> {
  const worker = await platform.getWorker(slug);
  return (await (
    await worker.fetch(`https://${slug}.void.app/visits`)
  ).json()) as Array<InboxVisit>;
}

async function control(path: string): Promise<Response> {
  return await platform.dispatchFetch(`https://control.test${path}`);
}

async function usersNamed(slug: string, email: string) {
  const db = await platform.getD1Database('DB', slug);
  const { results } = await db
    .prepare('SELECT id, email, emailVerified FROM user WHERE email = ?')
    .bind(email)
    .all<{ id: string; email: string; emailVerified: number }>();
  return results;
}

/** A grant as dispatch issues one, signed with `key`. */
async function mintGrant(fields: Partial<PersonGrant>, key = GRANT_KEY): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const grant: PersonGrant = {
    v: 1,
    project: PROJECT_IDS.dashboard,
    email: ALICE.email,
    sub: ALICE.sub,
    name: ALICE.name,
    iat: now,
    exp: now + 60,
    ...fields,
  };
  const mac = await crypto.subtle.sign(
    'HMAC',
    await hmacKey(key, 'sign'),
    new TextEncoder().encode(JSON.stringify(grant)),
  );
  return encodePersonGrant(grant, new Uint8Array(mac));
}

const INBOXES = ['inbox', 'inbox-existing', 'inbox-create'];

beforeAll(async () => {
  workDir = await realpath(await mkdtemp(join(tmpdir(), 'void-app-calls-')));
  const keys = await generateKeyPair('RS256', { extractable: true });
  signingKey = keys.privateKey;
  const jwk = { ...(await exportJWK(keys.publicKey)), alg: 'RS256', kid: 'app-calls', use: 'sig' };

  const [dashboard, inbox, dispatchCode] = await Promise.all([
    buildApp('dashboard'),
    buildApp('inbox'),
    bundleDispatch(),
  ]);
  const tenants: Array<Tenant> = [
    { slug: 'dashboard', artifact: dashboard, vars: {} },
    { slug: 'inbox', artifact: inbox, vars: {} },
    { slug: 'inbox-existing', artifact: inbox, vars: { APP_CALL_USERS: 'existing' } },
    { slug: 'inbox-create', artifact: inbox, vars: { APP_CALL_USERS: 'create' } },
  ];

  const require = createRequire(import.meta.url);
  const miniflarePath = createRequire(require.resolve('wrangler')).resolve('miniflare');
  const { Miniflare, convertV4MiniflareOptions } = (await import(
    pathToFileURL(miniflarePath).href
  )) as MiniflareModule;
  platform = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: 'dispatch',
          modules: true,
          script: dispatchCode,
          compatibilityDate: '2026-02-12',
          kvNamespaces: ['ROUTING', 'ISR_CACHE', 'STATIC_ASSETS'],
          r2Buckets: ['STATIC_ASSETS_R2'],
          serviceBindings: Object.fromEntries(
            tenants.map((tenant) => [tenantBinding(tenant.slug), tenant.slug]),
          ),
          // The Access team's signing keys, which dispatch fetches to verify tokens.
          outboundService: (request: Request) =>
            request.url === `${TEAM_DOMAIN}/cdn-cgi/access/certs`
              ? Response.json({ keys: [jwk] })
              : new Response('unexpected outbound request', { status: 502 }),
        },
        ...tenants.map((tenant) => ({
          name: tenant.slug,
          modulesRoot: join(workDir, 'deployed', tenant.slug),
          modules: tenantModules(tenant),
          compatibilityDate: tenant.artifact.manifest.compatibilityDate,
          compatibilityFlags: tenant.artifact.manifest.compatibilityFlags,
          d1Databases: tenant.artifact.manifest.bindings.d1?.length
            ? { DB: `db-${tenant.slug}` }
            : {},
          bindings: {
            __PROJECT_ID: PROJECT_IDS[tenant.slug],
            __VOID_PROXY_TOKEN: PROXY_TOKEN,
            __VOID_ACCESS_IDENTITY: '2',
            __VOID_PROJECT_SLUG: tenant.slug,
            BETTER_AUTH_SECRET: 'app-calls-better-auth-secret-0123456789abcdef',
            ...tenant.vars,
          },
          serviceBindings: appBindings(tenant),
        })),
      ],
    }),
  );
  await platform.ready;

  routing = await platform.getKVNamespace('ROUTING', 'dispatch');
  await routing.put('__void:person-grant-key:v1', GRANT_KEY);
  await routing.put('__void:usage-signing-key:v1', 'app-calls-usage-key');
  for (const tenant of tenants) {
    routingEntries[tenant.slug] = routingEntry(tenant);
    await putRouting(tenant.slug, routingEntries[tenant.slug]);
  }

  // The deploy's migration step, for each inbox's own database.
  for (const slug of INBOXES) {
    const worker = await platform.getWorker(slug);
    const auth = { [VoidHeader.ProjectAuth.name]: PROXY_TOKEN };
    const app = await worker.fetch('https://internal/__void/migrate/app', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ attemptId: `attempt-${slug}`, deploymentId: `dep-${slug}` }),
    });
    expect(app.status, await app.clone().text()).toBe(200);
    const authTables = await worker.fetch('https://internal/__void/migrate/auth', {
      method: 'POST',
      headers: auth,
    });
    expect(authTables.status, await authTables.clone().text()).toBe(200);
  }
}, 300_000);

afterAll(async () => {
  await platform?.dispose();
  if (workDir) {
    await rm(workDir, { recursive: true, force: true });
  }
});

beforeEach(async () => {
  for (const slug of INBOXES) {
    const worker = await platform.getWorker(slug);
    await worker.fetch(`https://${slug}.void.app/visits`, { method: 'DELETE' });
  }
  await control('/data-points');
});

async function expectRefusedBeforeInbox(response: Response, code: string): Promise<void> {
  expect(await response.json()).toEqual({ appCallError: code });
  expect(await visitsOf('inbox')).toEqual([]);
}

describe('a call dispatch refuses before the callee runs', () => {
  it('delivers a listed caller on a listed route (the baseline)', async () => {
    const response = await callFromDashboard('inbox', '/api/whoami', ALICE);
    expect(response.status).toBe(200);
    expect(await visitsOf('inbox')).toHaveLength(1);
  });

  it('refuses a project the callee does not list in callers', async () => {
    const { prj_dashboard: _, ...others } = routingEntries.inbox.appCallers as Record<
      string,
      string
    >;
    expect(others).toEqual({ prj_other: 'other' });
    await putRouting('inbox', { ...routingEntries.inbox, appCallers: others });
    try {
      await expectRefusedBeforeInbox(
        await callFromDashboard('inbox', '/api/whoami', ALICE),
        'refused',
      );
    } finally {
      await putRouting('inbox', routingEntries.inbox);
    }
  });

  it('refuses a route file without allowApps', async () => {
    await expectRefusedBeforeInbox(
      await callFromDashboard('inbox', '/api/private', ALICE),
      'refused',
    );
  });

  it('refuses a route whose allowApps names another caller', async () => {
    // The build granted `other` that route: the manifest says so.
    expect(routingEntries.inbox.appCallRoutes).toContainEqual(
      expect.objectContaining({ pattern: '/api/other-only', apps: ['other'] }),
    );
    await expectRefusedBeforeInbox(
      await callFromDashboard('inbox', '/api/other-only', ALICE),
      'refused',
    );
  });

  it('delivers a call to a dynamic route whose allowApps names the caller', async () => {
    const response = await callFromDashboard('inbox', '/api/items/42', ALICE);
    expect(await response.json()).toMatchObject({
      path: '/api/items/42',
      caller: { app: 'dashboard' },
    });
  });

  it('refuses a static route without allowApps beside a dynamic route that has it', async () => {
    await expectRefusedBeforeInbox(
      await callFromDashboard('inbox', '/api/items/secret', ALICE),
      'refused',
    );
  });

  it('refuses a caller whose owner is suspended', async () => {
    await routing.put(`project-suspended:${PROJECT_IDS.dashboard}`, '1');
    try {
      await expectRefusedBeforeInbox(
        await callFromDashboard('inbox', '/api/whoami', ALICE),
        'refused',
      );
    } finally {
      await routing.delete(`project-suspended:${PROJECT_IDS.dashboard}`);
    }
  });

  it('answers unavailable for a suspended callee', async () => {
    await putRouting('inbox', { ...routingEntries.inbox, suspended: 'requests_exceeded' });
    try {
      await expectRefusedBeforeInbox(
        await callFromDashboard('inbox', '/api/whoami', ALICE),
        'unavailable',
      );
    } finally {
      await putRouting('inbox', routingEntries.inbox);
    }
  });

  it.each([
    ['a forged grant', () => mintGrant({}, 'not-the-grant-key')],
    ["another project's grant", () => mintGrant({ project: PROJECT_IDS.other })],
    ['an expired grant', () => mintGrant({ iat: 1000, exp: 1060 })],
    ['a grant that is not one', async () => 'forged'],
  ])('refuses %s sent around the SDK', async (_, grant) => {
    const answer = await rawCall('inbox', '/api/whoami', {
      [VoidHeader.PersonAuth.name]: await grant(),
    });
    expect(answer.status).toBe(403);
    expect(answer.headers[VoidHeader.AppError.name.toLowerCase()]).toBe('refused');
    expect(await visitsOf('inbox')).toEqual([]);
  });

  it('accepts a valid grant sent around the SDK, so the refusals above are the grant', async () => {
    const answer = await rawCall('inbox', '/api/whoami', {
      [VoidHeader.PersonAuth.name]: await mintGrant({}),
    });
    expect(answer.status).toBe(200);
    expect((JSON.parse(answer.body) as InboxVisit).person).toEqual({
      email: ALICE.email,
      name: ALICE.name,
      sub: ALICE.sub,
    });
  });

  it('refuses a call that claims depth 4 already', async () => {
    const answer = await rawCall('inbox', '/api/whoami', { [VoidHeader.CallerDepth.name]: '4' });
    expect(answer.status).toBe(403);
    expect(answer.headers[VoidHeader.AppError.name.toLowerCase()]).toBe('refused');
    expect(await visitsOf('inbox')).toEqual([]);
  });

  it('refuses the fifth call in a chain of calls through the SDK', async () => {
    const response = await callFromDashboard('inbox', '/api/chain', ALICE);
    expect(await response.json()).toEqual(['inbox', 'dashboard', 'inbox', 'dashboard', 'refused']);
  });
});

describe('who the call is for', () => {
  it('gives the callee the person Access verified on the dashboard request', async () => {
    const response = await callFromDashboard('inbox', '/api/whoami', ALICE);
    expect(await response.json()).toEqual({
      path: '/api/whoami',
      caller: { app: 'dashboard' },
      person: { email: ALICE.email, name: ALICE.name, sub: ALICE.sub },
      user: null,
    });
  });

  it('gives no person on a call from a cron', async () => {
    const dashboard = await platform.getWorker('dashboard');
    const run = await dashboard.fetch('https://dashboard.void.app/__void/scheduled', {
      method: 'POST',
      headers: { [VoidHeader.CronAuth.name]: PROXY_TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ cron: '0 * * * *', scheduledTime: Date.now() }),
    });
    expect(run.status, await run.clone().text()).toBe(200);
    const calls = (await (
      await dashboard.fetch('https://dashboard.void.app/cron-calls')
    ).json()) as Array<InboxVisit>;
    expect(calls.at(-1)).toEqual({
      path: '/api/whoami',
      caller: { app: 'dashboard' },
      person: null,
      user: null,
    });
  });

  it('gives no person on a call from a request without Access', async () => {
    const dashboard = await platform.getWorker('dashboard');
    const response = await dashboard.fetch(
      `https://dashboard.void.app/call?app=inbox&path=${encodeURIComponent('/api/whoami')}`,
    );
    expect(((await response.json()) as InboxVisit).person).toBeNull();
  });

  it('gives no person once the grant has expired', async () => {
    // Dispatch issues the dashboard's grant two minutes in the past, so it expired a minute ago.
    await control('/clock?offset=-120000');
    try {
      const response = await callFromDashboard('inbox', '/api/whoami', ALICE);
      expect(await response.json()).toMatchObject({ caller: { app: 'dashboard' }, person: null });
    } finally {
      await control('/clock?offset=0');
    }
  });
});

describe('local accounts', () => {
  it('gives no user without appCallUsers, even when the person has one', async () => {
    const own = (await (await visit('inbox', '/api/me', ALICE)).json()) as InboxVisit;
    expect(own.user).toMatchObject({ email: ALICE.email, emailVerified: true });
    const call = (await (
      await callFromDashboard('inbox', '/api/whoami', ALICE)
    ).json()) as InboxVisit;
    expect(call.person?.email).toBe(ALICE.email);
    expect(call.user).toBeNull();
  });

  it("'existing' gives no user, and creates none, for a person without an account", async () => {
    const call = (await (
      await callFromDashboard('inbox-existing', '/api/whoami', BOB)
    ).json()) as InboxVisit;
    expect(call.person?.email).toBe(BOB.email);
    expect(call.user).toBeNull();
    expect(await usersNamed('inbox-existing', BOB.email)).toEqual([]);
  });

  it("'existing' gives a person their verified account", async () => {
    const own = (await (await visit('inbox-existing', '/api/me', DAVE)).json()) as InboxVisit;
    expect(own.user).toMatchObject({ email: DAVE.email, emailVerified: true });
    const call = (await (
      await callFromDashboard('inbox-existing', '/api/whoami', DAVE)
    ).json()) as InboxVisit;
    expect(call.user).toEqual(own.user);
  });

  it("'create' gives a new person a new account, and no cookie reaches the caller", async () => {
    expect(await usersNamed('inbox-create', BOB.email)).toEqual([]);
    const response = await callFromDashboard('inbox-create', '/api/whoami', BOB);
    expect(response.headers.get('set-cookie')).toBeNull();
    const call = (await response.json()) as InboxVisit;
    const created = await usersNamed('inbox-create', BOB.email);
    expect(created).toEqual([{ id: call.user?.id, email: BOB.email, emailVerified: 1 }]);
  });

  it('strips the Set-Cookie the callee sets on its own response', async () => {
    // The route sets one on every response: a browser's own visit gets it.
    const own = await visit('inbox', '/api/whoami', ALICE);
    expect(own.headers.getSetCookie()).toContain('inbox-own=1; Path=/');
    const answer = await rawCall('inbox', '/api/whoami', {});
    expect(answer.status).toBe(200);
    expect(answer.headers['set-cookie']).toBeUndefined();
  });

  it.each(['inbox-existing', 'inbox-create'])(
    'gives no user for an unverified account under %s, creates no second one, and a direct visit verifies it',
    async (slug) => {
      const db = await platform.getD1Database('DB', slug);
      const id = `unverified-${slug}`;
      const now = Date.now();
      await db
        .prepare(
          'INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)',
        )
        .bind(id, CAROL.name, CAROL.email, now, now)
        .run();

      const call = (await (
        await callFromDashboard(slug, '/api/whoami', CAROL)
      ).json()) as InboxVisit;
      expect(call.person?.email).toBe(CAROL.email);
      expect(call.user).toBeNull();
      expect(await usersNamed(slug, CAROL.email)).toEqual([
        { id, email: CAROL.email, emailVerified: 0 },
      ]);

      const own = (await (await visit(slug, '/api/me', CAROL)).json()) as InboxVisit;
      expect(own.user).toEqual({ id, email: CAROL.email, emailVerified: true });
      expect(await usersNamed(slug, CAROL.email)).toEqual([
        { id, email: CAROL.email, emailVerified: 1 },
      ]);
      const after = (await (
        await callFromDashboard(slug, '/api/whoami', CAROL)
      ).json()) as InboxVisit;
      expect(after.user).toEqual(own.user);
    },
  );
});

describe('responses', () => {
  it("returns a callee's own Void-App-Error response as its response, not an AppCallError", async () => {
    const response = await callFromDashboard(
      'inbox',
      `/api/whoami?error-header=${VoidHeader.AppError.name}`,
      ALICE,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ caller: { app: 'dashboard' } });
  });

  it('meters a call as an app request to the callee', async () => {
    await control('/data-points');
    await callFromDashboard('inbox', '/api/whoami', ALICE);
    const points = (await (await control('/data-points')).json()) as Array<{
      indexes: Array<string>;
      blobs: Array<string>;
      doubles: Array<number>;
    }>;
    const app = points.filter((point) => point.blobs[1] === 'app');
    expect(app).toHaveLength(1);
    expect(app[0].indexes).toEqual([PROJECT_IDS.inbox]);
    expect(app[0].blobs.slice(0, 5)).toEqual([PROJECT_IDS.inbox, 'app', 'GET', '200', 'inbox']);
    expect(app[0].doubles[0]).toBe(1);
  });
});

describe('bodies', () => {
  it('passes a 25 MiB multipart upload through unchanged, streaming', async () => {
    const boundary = 'void-app-calls-boundary';
    const encoder = new TextEncoder();
    const head = encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="upload.bin"\r\n` +
        'Content-Type: application/octet-stream\r\n\r\n',
    );
    const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
    const file = randomBytes(FILE_BYTES);
    const total = head.byteLength + FILE_BYTES + tail.byteLength;
    const expected = createHash('sha256').update(head).update(file).update(tail).digest('hex');

    // The first MiB, a pause, then the rest: a hop that buffers the body holds the callee back
    // until the pause ends.
    const chunk = 1024 * 1024;
    const parts = [head];
    for (let offset = 0; offset < FILE_BYTES; offset += chunk) {
      parts.push(file.subarray(offset, offset + chunk));
    }
    parts.push(tail);
    let pauseEndedAt = 0;
    let sentAt = 0;
    let index = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (index === 2) {
          await sleep(PAUSE_MS);
          pauseEndedAt = Date.now();
        }
        controller.enqueue(parts[index++]);
        if (index === parts.length) {
          sentAt = Date.now();
          controller.close();
        }
      },
    });
    const startedAt = Date.now();
    const response = await callFromDashboard('inbox', '/api/upload', ALICE, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body,
      duplex: 'half',
    });
    const answer = (await response.json()) as {
      sha256: string;
      bytes: number;
      contentType: string;
      started: number;
      finished: number;
    };
    expect(answer).toMatchObject({
      sha256: expected,
      bytes: total,
      contentType: `multipart/form-data; boundary=${boundary}`,
    });
    console.info('[app-calls] 25 MiB upload', {
      requestBodyBytes: total,
      calleeStartedAfterMs: answer.started - startedAt,
      pauseEndedAfterMs: pauseEndedAt - startedAt,
      lastByteSentAfterMs: sentAt - startedAt,
      calleeFinishedAfterMs: answer.finished - startedAt,
    });
    // The callee began before the client sent the second MiB: no hop buffered the request.
    expect(answer.started).toBeLessThan(pauseEndedAt);
  }, 60_000);

  it('passes a 25 MiB binary response through unchanged, streaming', async () => {
    const startedAt = Date.now();
    const response = await callFromDashboard(
      'inbox',
      `/api/blob?bytes=${FILE_BYTES}&pause=${PAUSE_MS}`,
      ALICE,
    );
    expect(response.status).toBe(200);
    const headersAt = Date.now();
    const reader = response.body!.getReader();
    const hash = createHash('sha256');
    let bytes = 0;
    let firstByteAt = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      firstByteAt ||= Date.now();
      hash.update(value as Uint8Array);
      bytes += value.byteLength;
    }
    const doneAt = Date.now();
    const expected = createHash('sha256');
    for (let index = 0; index * 64 * 1024 < FILE_BYTES; index++) {
      expected.update(new Uint8Array(64 * 1024).fill(index % 251));
    }
    expect(bytes).toBe(FILE_BYTES);
    expect(hash.digest('hex')).toBe(expected.digest('hex'));
    console.info('[app-calls] 25 MiB response', {
      responseBodyBytes: bytes,
      headersAfterMs: headersAt - startedAt,
      firstByteAfterMs: firstByteAt - startedAt,
      lastByteAfterMs: doneAt - startedAt,
      calleePauseMs: PAUSE_MS,
    });
    // The first chunk arrived during the callee's pause: no hop buffered the response.
    expect(firstByteAt - startedAt).toBeLessThan(PAUSE_MS);
  }, 60_000);
});

describe('nesting', () => {
  it('records how deep service binding and dispatch calls nest before workerd refuses', async () => {
    const dashboard = await platform.getWorker('dashboard');
    let failure = '';
    const reaches = async (left: number): Promise<boolean> => {
      const response = await dashboard.fetch(`https://dashboard.void.app/api/bounce?left=${left}`);
      const text = await response.text();
      if (text !== 'bottom') {
        failure = `${response.status} ${text.slice(0, 300)}`;
      }
      return text === 'bottom';
    };
    // Double until a bounce fails or reaches the cap, then bisect.
    let deepest = 0;
    let failed = 0;
    for (let left = 1; left <= NESTING_CAP; left *= 2) {
      if (!(await reaches(left))) {
        failed = left;
        break;
      }
      deepest = left;
    }
    while (failed && failed - deepest > 1) {
      const middle = Math.floor((deepest + failed) / 2);
      if (await reaches(middle)) {
        deepest = middle;
      } else {
        failed = middle;
      }
    }
    // Each call is two nested invocations, dispatch's AppCallDispatcher and the callee, under
    // the dashboard's own.
    console.info('[app-calls] nesting', {
      deepestCalls: deepest,
      nestedInvocations: 1 + 2 * deepest,
      failure,
    });
    expect(deepest).toBeGreaterThanOrEqual(4);
  }, 120_000);
});
