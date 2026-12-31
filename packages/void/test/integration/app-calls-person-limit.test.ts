import { randomBytes } from 'node:crypto';
/**
 * How long a call is for the person whose request the app is handling (record 0105), on a native
 * deploy: 60 seconds from when their request entered, as on a platform. Two built Workers run in
 * one test server. The dashboard signs people in with `cloudflareAccess()`, and its `callApp()`
 * binding reaches the inbox's `VoidAppCall` entrypoint, as the native deploy's service binding does.
 *
 * No test waits a minute: the dashboard replaces its own `Date.now()`, which the runtime reads.
 */
import { once } from 'node:events';
import { copyFileSync, cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import {
  getRootConfigPath,
  getWorkerConfigPath,
  getWorkerDir,
} from '@cloudflare/build-output-utils';
import { createTestServer } from '@cloudflare/test-server';
import { appCallBindingName } from '@void/deploy-core';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { resolveVoidAuthMigrationSchema } from '../../src/auth/drizzle.ts';
import { loadVoidAuthRuntime } from '../../src/auth/node.ts';
import { migrate } from '../../src/testing/d1.ts';

const packageRoot = join(import.meta.dirname, '../..');
const AUDIENCE = 'dashboard-aud';
const PERSON = 'person@example.test';
const LIMIT = 60_000;

const dashboardFiles: Record<string, string> = {
  // A dependency with its own older SDK. Its sender and handler don't share the app's scope.
  'node_modules/helper/package.json': JSON.stringify({ type: 'module', main: 'index.js' }),
  'node_modules/helper/index.js': `export { callApp } from 'void/apps';
export { getCaller } from 'void/handler';`,
  'node_modules/helper/node_modules/void/package.json': JSON.stringify({
    type: 'module',
    exports: { './apps': './apps.js', './handler': './handler.js' },
  }),
  'node_modules/helper/node_modules/void/apps.js':
    'export function callApp() { throw new Error("old sender"); }',
  'node_modules/helper/node_modules/void/handler.js':
    'export function getCaller() { return null; }',
  'routes/helper.ts': `import { callApp, getCaller } from 'helper';
import { defineHandler } from 'void';
import { advance } from '../src/clock';
export const allowApps = ['inbox'];
export const GET = defineHandler(async (c) => {
  advance(Number(c.req.query('after') ?? 0));
  const { person } = await (await callApp('inbox', '/api/person')).json();
  return c.json({ person, caller: getCaller()?.app ?? null });
});`,
  'void.config.ts': `export default {
    cloudflare: { compatibility_date: '2026-03-24' },
    apps: { inbox: { project: 'inbox-prod' } },
    callers: { inbox: 'inbox-prod' },
  };`,
  'auth.ts': `import { defineAuth } from 'void/auth';
import { cloudflareAccess } from 'void/auth/cloudflare-access';
import { askFromAuth } from './src/from-auth';
export default defineAuth(({ defaults, env }) => ({
  ...defaults,
  async trustedOrigins(request) {
    if (request?.headers.has('x-ask')) await askFromAuth();
    // Better Auth asks once without a request, as it starts.
    return request ? ['https://partner.example'] : [];
  },
  plugins: [
    cloudflareAccess({
      teamDomain: String(env.ACCESS_TEAM_DOMAIN),
      audience: ${JSON.stringify(AUDIENCE)},
    }),
  ],
}));
`,
  // Stops the clock once \`stop()\` runs, so a request's age is exactly what \`advance()\` makes it.
  'src/clock.ts': `const real = Date.now;
let now: number | null = null;
Date.now = () => now ?? real();
export const stop = () => { now = real(); };
export const advance = (ms: number) => { now = (now ?? real()) + ms; };
`,
  'src/ask.ts': `import { callApp } from 'void/apps';
/** Who the inbox says the call was for. */
export async function whoIsAsking(): Promise<string | null> {
  const response = await callApp('inbox', '/api/person');
  return (await response.json<{ person: string | null }>()).person;
}
`,
  'routes/stop-clock.ts': `import { defineHandler } from 'void';
import { stop } from '../src/clock';
export const POST = defineHandler((c) => {
  stop();
  return c.body(null, 204);
});
`,
  'routes/call.ts': `import { defineHandler } from 'void';
import { getAuth } from 'void/auth';
import { whoIsAsking } from '../src/ask';
import { advance } from '../src/clock';
export const allowApps = ['inbox'];
export const GET = defineHandler(async (c) => {
  advance(Number(c.req.query('after') ?? 0));
  // Verifies the person only now, late in their request.
  const token = c.req.header('x-late-token');
  if (token) {
    await getAuth(c).api.getSession({
      headers: new Headers({ 'cf-access-jwt-assertion': token }),
    });
  }
  return c.json({ person: await whoIsAsking() });
});
`,
  // Calls from the app's auth configuration, and who they were for.
  'src/from-auth.ts': `import { fetch } from 'void/client';
import { whoIsAsking } from './ask';
export const askedFromAuth: Array<unknown> = [];
export async function askFromAuth() {
  askedFromAuth.push({ user: (await fetch('/me')).user, person: await whoIsAsking() });
}
`,
  'routes/me.ts': `import { defineHandler } from 'void';
import { getUser } from 'void/auth';
export const GET = defineHandler(() => ({ user: getUser()?.email ?? null }));
`,
  'routes/asked-from-auth.ts': `import { defineHandler } from 'void';
import { askedFromAuth } from '../src/from-auth';
export const GET = defineHandler(() => askedFromAuth.splice(0));
`,
  // Who is signed in, who a call is for, and who a call from the app's call to itself is for.
  'routes/ask.ts': `import { defineHandler } from 'void';
import { getUser } from 'void/auth';
import { fetch } from 'void/client';
import { whoIsAsking } from '../src/ask';
export const POST = defineHandler(async () => ({
  user: getUser()?.email ?? null,
  person: await whoIsAsking(),
  inner: (await fetch('/call')).person,
}));
`,
  // One call as the stream opens and one a minute later, on the same request.
  'routes/stream.ts': `import { defineHandler } from 'void';
import { whoIsAsking } from '../src/ask';
import { advance } from '../src/clock';
export const GET = defineHandler(() => {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    async start(controller) {
      const first = await whoIsAsking();
      advance(${LIMIT});
      controller.enqueue(encoder.encode(JSON.stringify([first, await whoIsAsking()])));
      controller.close();
    },
  }));
});
`,
  // The same calls, each made while the server reads the next part of the body.
  'routes/pull.ts': `import { defineHandler } from 'void';
import { whoIsAsking } from '../src/ask';
import { advance } from '../src/clock';
export const GET = defineHandler(() => {
  const encoder = new TextEncoder();
  return new Response(ReadableStream.from((async function* () {
    yield encoder.encode('[');
    advance(${LIMIT} - 1);
    yield encoder.encode(JSON.stringify(await whoIsAsking()) + ',');
    advance(1);
    yield encoder.encode(JSON.stringify(await whoIsAsking()) + ']');
  })()));
});
`,
  // Who the user is, and who a call is for, at each point of what `beginRequest()` returns.
  'routes/begin.ts': `import { beginRequest, defineHandler } from 'void';
import { getUser } from 'void/auth';
import { whoIsAsking } from '../src/ask';
const encoder = new TextEncoder();
const ask = async () => JSON.stringify([getUser()?.email ?? null, await whoIsAsking()]);
const send = async (controller) => {
  controller.enqueue(encoder.encode(await ask()));
  controller.close();
};
const answers = {
  fn: async () => new Response(await ask()),
  start: () => new Response(new ReadableStream({ start: send })),
  pull: () => new Response(new ReadableStream({ pull: send })),
  'pull without a queue': () => new Response(new ReadableStream({ pull: send }, { highWaterMark: 0 })),
  'an async generator': () => new Response(ReadableStream.from((async function* () {
    yield encoder.encode(await ask());
  })())),
};
export const GET = defineHandler((c) => beginRequest(() => answers[c.req.query('from')]()));
`,
  // Pass on what the file Worker, or the inbox, answers.
  'routes/partial.ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) => c.env.FILES.fetch(c.req.url));
`,
  'routes/inbox-partial.ts': `import { defineHandler } from 'void';
import { callApp } from 'void/apps';
export const GET = defineHandler((c) => callApp('inbox', '/api/partial' + new URL(c.req.url).search));
`,
  'routes/background.ts': `import { defineHandler, waitUntil } from 'void';
import { whoIsAsking } from '../src/ask';
import { advance } from '../src/clock';
let asked: Array<string | null> | null = null;
export const POST = defineHandler((c) => {
  asked = null;
  waitUntil((async () => {
    const first = await whoIsAsking();
    advance(${LIMIT});
    asked = [first, await whoIsAsking()];
  })());
  return c.body(null, 202);
});
export const GET = defineHandler((c) => c.json(asked));
`,
};

const inboxFiles: Record<string, string> = {
  'void.config.ts': `export default {
    cloudflare: { compatibility_date: '2026-03-24' },
    apps: { dashboard: { project: 'dashboard-prod' } },
    callers: { dashboard: 'dashboard-prod' },
  };`,
  'routes/api/person.ts': `import { defineHandler, getAccessIdentity } from 'void';
export const allowApps = ['dashboard'];
export const GET = defineHandler((c) =>
  c.json({ person: getAccessIdentity(c.req.raw)?.email ?? null }),
);
`,
  'routes/api/partial.ts': `import { defineHandler } from 'void';
export const allowApps = ['dashboard'];
export const GET = defineHandler((c) => c.env.FILES.fetch(c.req.url));
`,
  // Calls the dashboard, which calls back. That second call is the dashboard's own.
  'routes/api/bounce.ts': `import { defineHandler } from 'void';
import { callApp } from 'void/apps';
export const GET = defineHandler((c) =>
  callApp('dashboard', c.req.query('helper') ? '/helper' : '/call', { headers: { 'x-late-token': c.req.header('x-late-token') ?? '' } }),
);
`,
};

const teamKey = await generateKeyPair('RS256', { extractable: true });
const publicJwk = { ...(await exportJWK(teamKey.publicKey)), kid: 'team-key', use: 'sig' };
/** The first 1000 bytes of a compressed file, which can't be decompressed. */
const compressedPart = {
  gzip: gzipSync(randomBytes(4000)).subarray(0, 1000),
  br: brotliCompressSync(randomBytes(4000)).subarray(0, 1000),
};
/**
 * Answers with that part. A Worker, because the test server decompresses what other servers send,
 * while a response from one Worker to another stays compressed, as it does from a real server.
 */
const filesWorker = {
  name: 'files',
  compatibilityDate: '2026-03-24',
  manifest: {
    mainModule: 'index.js',
    modules: {
      'index.js': {
        type: 'esm',
        contents: `const parts = ${JSON.stringify({
          gzip: compressedPart.gzip.toString('base64'),
          br: compressedPart.br.toString('base64'),
        })};
export default {
  fetch(request) {
    const encoding = new URL(request.url).searchParams.get('encoding');
    return new Response(Uint8Array.from(atob(parts[encoding]), (char) => char.charCodeAt(0)), {
      status: 206,
      headers: { 'content-encoding': encoding, 'content-range': 'bytes 0-999/4000' },
      encodeBody: 'manual',
    });
  },
};`,
      },
    },
  },
};
const certs = createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ keys: [publicJwk] }));
});
certs.listen(0, '127.0.0.1');
await once(certs, 'listening');
const team = `http://127.0.0.1:${(certs.address() as AddressInfo).port}`;

function accessToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ email: PERSON, type: 'app' })
    .setIssuer(team)
    .setAudience(AUDIENCE)
    .setSubject('sub-person')
    .setIssuedAt(now)
    .setNotBefore(now)
    .setExpirationTime(now + 3600)
    .setProtectedHeader({ alg: 'RS256', kid: 'team-key' })
    .sign(teamKey.privateKey);
}

const directories: Array<string> = [];

async function build(name: string, files: Record<string, string>): Promise<string> {
  const root = await createPackageFixtureDir(packageRoot, `app-calls-person-limit-${name}-`);
  directories.push(root);
  const all: Record<string, string> = {
    'package.json': JSON.stringify({ name, type: 'module' }),
    'vite.config.ts':
      "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
    ...files,
  };
  await Promise.all(
    Object.entries(all).map(async ([file, source]) => {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), source);
    }),
  );
  await mkdir(join(root, 'node_modules'), { recursive: true });
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
  return root;
}

type BuiltWorkerConfig = { name: string; env?: Record<string, unknown> };

const readWorker = (root: string) =>
  JSON.parse(readFileSync(getWorkerConfigPath(root), 'utf8')) as BuiltWorkerConfig;

/** A copy of a build for the test server, with `env` added to its Worker's bindings. */
function serve(root: string, env: Record<string, unknown>): { projectDir: string } {
  const projectDir = mkdtempSync(join(tmpdir(), 'app-calls-person-limit-'));
  directories.push(projectDir);
  const worker = readWorker(root);
  worker.env = { ...worker.env, ...env };
  cpSync(getWorkerDir(root), getWorkerDir(projectDir), { recursive: true });
  copyFileSync(getRootConfigPath(root), getRootConfigPath(projectDir));
  writeFileSync(getWorkerConfigPath(projectDir), JSON.stringify(worker));
  return { projectDir };
}

/** The service binding a native deploy gives `caller` for the app it calls. */
const appCallBinding = (worker: string, caller: string) => ({
  type: 'worker',
  worker,
  exportName: 'VoidAppCall',
  props: { caller },
});

const server = createTestServer();
let dashboardUrl: URL;
let inboxName: string;

beforeAll(async () => {
  const [dashboardRoot, inboxRoot] = await Promise.all([
    build('dashboard', dashboardFiles),
    build('inbox', inboxFiles),
  ]);
  const dashboardName = readWorker(dashboardRoot).name;
  inboxName = readWorker(inboxRoot).name;
  const vars = {
    ACCESS_TEAM_DOMAIN: team,
    BETTER_AUTH_SECRET: 'void-test-better-auth-secret-0123456789abcdef',
  };
  const files = { type: 'worker', worker: filesWorker.name };
  await server.update({
    workers: [
      serve(dashboardRoot, {
        ...Object.fromEntries(
          Object.entries(vars).map(([name, value]) => [name, { type: 'text', value }]),
        ),
        [appCallBindingName('inbox')]: appCallBinding(inboxName, 'dashboard-prod'),
        FILES: files,
      }),
      serve(inboxRoot, {
        [appCallBindingName('dashboard')]: appCallBinding(dashboardName, 'inbox-prod'),
        FILES: files,
      }),
      { miniflareConfig: filesWorker as never },
    ],
  });
  ({ url: dashboardUrl } = await server.listen());
  const env = await server.getWorker().getEnv<{ DB: D1Database }>();
  const auth = await loadVoidAuthRuntime(dashboardRoot, 'sqlite', join(dashboardRoot, 'auth.ts'));
  await migrate(env.DB, [], resolveVoidAuthMigrationSchema(auth, vars));
}, 180_000);

afterAll(async () => {
  certs.close();
  await server.close();
  await Promise.all(directories.map((path) => rm(path, { recursive: true, force: true })));
});

async function dashboard(path: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(new URL(path, dashboardUrl), init);
  expect(response.ok, `${path}: ${response.status} ${await response.clone().text()}`).toBe(true);
  return response;
}

/** Stops the dashboard's clock, so the next request enters at a time that then moves only by hand. */
const stopClock = () => dashboard('/stop-clock', { method: 'POST' });
const signedIn = async () => ({ headers: { 'cf-access-jwt-assertion': await accessToken() } });

/** The bytes on the wire. `fetch()` would decompress them. */
async function readRaw(path: string, headers: IncomingHttpHeaders) {
  const sent = request(new URL(path, dashboardUrl), { headers }).end();
  const [response] = (await once(sent, 'response')) as [IncomingMessage];
  return { status: response.statusCode, headers: response.headers, body: await buffer(response) };
}

describe('a part of a compressed file that an app passes on', () => {
  it.each([
    ['gzip', 'a signed-in user', '/partial'],
    ['br', 'a signed-in user', '/partial'],
    ['gzip', 'an app call', '/inbox-partial'],
    ['br', 'an app call', '/inbox-partial'],
  ] as const)('arrives unchanged: %s, for %s', async (encoding, visitor, path) => {
    const headers = visitor === 'an app call' ? {} : (await signedIn()).headers;
    const part = await readRaw(`${path}?encoding=${encoding}`, headers);
    expect(part.status).toBe(206);
    expect(part.headers).toMatchObject({
      'content-encoding': encoding,
      'content-length': '1000',
      'content-range': 'bytes 0-999/4000',
    });
    expect(part.body.equals(compressedPart[encoding])).toBe(true);
  });
});

describe('a call for a person on a native deploy', () => {
  it('uses the app’s sender, deadline and caller in a dependency with its own SDK', async () => {
    await stopClock();
    const init = await signedIn();
    expect(await (await dashboard('/helper', init)).json()).toEqual({
      person: PERSON,
      caller: null,
    });
    expect(await (await dashboard('/helper?after=60000', init)).json()).toEqual({
      person: null,
      caller: null,
    });
    const bounced = await server
      .getWorker(inboxName)
      .fetch('https://inbox.invalid/api/bounce?helper=1');
    expect(await bounced.json()).toEqual({ person: null, caller: 'inbox' });
  });

  it.each([
    ['at once', 0, PERSON],
    ['just before 60 seconds', LIMIT - 1, PERSON],
    ['at 60 seconds', LIMIT, null],
    ['just after 60 seconds', LIMIT + 1, null],
  ])('%s after their request began', async (_when, after, person) => {
    await stopClock();
    const response = await dashboard(`/call?after=${after}`, await signedIn());
    expect(await response.json()).toEqual({ person });
  });

  it.each(['fn', 'start', 'pull', 'pull without a queue', 'an async generator'])(
    'is for the signed-in user in beginRequest(), from %s',
    async (from) => {
      await stopClock();
      const response = await dashboard(`/begin?from=${encodeURIComponent(from)}`, await signedIn());
      expect(await response.json()).toEqual([PERSON, PERSON]);
    },
  );

  it('is for the user that the request is signed in as', async () => {
    const ask = async (origin: string) => {
      const { headers } = await signedIn();
      const init = { method: 'POST', headers: { ...headers, origin } };
      return (await dashboard('/ask', init)).json();
    };
    expect(await ask(dashboardUrl.origin)).toEqual({ user: PERSON, person: PERSON, inner: PERSON });
    expect(await ask('https://other.example')).toEqual({ user: null, person: null, inner: null });
  });

  it("is for nobody until the app's auth has decided who is signed in", async () => {
    const nobody = { user: null, person: null };
    const ask = async (origin: string) => {
      const { headers } = await signedIn();
      const init = { method: 'POST', headers: { ...headers, origin, 'x-ask': '1' } };
      const answer = await (await dashboard('/ask', init)).json();
      const asked = await (await dashboard('/asked-from-auth')).json<Array<unknown>>();
      return { answer, asked };
    };
    const trusted = await ask('https://partner.example');
    expect(trusted.asked[0]).toEqual(nobody);
    expect(trusted.answer).toEqual({ user: PERSON, person: PERSON, inner: PERSON });

    const other = await ask('https://other.example');
    expect(other.asked.length).toBeGreaterThan(0);
    expect(other.asked).toEqual(other.asked.map(() => nobody));
    expect(other.answer).toEqual({ user: null, person: null, inner: null });
  });

  it('counts from when the request entered, not from when the person was verified', async () => {
    const late = async () => ({ headers: { 'x-late-token': await accessToken() } });
    await stopClock();
    expect(await (await dashboard('/call', await late())).json()).toEqual({ person: PERSON });
    await stopClock();
    expect(await (await dashboard(`/call?after=${LIMIT}`, await late())).json()).toEqual({
      person: null,
    });
  });

  it('starts a new 60 seconds with a new request', async () => {
    await stopClock();
    const init = await signedIn();
    expect(await (await dashboard(`/call?after=${LIMIT}`, init)).json()).toEqual({ person: null });
    expect(await (await dashboard('/call', init)).json()).toEqual({ person: PERSON });
  });

  it('ends during a stream that stays open', async () => {
    await stopClock();
    expect(await (await dashboard('/stream', await signedIn())).json()).toEqual([PERSON, null]);
  });

  it('ends while the server reads the body of a stream', async () => {
    await stopClock();
    expect(await (await dashboard('/pull', await signedIn())).json()).toEqual([PERSON, null]);
  });

  it('ends during waitUntil() work', async () => {
    await stopClock();
    await dashboard('/background', { method: 'POST', ...(await signedIn()) });
    await vi.waitFor(
      async () => expect(await (await dashboard('/background')).json()).toEqual([PERSON, null]),
      { timeout: 10_000 },
    );
  });

  it('never passes through a request that is itself an app call', async () => {
    const response = await server.getWorker(inboxName).fetch('https://inbox.invalid/api/bounce', {
      headers: { 'x-late-token': await accessToken() },
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text)).toEqual({ person: null });
  });
});
