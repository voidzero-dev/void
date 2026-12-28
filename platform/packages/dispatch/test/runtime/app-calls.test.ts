/**
 * App-to-app calls (record 0105) end to end: the real dispatch Worker and two real Void apps,
 * built as a managed platform build and packaged with `void/deploy` as a deploy would, run in
 * Miniflare. The dashboard calls the inbox with `callApp()`, through its `__VOID_APP_*` service
 * binding to dispatch's `AppCallDispatcher`, which delivers the call to the inbox's Worker. The
 * dashboard's `void/live` stream also relays the inbox's topics to its tabs over the same path.
 *
 * The harness does what the API does at deploy: it binds each app in a caller's `apps` to
 * `AppCallDispatcher` with props naming the caller and target, sets the platform bindings, writes
 * each project's routing entry (`callsApps`, and `appCallers` and `appCallRoutes` from the manifest),
 * binds each app's live Durable Object, stores the person grant key, and runs the inbox's
 * migrations through `/__void/migrate/*`.
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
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
import { platformProjectWorkersDevHostname } from '@void/platform';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { rolldown } from 'rolldown';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';

const workspaceRoot = fileURLToPath(new URL('../../../../../', import.meta.url).href);
const fixtures = fileURLToPath(new URL('./fixtures/app-calls/', import.meta.url).href);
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
  dashboard: 'proj_dashboard',
  inbox: 'proj_inbox',
  'inbox-existing': 'proj_inboxexisting',
  'inbox-create': 'proj_inboxcreate',
  other: 'proj_other',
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
    const child = spawn(process.execPath as string, args, {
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
  // `prepareDeployArtifact` refuses an app that imports `void/live`, which `void deploy` packages
  // itself. The build above emitted the live Durable Object from `src/live.ts`; packaging runs
  // with it set aside, and the manifest gets the `live` entry a first `void deploy` writes.
  await rename(join(root, 'src/live.ts'), join(root, 'live.ts'));
  await runNode(root, ['--input-type=module', '-e', PACKAGE_SCRIPT], env);
  const artifact = JSON.parse(
    await readFile(join(root, 'artifact.json'), 'utf8'),
  ) as DeployArtifact;
  const className = 'VoidLiveStreamDurableObject';
  return {
    ...artifact,
    manifest: {
      ...artifact.manifest,
      live: {
        bindingName: 'VOID_LIVE',
        className,
        storage: 'sqlite',
        classes: [className],
        migrations: [{ tag: 'live-v1', newSqliteClasses: [className] }],
      },
    },
  };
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
        // Workers types declare Buffer as any.
        contents: (Buffer as BufferConstructor).from(files[name], 'base64'),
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

function liveBinding(tenant: Tenant) {
  const { live } = tenant.artifact.manifest;
  return live ? { [live.bindingName]: { className: live.className, useSQLite: true } } : {};
}

/** The production routing entry the API writes at cutover (`publishAppCallRouting`). */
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
async function rawCall(
  app: string,
  path: string,
  headers: Record<string, string>,
  cf?: Record<string, unknown>,
) {
  const dashboard = await platform.getWorker('dashboard');
  const response = await dashboard.fetch(
    `https://dashboard.void.app/raw?app=${app}&path=${encodeURIComponent(path)}`,
    {
      headers: {
        'x-raw-headers': JSON.stringify(headers),
        ...(cf && { 'x-raw-cf': JSON.stringify(cf) }),
      },
    },
  );
  expect(response.status).toBe(200);
  return await response.json<RawAnswer>();
}

/** `rawCall` at the whole `url`, kept as the caller wrote it: `new URL(path, base)` would rewrite it. */
async function rawCallUrl(url: string, headers: Record<string, string> = {}) {
  const dashboard = await platform.getWorker('dashboard');
  const response = await dashboard.fetch(
    `https://dashboard.void.app/raw?app=inbox&url=${encodeURIComponent(url)}`,
    { headers: { 'x-raw-headers': JSON.stringify(headers) } },
  );
  expect(response.status).toBe(200);
  return await response.json<RawAnswer>();
}

async function visitsOf(slug: string): Promise<Array<InboxVisit>> {
  const worker = await platform.getWorker(slug);
  return await (await worker.fetch(`https://${slug}.void.app/visits`)).json<Array<InboxVisit>>();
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
          // The API binds a script of its own that runs this class, with the same code and app
          // bindings (`hostRoomAndLiveClasses`). Here the app's Worker runs it.
          durableObjects: liveBinding(tenant),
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

/**
 * A call as dispatch delivers it, straight to the inbox's Worker: the caller headers dispatch sets,
 * which the Worker trusts because only dispatch can reach it. Dispatch's own route check never
 * runs, so the inbox's runtime decides alone.
 */
async function deliverToInbox(path: string, init: Record<string, unknown> = {}): Promise<Response> {
  const inbox = await platform.getWorker('inbox');
  return await inbox.fetch(`https://inbox.void.app${path}`, {
    ...init,
    headers: {
      [VoidHeader.CallerTarget.name]: PROJECT_IDS.inbox,
      [VoidHeader.CallerApp.name]: 'dashboard',
      [VoidHeader.CallerDepth.name]: '1',
    },
  });
}

describe('the callee refuses an app call the route that runs it does not grant', () => {
  it('runs a route file whose allowApps names the caller (the baseline)', async () => {
    const response = await deliverToInbox('/api/items/7');
    expect(await response.json()).toMatchObject({ caller: { app: 'dashboard' } });
  });

  it.each([
    ['a static route without allowApps beside a granted dynamic one', '/api/items/secret'],
    ['a route file without allowApps', '/api/private'],
    ['a route whose allowApps names another caller', '/api/other-only'],
    ['files/[...].ts at /files, beside a granted root catch-all', '/files'],
    ['Better Auth', '/api/auth/get-session'],
    ['a Void endpoint', '/__void/ready'],
  ])('refuses %s before it runs', async (_, path) => {
    const response = await deliverToInbox(path);
    expect(response.status).toBe(403);
    // As dispatch refuses, so dispatch can tell the caller it was refused.
    expect(response.headers.get(VoidHeader.AppError.name)).toBe('refused');
    await response.body?.cancel();
    expect(await visitsOf('inbox')).toEqual([]);
  });

  it('refuses a method the granted route file does not answer', async () => {
    // The root catch-all answers GET only, so a POST that it would match runs nothing granted.
    const response = await deliverToInbox('/elsewhere', { method: 'POST', body: '{}' });
    expect(response.status).toBe(403);
    expect(response.headers.get(VoidHeader.AppError.name)).toBe('refused');
    await response.body?.cancel();
  });
});

describe('a call dispatch refuses before the callee runs', () => {
  it('delivers a listed caller on a listed route (the baseline)', async () => {
    const response = await callFromDashboard('inbox', '/api/whoami', ALICE);
    expect(response.status).toBe(200);
    expect(await visitsOf('inbox')).toHaveLength(1);
  });

  it('refuses a project the callee does not list in callers', async () => {
    const { proj_dashboard: _, ...others } = routingEntries.inbox.appCallers as Record<
      string,
      string
    >;
    expect(others).toEqual({ proj_other: 'other' });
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

  // Dispatch matched the caller's path, `//h/...`, where the root catch-all grants the call, then
  // delivered `new URL(pathname, base)`, which reads `//h` as a host and drops it, so the callee
  // ran a route the match never saw. Now the callee gets the path dispatch matched.
  it.each([
    ['https://x//h/api/items/secret', '/api/items/secret'],
    [String.raw`https://x/\h/api/items/secret`, '/api/items/secret'],
    ['https://x//h/api/auth/get-session', 'Better Auth'],
    [String.raw`https://x/\h/api/auth/get-session`, 'Better Auth'],
  ])('delivers %s as matched, never as %s', async (url) => {
    const answer = await rawCallUrl(url);
    expect(answer.status, answer.body).toBe(200);
    expect(JSON.parse(answer.body)).toMatchObject({
      route: 'catch-all',
      path: new URL(url).pathname,
      caller: { app: 'dashboard' },
    });
  });

  it('refuses /files, which the router runs as files/[...].ts, not the granted root catch-all', async () => {
    // The baseline: the root catch-all takes the call.
    const granted = await callFromDashboard('inbox', '/elsewhere', ALICE);
    expect(await granted.json()).toMatchObject({ route: 'catch-all', path: '/elsewhere' });
    const inbox = await platform.getWorker('inbox');
    await inbox.fetch('https://inbox.void.app/visits', { method: 'DELETE' });
    await control('/app-call-logs');
    await expectRefusedBeforeInbox(await callFromDashboard('inbox', '/files', ALICE), 'refused');
    // Dispatch matches /files to files/[...].ts, as the inbox's router does.
    expect(await (await control('/app-call-logs')).json()).toEqual([
      expect.objectContaining({ result: 'refused', reason: 'route_not_listed' }),
    ]);
  });

  it.each(['/shared', '/shared/', '/shared/a/b'])(
    'delivers %s to a granted trailing catch-all, which the router runs for it',
    async (path) => {
      const response = await callFromDashboard('inbox', path, ALICE, {
        method: 'POST',
        body: '{}',
        headers: { 'content-type': 'application/json' },
      });
      expect(await response.json()).toMatchObject({
        route: 'shared',
        caller: { app: 'dashboard' },
      });
    },
  );

  it("refuses a call only the callee's route gate catches, as dispatch refuses one", async () => {
    // A routing entry that grants a route the deployed Worker's own allowApps doesn't, as an
    // entry out of step with its deploy would.
    const routes = routingEntries.inbox.appCallRoutes as Array<Record<string, unknown>>;
    await putRouting('inbox', {
      ...routingEntries.inbox,
      appCallRoutes: [{ pattern: '/api/private', apps: ['dashboard'] }, ...routes],
    });
    await control('/app-call-logs');
    await control('/data-points');
    try {
      await expectRefusedBeforeInbox(
        await callFromDashboard('inbox', '/api/private', ALICE),
        'refused',
      );
    } finally {
      await putRouting('inbox', routingEntries.inbox);
    }
    expect(await (await control('/app-call-logs')).json()).toEqual([
      expect.objectContaining({
        result: 'refused',
        reason: 'callee_route',
        route: '/api/private',
        person: ALICE.sub,
        status: 403,
      }),
    ]);
    // The callee ran its route gate, so the call counts as its request.
    const points = await (
      await control('/data-points')
    ).json<
      Array<{
        blobs: Array<string>;
      }>
    >();
    expect(points.filter((point) => point.blobs[1] === 'app')).toHaveLength(1);
  });

  it.each(['/__void/ready', '/__void/email/receipt/v1', '/__scheduled', '/__queue'])(
    'refuses %s, as public dispatch does, under a granted root catch-all',
    async (path) => {
      await expectRefusedBeforeInbox(await callFromDashboard('inbox', path, ALICE), 'refused');
    },
  );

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

  it('delivers a call to a project whose subdomains are redirected to its project domain', async () => {
    await putRouting('inbox', {
      ...routingEntries.inbox,
      projectDomain: {
        hostname: 'example-inbox.dev',
        subdomains: true,
        redirectsOldSubdomains: true,
      },
    });
    try {
      const answer = await rawCall('inbox', '/api/whoami', {});
      expect(answer.status).toBe(200);
      expect(answer.headers.location).toBeUndefined();
      expect(await visitsOf('inbox')).toHaveLength(1);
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

  it('logs the person a verified grant names when it refuses the call after the grant', async () => {
    await control('/app-call-logs');
    const answer = await rawCall('inbox', '/api/whoami', {
      [VoidHeader.PersonAuth.name]: await mintGrant({}),
      [VoidHeader.CallerDepth.name]: '4',
    });
    expect(answer.status).toBe(403);
    expect(await (await control('/app-call-logs')).json()).toEqual([
      expect.objectContaining({ result: 'refused', reason: 'depth', person: ALICE.sub }),
    ]);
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

  it('issues no grant for a static asset dispatch serves itself', async () => {
    const assets = await platform.getKVNamespace('STATIC_ASSETS', 'dispatch');
    await routing.put('manifest:dep-static', JSON.stringify({ '/notes.txt': 'notes-hash' }));
    await assets.put('assets/' + PROJECT_IDS.dashboard + '/notes-hash', 'static notes');
    await putRouting('dashboard', {
      ...routingEntries.dashboard,
      staticDeploymentId: 'dep-static',
    });
    try {
      await control('/grant-key-reads');
      const asset = await visit('dashboard', '/notes.txt', ALICE);
      expect(await asset.text()).toBe('static notes');
      expect(await (await control('/grant-key-reads')).json()).toBe(0);
    } finally {
      await putRouting('dashboard', routingEntries.dashboard);
      await routing.delete('manifest:dep-static');
      await assets.delete('assets/' + PROJECT_IDS.dashboard + '/notes-hash');
    }
    // A request the dashboard's Worker answers still gets one, so its calls carry the person.
    const call = await callFromDashboard('inbox', '/api/whoami', ALICE);
    expect(await call.json()).toMatchObject({ person: { email: ALICE.email } });
    expect(await (await control('/grant-key-reads')).json()).toBeGreaterThan(0);
  });

  it('gives no person on a call from a cron', async () => {
    const dashboard = await platform.getWorker('dashboard');
    const run = await dashboard.fetch('https://dashboard.void.app/__void/scheduled', {
      method: 'POST',
      headers: { [VoidHeader.CronAuth.name]: PROXY_TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ cron: '0 * * * *', scheduledTime: Date.now() }),
    });
    expect(run.status, await run.clone().text()).toBe(200);
    const calls = await (
      await dashboard.fetch('https://dashboard.void.app/cron-calls')
    ).json<Array<InboxVisit>>();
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
    expect((await response.json<InboxVisit>()).person).toBeNull();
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
    const own = await (await visit('inbox', '/api/me', ALICE)).json<InboxVisit>();
    expect(own.user).toMatchObject({ email: ALICE.email, emailVerified: true });
    const call = await (await callFromDashboard('inbox', '/api/whoami', ALICE)).json<InboxVisit>();
    expect(call.person?.email).toBe(ALICE.email);
    expect(call.user).toBeNull();
  });

  it("'existing' gives no user, and creates none, for a person without an account", async () => {
    const call = await (
      await callFromDashboard('inbox-existing', '/api/whoami', BOB)
    ).json<InboxVisit>();
    expect(call.person?.email).toBe(BOB.email);
    expect(call.user).toBeNull();
    expect(await usersNamed('inbox-existing', BOB.email)).toEqual([]);
  });

  it("'existing' gives a person their verified account", async () => {
    const own = await (await visit('inbox-existing', '/api/me', DAVE)).json<InboxVisit>();
    expect(own.user).toMatchObject({ email: DAVE.email, emailVerified: true });
    const call = await (
      await callFromDashboard('inbox-existing', '/api/whoami', DAVE)
    ).json<InboxVisit>();
    expect(call.user).toEqual(own.user);
  });

  it("'create' gives a new person a new account, and no cookie reaches the caller", async () => {
    expect(await usersNamed('inbox-create', BOB.email)).toEqual([]);
    const response = await callFromDashboard('inbox-create', '/api/whoami', BOB);
    expect(response.headers.get('set-cookie')).toBeNull();
    const call = await response.json<InboxVisit>();
    const created = await usersNamed('inbox-create', BOB.email);
    expect(created).toEqual([{ id: call.user?.id, email: BOB.email, emailVerified: 1 }]);
  });

  it('calls the callee at its own hostname on a workers.dev installation', async () => {
    const workersDev = { subdomain: 'team', installationId: 'inst-123456abcdef' };
    const application = {
      baseDomain: 'team.workers.dev',
      zoneName: '',
      dedicatedZone: false,
      workersDev,
    };
    await control(
      `/app-calls?${new URLSearchParams({ application: JSON.stringify(application), base: application.baseDomain }).toString()}`,
    );
    try {
      const answer = await rawCall('inbox', '/api/client', {});
      expect(answer.status, answer.body).toBe(200);
      expect(JSON.parse(answer.body)).toMatchObject({
        host: platformProjectWorkersDevHostname(
          { id: PROJECT_IDS.inbox, slug: 'inbox' },
          workersDev,
        ),
      });
    } finally {
      await control('/app-calls');
    }
  });

  it("calls the callee at its own host, without the port of the caller's URL", async () => {
    const answer = await rawCallUrl('https://inbox.void.app:8080/api/client');
    expect(answer.status, answer.body).toBe(200);
    expect(JSON.parse(answer.body)).toMatchObject({ host: 'inbox.void.app' });
  });

  it('answers unavailable when dispatch cannot read its routing', async () => {
    await control('/app-calls?routing=fail');
    try {
      const dashboard = await platform.getWorker('dashboard');
      const response = await dashboard.fetch(
        'https://dashboard.void.app/call?app=inbox&path=/api/whoami',
      );
      expect(await response.json()).toEqual({ appCallError: 'unavailable' });
    } finally {
      await control('/app-calls');
    }
  });

  it('gives the callee no client address the caller set', async () => {
    const answer = await rawCall('inbox', '/api/client', {
      'CF-Connecting-IP': '203.0.113.7',
      'X-Forwarded-For': '203.0.113.8',
      'X-Real-IP': '203.0.113.9',
    });
    expect(answer.status, answer.body).toBe(200);
    expect(JSON.parse(answer.body)).toMatchObject({
      connectingIp: null,
      forwardedFor: null,
      realIp: null,
    });
  });

  it('gives the callee no cf the caller set', async () => {
    const answer = await rawCall('inbox', '/api/client', {}, { country: 'ZZ' });
    expect(answer.status, answer.body).toBe(200);
    expect((JSON.parse(answer.body) as { cf: { country?: unknown } | null }).cf?.country).not.toBe(
      'ZZ',
    );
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

      const call = await (await callFromDashboard(slug, '/api/whoami', CAROL)).json<InboxVisit>();
      expect(call.person?.email).toBe(CAROL.email);
      expect(call.user).toBeNull();
      expect(await usersNamed(slug, CAROL.email)).toEqual([
        { id, email: CAROL.email, emailVerified: 0 },
      ]);

      const own = await (await visit(slug, '/api/me', CAROL)).json<InboxVisit>();
      expect(own.user).toEqual({ id, email: CAROL.email, emailVerified: true });
      expect(await usersNamed(slug, CAROL.email)).toEqual([
        { id, email: CAROL.email, emailVerified: 1 },
      ]);
      const after = await (await callFromDashboard(slug, '/api/whoami', CAROL)).json<InboxVisit>();
      expect(after.user).toEqual(own.user);
    },
  );
});

describe('responses', () => {
  it.each(['unavailable', 'not_configured', 'timeout'])(
    "returns a callee's own Void-App-Error: %s as its response, not an AppCallError",
    async (code) => {
      const response = await callFromDashboard('inbox', `/api/whoami?app-error=${code}`, ALICE);
      expect(response.status).toBe(200);
      expect(response.headers.get(VoidHeader.AppError.name)).toBeNull();
      expect(await response.json()).toMatchObject({ caller: { app: 'dashboard' } });
    },
  );

  it('lets a callee refuse its own caller with Void-App-Error: refused, and nothing else', async () => {
    const response = await callFromDashboard('inbox', '/api/whoami?app-error=refused', ALICE);
    expect(await response.json()).toEqual({ appCallError: 'refused' });
  });

  it('meters a call as an app request to the callee', async () => {
    await control('/data-points');
    await callFromDashboard('inbox', '/api/whoami', ALICE);
    const points = await (
      await control('/data-points')
    ).json<
      Array<{
        indexes: Array<string>;
        blobs: Array<string>;
        doubles: Array<number>;
      }>
    >();
    const app = points.filter((point) => point.blobs[1] === 'app');
    expect(app).toHaveLength(1);
    expect(app[0].indexes).toEqual([PROJECT_IDS.inbox]);
    expect(app[0].blobs.slice(0, 5)).toEqual([PROJECT_IDS.inbox, 'app', 'GET', '200', 'inbox']);
    expect(app[0].doubles[0]).toBe(1);
  });
});

describe('a redirect the called route returns', () => {
  it.each(['/api/whoami', 'https://elsewhere.example/api/whoami'])(
    'reaches the caller unfollowed when it leads to %s',
    async (to) => {
      const response = await callFromDashboard(
        'inbox',
        `/api/moved?to=${encodeURIComponent(to)}`,
        ALICE,
        { redirect: 'manual' },
      );
      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe(to);
      expect(await visitsOf('inbox')).toEqual([]);
    },
  );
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
    const answer = await response.json<{
      sha256: string;
      bytes: number;
      contentType: string;
      started: number;
      finished: number;
    }>();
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

/** One SSE event a dashboard tab received, its data parsed. */
type TabEvent = { event: string; data: { topic?: string; data?: unknown } };

/** What the inbox's stream saw from other apps: see `fixtures/app-calls/inbox/src/live.ts`. */
type InboxLiveStats = {
  connects: number;
  subscribes: Array<{
    topic: string;
    caller: { app: string } | null;
    owner: string | null;
    person: { email: string } | null;
  }>;
};

async function waitFor<Value>(
  read: () => Promise<Value>,
  done: (value: Value) => boolean,
  label: string,
  timeoutMs = 15_000,
): Promise<Value> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!done(value)) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}: ${JSON.stringify(value)}`);
    }
    await sleep(50);
    value = await read();
  }
  return value;
}

/**
 * A browser tab on the dashboard's stream at `path`, through dispatch and Access: the `void/live`
 * protocol by hand, a stream opened with a connection id and subscribes posted beside it.
 */
async function openDashboardTab(path: string, person: Person | null) {
  const connectionId = crypto.randomUUID();
  const response = await visit('dashboard', `${path}?connectionId=${connectionId}`, person, {
    headers: { accept: 'text/event-stream' },
  });
  expect(response.status).toBe(200);
  const events: Array<TabEvent> = [];
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = '';
  const reading = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        return;
      }
      buffered += value;
      let end: number;
      while ((end = buffered.indexOf('\n\n')) !== -1) {
        const block = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        const event = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (event && data) {
          events.push({ event, data: JSON.parse(data) as TabEvent['data'] });
        }
      }
    }
  })().catch(() => {});
  const ready = await waitFor(
    async () => events.find((event) => event.event === 'ready'),
    (event) => event !== undefined,
    'the ready event',
  );
  const { generation } = ready!.data as { generation: number };
  return {
    events,
    /** Every `message` event the tab received on `topic`. */
    messages(topic: string) {
      return events.filter((event) => event.event === 'message' && event.data.topic === topic);
    },
    async send(operations: Array<Record<string, unknown>>) {
      const answer = await visit('dashboard', path, person, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ connectionId, generation, operations }),
      });
      expect(answer.status, await answer.clone().text()).toBe(200);
      return await answer.json<{ results: Array<{ ok: boolean }> }>();
    },
    async subscribe(topic: string) {
      const { results } = await this.send([{ kind: 'subscribe', id: topic, topic }]);
      expect(results).toMatchObject([{ ok: true }]);
    },
    async close() {
      await reader.cancel().catch(() => {});
      await reading;
    },
  };
}

async function inboxLive(init?: Record<string, unknown>, query = ''): Promise<Response> {
  const inbox = await platform.getWorker('inbox');
  return await inbox.fetch(`https://inbox.void.app/live-stats${query}`, init);
}

async function inboxLiveStats(): Promise<InboxLiveStats> {
  return await (await inboxLive()).json<InboxLiveStats>();
}

async function publishFromInbox(topic: string, data: unknown): Promise<void> {
  const response = await inboxLive(
    { method: 'POST', body: JSON.stringify(data) },
    `?topic=${encodeURIComponent(topic)}`,
  );
  expect(response.status).toBe(204);
}

type DataPoint = { indexes: Array<string>; blobs: Array<string>; doubles: Array<number> };

async function appRequestsToInbox(): Promise<Array<DataPoint>> {
  const points = await (await control('/data-points')).json<Array<DataPoint>>();
  return points.filter(
    (point) => point.blobs[1] === 'app' && point.indexes[0] === PROJECT_IDS.inbox,
  );
}

describe('live subscriptions relayed between apps', () => {
  beforeEach(async () => {
    await inboxLive({ method: 'DELETE' });
  });

  it("delivers the inbox's publish to every dashboard tab over one upstream", async () => {
    const first = await openDashboardTab('/live', ALICE);
    const second = await openDashboardTab('/live', BOB);
    try {
      await first.subscribe('inbox:presence');
      await second.subscribe('inbox:presence');
      await waitFor(
        inboxLiveStats,
        (stats) => stats.subscribes.length >= 1,
        'the relay to subscribe',
      );
      // The second tab joins the first tab's upstream instead of opening its own.
      await sleep(500);
      const stats = await inboxLiveStats();
      expect(stats.connects).toBe(1);
      expect(stats.subscribes.map((seen) => seen.topic)).toEqual(['presence']);

      await publishFromInbox('presence', { online: 2 });
      await waitFor(
        async () => [first.messages('inbox:presence'), second.messages('inbox:presence')],
        ([a, b]) => a.length === 1 && b.length === 1,
        'both tabs to receive the event',
      );
      expect(first.messages('inbox:presence')[0].data).toMatchObject({ data: { online: 2 } });
      expect(second.messages('inbox:presence')[0].data).toMatchObject({ data: { online: 2 } });
    } finally {
      await first.close();
      await second.close();
    }
  }, 60_000);

  it('subscribes as the dashboard alone, even for a tab with Access identity', async () => {
    // The dashboard's stream takes no anonymous tabs, so this tab's request carried Alice.
    const anonymous = await visit('dashboard', `/live?connectionId=${crypto.randomUUID()}`, null);
    expect(anonymous.status).toBe(403);
    await anonymous.body?.cancel();

    const tab = await openDashboardTab('/live', ALICE);
    try {
      await tab.subscribe('inbox:Person:2');
      const { subscribes } = await waitFor(
        inboxLiveStats,
        (stats) => stats.subscribes.length >= 1,
        'the relay to subscribe',
      );
      expect(subscribes).toEqual([
        { topic: 'Person:2', caller: { app: 'dashboard' }, owner: 'app:dashboard', person: null },
      ]);
    } finally {
      await tab.close();
    }
  }, 60_000);

  it('refuses the relay at a stream route without allowApps for the dashboard', async () => {
    // Dispatch refuses the route itself, as for any call to it.
    const answer = await rawCall('inbox', `/private-live?connectionId=${crypto.randomUUID()}`, {});
    expect(answer.status).toBe(403);
    expect(answer.headers[VoidHeader.AppError.name.toLowerCase()]).toBe('refused');

    // The same topic through the dashboard's stream that relays the allowed route, beside it.
    const refused = await openDashboardTab('/private-relay', ALICE);
    const allowed = await openDashboardTab('/live', ALICE);
    try {
      await refused.subscribe('inbox:Person:3');
      await allowed.subscribe('inbox:Person:3');
      await waitFor(
        inboxLiveStats,
        (stats) => stats.subscribes.length >= 1,
        'the allowed relay to subscribe',
      );
      await publishFromInbox('Person:3', { name: 'Ada' });
      await waitFor(
        async () => allowed.messages('inbox:Person:3'),
        (messages) => messages.length === 1,
        'the allowed tab to receive the event',
      );
      await sleep(500);
      expect(refused.messages('inbox:Person:3')).toEqual([]);
      // Only the allowed relay reached the inbox's stream.
      expect(await inboxLiveStats()).toMatchObject({
        connects: 1,
        subscribes: [{ topic: 'Person:3', caller: { app: 'dashboard' } }],
      });
    } finally {
      await refused.close();
      await allowed.close();
    }
  }, 60_000);

  it("meters the relay's connect and subscribe as app requests to the inbox", async () => {
    const tab = await openDashboardTab('/live', ALICE);
    try {
      await tab.subscribe('inbox:Person:4');
      await waitFor(
        inboxLiveStats,
        (stats) => stats.subscribes.length >= 1,
        'the relay to subscribe',
      );
      await sleep(500);
      const app = await appRequestsToInbox();
      console.info('[app-calls] relay metering', {
        appRequests: app.map((point) => point.blobs.slice(1, 4).join(' ')),
      });
      // The SSE connect, then the control request that subscribes.
      expect(app.map((point) => point.blobs.slice(0, 5))).toEqual([
        [PROJECT_IDS.inbox, 'app', 'GET', '200', 'inbox'],
        [PROJECT_IDS.inbox, 'app', 'POST', '200', 'inbox'],
      ]);
      expect(app.map((point) => point.doubles[0])).toEqual([1, 1]);
    } finally {
      await tab.close();
    }
  }, 60_000);
});
