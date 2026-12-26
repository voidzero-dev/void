/**
 * WebSockets in `callApp()` (record 0105) end to end: the real dispatch Worker and two built Void
 * apps in Miniflare. `front-door` is public and `workshop` is behind Access. A computer opens a
 * WebSocket on front-door, which passes it to workshop's entry point, `computers/[computer].ws.ts`.
 *
 * As in `app-calls.test.ts`, the harness does what the API does at deploy: the `__VOID_APP_*`
 * binding with its props, the platform bindings, and each project's routing entry.
 */
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { connect as connectTcp } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { appCallBindingName } from '@void/deploy-core';
import type { DeployArtifact } from '@void/deploy-core';
import { VoidHeader } from '@void/edge';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { rolldown } from 'rolldown';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';

const workspaceRoot = fileURLToPath(new URL('../../../../../', import.meta.url).href);
const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url).href);
const voidPackage = join(workspaceRoot, 'packages/void');
const vp = join(voidPackage, 'node_modules/vite-plus/bin/vp');

const TEAM_DOMAIN = 'https://sockets.cloudflareaccess.com';
const AUDIENCE = 'sockets-aud';
const SLUGS = ['front-door', 'workshop'] as const;
type Slug = (typeof SLUGS)[number];
const projectId = (slug: string) => `proj_${slug.replace('-', '')}`;

type Socket = {
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: never) => void): void;
};
type SocketResponse = Response & { webSocket: Socket | null };
type LocalFetch = (url: string, init?: Record<string, unknown>) => Promise<SocketResponse>;
type LocalPlatform = {
  ready: Promise<URL>;
  dispatchFetch: LocalFetch;
  getWorker(name: string): Promise<{ fetch: LocalFetch }>;
  getKVNamespace(
    binding: string,
    worker: string,
  ): Promise<{ put(key: string, value: string): Promise<void> }>;
  unsafeEvictDurableObject(
    worker: string,
    className: string,
    options: { name: string },
  ): Promise<void>;
  dispose(): Promise<void>;
};
type HookRun = {
  hook: string;
  caller: { app: string } | null;
  person: unknown;
  user: unknown;
  [key: string]: unknown;
};

let workDir: string;
let platform: LocalPlatform;
let signingKey: CryptoKey;
const manifests = {} as Record<Slug, DeployArtifact['manifest']>;

function runNode(cwd: string, args: Array<string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath as string, args, {
      cwd,
      env: { ...process.env, NODE_ENV: 'production', VOID_DEPLOY_BUILD: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`node ${args.join(' ')}: ${code}\n${output}`)),
    );
  });
}

const PACKAGE_SCRIPT = `
import { writeFile } from 'node:fs/promises';
import { prepareDeployArtifact } from 'void/deploy';
const { artifact } = await prepareDeployArtifact(process.cwd());
await writeFile('artifact.json', JSON.stringify(artifact));
`;

/** `allowApps` replaces the line that declares it in the app's WebSocket files. */
async function buildApp(slug: Slug, name: string = slug, allowApps?: string | null) {
  const root = join(workDir, name);
  await cp(join(fixtures, 'app-call-sockets', slug), root, { recursive: true });
  if (allowApps !== undefined) {
    for (const file of ['computers/[computer].ws.ts', 'sensors/[sensor].ws.ts']) {
      const path = join(root, 'routes', file);
      if (allowApps === null) {
        await rm(path);
        continue;
      }
      const source = await readFile(path, 'utf8');
      await writeFile(path, source.replace(/^export const allowApps.*$/m, allowApps));
    }
  }
  if (allowApps === null) {
    // An earlier build recorded the classes here.
    await cp(join(workDir, 'versions/door/void.lock.json'), join(root, 'void.lock.json'));
  }
  await mkdir(join(root, 'node_modules'));
  await symlink(voidPackage, join(root, 'node_modules/void'), 'junction');
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module', name: slug }));
  await writeFile(
    join(root, 'vite.config.mjs'),
    "import { voidPlugin } from 'void';\nexport default { plugins: [voidPlugin()] };\n",
  );
  await runNode(root, [vp, 'build']);
  await runNode(root, ['--input-type=module', '-e', PACKAGE_SCRIPT]);
  return JSON.parse(await readFile(join(root, 'artifact.json'), 'utf8')) as DeployArtifact;
}

async function bundleDispatch(): Promise<string> {
  const build = await rolldown({
    input: join(fixtures, 'app-calls/dispatch.ts'),
    external: [/^cloudflare:/, /^node:/],
    platform: 'neutral',
  });
  const { output } = await build.generate({ format: 'esm', codeSplitting: false });
  await build.close();
  return output[0].code;
}

function tenantModules(name: string, { manifest, workerFiles = {} }: DeployArtifact) {
  const main = manifest.workerMain ?? 'index.js';
  return [main, ...Object.keys(workerFiles).filter((file) => file !== main)].flatMap((file) =>
    file.endsWith('.map')
      ? []
      : [
          {
            type: 'ESModule',
            path: join(workDir, 'deployed', name, file),
            contents: (Buffer as BufferConstructor).from(workerFiles[file], 'base64'),
          },
        ],
  );
}

/** The production routing entry the API writes at cutover (`publishAppCallRouting`). */
function routingEntry(slug: Slug): Record<string, unknown> {
  const { apps, callers, appCallRoutes, ...manifest } = manifests[slug];
  const { appCallSocketRoutes } = manifest as { appCallSocketRoutes?: unknown };
  return {
    workerName: slug,
    projectId: projectId(slug),
    userId: 'usr_owner',
    ...(slug === 'workshop' && {
      zeroTrust: {
        teamDomain: TEAM_DOMAIN,
        audiences: [{ hostname: '*.void.app', audience: AUDIENCE }],
      },
    }),
    ...(apps && { callsApps: true }),
    ...(callers && {
      appCallers: Object.fromEntries(
        Object.entries(callers).map(([app, { project }]) => [projectId(project), app]),
      ),
      appCallRoutes,
      appCallSocketRoutes,
    }),
  };
}

async function putRouting(slug: Slug, changes: Record<string, unknown> = {}): Promise<void> {
  const routing = await platform.getKVNamespace('ROUTING', 'dispatch');
  await routing.put(slug, JSON.stringify({ ...routingEntry(slug), ...changes }));
}

async function startPlatform(workers: Array<object>): Promise<LocalPlatform> {
  const require = createRequire(import.meta.url);
  const miniflarePath = createRequire(require.resolve('wrangler')).resolve('miniflare');
  const { Miniflare, convertV4MiniflareOptions } = (await import(
    pathToFileURL(miniflarePath).href
  )) as {
    Miniflare: new (options: object) => LocalPlatform;
    convertV4MiniflareOptions(options: object): object;
  };
  const started = new Miniflare(convertV4MiniflareOptions({ workers }));
  await started.ready;
  return started;
}

beforeAll(async () => {
  workDir = await realpath(await mkdtemp(join(tmpdir(), 'void-app-call-sockets-')));
  const keys = await generateKeyPair('RS256', { extractable: true });
  signingKey = keys.privateKey;
  const jwk = { ...(await exportJWK(keys.publicKey)), alg: 'RS256', kid: 'sockets', use: 'sig' };
  const [frontDoor, workshop, dispatchCode] = await Promise.all([
    buildApp('front-door'),
    buildApp('workshop'),
    bundleDispatch(),
  ]);
  const artifacts = { 'front-door': frontDoor, workshop };
  platform = await startPlatform([
    {
      name: 'dispatch',
      modules: true,
      script: dispatchCode,
      compatibilityDate: '2026-02-12',
      kvNamespaces: ['ROUTING', 'ISR_CACHE', 'STATIC_ASSETS'],
      r2Buckets: ['STATIC_ASSETS_R2'],
      serviceBindings: { TENANT_FRONT_DOOR: 'front-door', TENANT_WORKSHOP: 'workshop' },
      outboundService: (request: Request) =>
        request.url === `${TEAM_DOMAIN}/cdn-cgi/access/certs`
          ? Response.json({ keys: [jwk] })
          : new Response('unexpected outbound request', { status: 502 }),
    },
    ...SLUGS.map((slug) => {
      const { manifest } = artifacts[slug];
      manifests[slug] = manifest;
      return {
        name: slug,
        modulesRoot: join(workDir, 'deployed', slug),
        modules: tenantModules(slug, artifacts[slug]),
        compatibilityDate: manifest.compatibilityDate,
        compatibilityFlags: manifest.compatibilityFlags,
        durableObjects: Object.fromEntries(
          (manifest.websocket?.classes ?? []).map((className) => [
            className,
            { className, useSQLite: true },
          ]),
        ),
        bindings: {
          __PROJECT_ID: projectId(slug),
          __VOID_PROXY_TOKEN: 'sockets-proxy-token',
          __VOID_ACCESS_IDENTITY: '2',
          __VOID_PROJECT_SLUG: slug,
        },
        serviceBindings: Object.fromEntries(
          Object.entries(manifest.apps ?? {}).map(([name, { project }]) => [
            appCallBindingName(name),
            {
              name: 'dispatch',
              entrypoint: 'AppCallDispatcher',
              props: {
                caller: projectId(slug),
                target: { projectId: projectId(project), slug: project },
              },
            },
          ]),
        ),
      };
    }),
  ]);
  const routing = await platform.getKVNamespace('ROUTING', 'dispatch');
  await routing.put('__void:person-grant-key:v1', 'sockets-grant-key');
  await routing.put('__void:usage-signing-key:v1', 'sockets-usage-key');
  await Promise.all(SLUGS.map((slug) => putRouting(slug)));
}, 300_000);

afterAll(async () => {
  await platform?.dispose();
  if (workDir) {
    await rm(workDir, { recursive: true, force: true });
  }
});

/** What workshop's hooks ran with since the last read. Read past dispatch, which nobody else can. */
async function hookRuns(): Promise<Array<HookRun>> {
  const workshop = await platform.getWorker('workshop');
  return await (await workshop.fetch('https://workshop.void.app/log')).json<Array<HookRun>>();
}

async function connections(computer: string, job?: string): Promise<number> {
  const workshop = await platform.getWorker('workshop');
  const query = new URLSearchParams({ computer, ...(job !== undefined && { job }) });
  const response = await workshop.fetch(`https://workshop.void.app/run?${query}`);
  return (await response.json<{ connections: number }>()).connections;
}

/** The places front-door's connections take on workshop, by room. `forget` frees them all. */
async function places(query = ''): Promise<Array<{ count: number; until: number }>> {
  const workshop = await platform.getWorker('workshop');
  const url = `https://workshop.void.app/room-control?counter=front-door${query}`;
  return await (await workshop.fetch(url)).json<Array<{ count: number; until: number }>>();
}
const placesTaken = async () => (await places()).reduce((total, { count }) => total + count, 0);

/** Ends each connection the running test opened. */
const opened: Array<() => void> = [];

beforeEach(async () => {
  await hookRuns();
});

// Here rather than in each test, so one that fails leaves the next ones the places it took.
afterEach(async () => {
  try {
    await expect
      .poll(
        async () => {
          // Again each time, as a test that failed may still be opening some.
          for (const close of opened.splice(0)) {
            close();
          }
          return await placesTaken();
        },
        { timeout: 60_000 },
      )
      .toBe(0);
  } finally {
    await places('&forget=');
  }
}, 90_000);

const UPGRADE = { upgrade: 'websocket' };

/** Opens a WebSocket on `url` as an outside client. `socket` is unset when the answer isn't a 101. */
async function open(url: string, headers: Record<string, string> = {}, on = platform) {
  const response = await on.dispatchFetch(url, { headers: { ...UPGRADE, ...headers } });
  const messages: Array<unknown> = [];
  const closed: { code?: number; reason?: string } = {};
  const socket = response.webSocket;
  socket?.accept();
  opened.push(() => {
    try {
      socket?.close(1000);
    } catch {
      // The test closed it itself.
    }
  });
  socket?.addEventListener('message', ({ data }: { data: string }) => {
    messages.push(JSON.parse(data));
  });
  socket?.addEventListener('close', ({ code, reason }: { code: number; reason: string }) => {
    Object.assign(closed, { code, reason });
  });
  return { response, socket, messages, closed };
}

const connect = (computer: string) =>
  open('https://front-door.void.app/connect', { 'x-computer-key': `key-of-${computer}` });
/** front-door's `/try`: `callApp()` to `path`, answering with the error's code when it throws. */
const tryPath = (path: string, query = '', headers: Record<string, string> = {}) =>
  open(`https://front-door.void.app/try?path=${encodeURIComponent(path)}${query}`, headers);

async function signIn(): Promise<Record<string, string>> {
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({ type: 'app', email: 'alice@company.test' })
    .setSubject('alice-sub')
    .setIssuer(TEAM_DOMAIN)
    .setAudience(AUDIENCE)
    .setIssuedAt(now - 60)
    .setExpirationTime(now + 3600)
    .setProtectedHeader({ alg: 'RS256', kid: 'sockets' })
    .sign(signingKey);
  return { 'Cf-Access-Jwt-Assertion': token };
}

describe('a computer connects', () => {
  it('opens the WebSocket on workshop, and messages flow both ways', async () => {
    const { response, socket, messages, closed } = await connect('build-mac-07');
    expect(response.status).toBe(101);
    socket!.send(JSON.stringify({ job: 8812 }));
    await expect.poll(() => messages).toEqual([{ echo: { job: 8812 } }]);
    expect(await connections('build-mac-07', 'test widgets')).toBe(1);
    await expect.poll(() => messages.at(-1)).toEqual({ run: 'test widgets' });
    socket!.close(4000, 'bye');
    await expect.poll(() => closed).toEqual({ code: 4000, reason: 'bye' });
    await expect.poll(() => connections('build-mac-07')).toBe(0);
  });

  it('tells every hook which app is calling, and that it acts for nobody', async () => {
    const { socket, messages } = await connect('build-mac-08');
    socket!.send('1');
    await expect.poll(() => messages.length).toBe(1);
    socket!.close(1000);
    const runs: Array<HookRun> = [];
    await expect
      .poll(async () => {
        runs.push(...(await hookRuns()));
        return runs.map(({ hook }) => hook);
      })
      .toEqual(['onBeforeConnect', 'onConnect', 'onMessage', 'onClose']);
    for (const run of runs) {
      expect(run).toMatchObject({ caller: { app: 'front-door' }, person: null, user: null });
    }
  });

  it('carries a 31 MiB message', async () => {
    const { socket, messages } = await connect('big');
    const length = 31 * 1024 * 1024;
    socket!.send(JSON.stringify('x'.repeat(length - 2)));
    await expect.poll(() => messages, { timeout: 20_000 }).toEqual([{ length: length - 2 }]);
  }, 30_000);

  it('stops two apps that call each other through messages at four calls deep', async () => {
    const response = await platform.dispatchFetch('https://front-door.void.app/loop');
    expect(await response.text()).toBe(
      String.raw`socket > "call > socket > \"call > socket refused\""`,
    );
  });

  it('answers 426, and leaves nothing open, when a plain request reaches the door', async () => {
    const response = await platform.dispatchFetch('https://front-door.void.app/connect', {
      headers: { 'x-computer-key': 'key-of-plain' },
    });
    expect(response.status).toBe(426);
    await expect.poll(() => connections('plain')).toBe(0);
  });

  it('passes on what onBeforeConnect answered instead', async () => {
    const { response } = await connect('retired');
    expect([response.status, await response.text()]).toEqual([410, 'Retired']);
  });
});

describe('everyone and everything else is refused', () => {
  it('a computer that was never approved', async () => {
    const { response } = await open('https://front-door.void.app/connect');
    expect([response.status, await response.text()]).toEqual([401, 'Unknown computer']);
    expect(await hookRuns()).toEqual([]);
  });

  it.each([
    ['a room without allowApps', '/planning/roadmap'],
    ['an HTTP route with allowApps', '/api/github'],
    ['a path nothing answers', '/nothing'],
    ["Void's own paths", '/__void/ready'],
  ])('%s', async (_what, path) => {
    const { response } = await tryPath(path);
    expect(await response.json()).toEqual({ appCallError: 'refused' });
    expect(await hookRuns()).toEqual([]);
  });

  it("a room for people that workshop's own rewrite leads to", async () => {
    const { response } = await tryPath('/computers/legacy');
    expect(response.webSocket).toBeNull();
    expect(response.status).toBe(403);
    expect(await hookRuns()).toEqual([]);
  });

  it("a signed-in person's plain request to the entry point", async () => {
    const response = await platform.dispatchFetch(
      'https://workshop.void.app/computers/build-mac-07',
      { headers: await signIn() },
    );
    expect(response.status).toBe(403);
    expect(await hookRuns()).toEqual([]);
  });

  it('an ordinary call to the entry point', async () => {
    const { response } = await tryPath('/computers/build-mac-07', '&plain=1');
    expect(await response.json()).toEqual({ appCallError: 'refused' });
  });

  it('a signed-in person at the entry point', async () => {
    const { response } = await open(
      'https://workshop.void.app/computers/build-mac-07',
      await signIn(),
    );
    expect(response.status).toBe(403);
    expect(await hookRuns()).toEqual([]);
  });

  it('a signed-in person whose headers look like a call from front-door', async () => {
    const { response } = await open('https://workshop.void.app/computers/build-mac-07', {
      ...(await signIn()),
      [VoidHeader.CallerTarget.name]: projectId('workshop'),
      [VoidHeader.CallerApp.name]: 'front-door',
      [VoidHeader.CallerDepth.name]: '1',
    });
    expect(response.status).toBe(403);
    expect(await hookRuns()).toEqual([]);
  });

  it('someone who is not signed in', async () => {
    const { response } = await open('https://workshop.void.app/computers/build-mac-07');
    expect(response.webSocket).toBeNull();
    expect(await hookRuns()).toEqual([]);
  });

  it('every one of them past dispatch too, by workshop itself', async () => {
    const workshop = await platform.getWorker('workshop');
    const deliver = (path: string, headers: Record<string, string>) =>
      workshop.fetch(`https://workshop.void.app${path}`, {
        headers: {
          [VoidHeader.CallerTarget.name]: projectId('workshop'),
          [VoidHeader.CallerDepth.name]: '1',
          ...headers,
        },
      });
    const asFrontDoor = { [VoidHeader.CallerApp.name]: 'front-door' };
    const refused = await Promise.all([
      deliver('/planning/roadmap', { ...asFrontDoor, ...UPGRADE }),
      deliver('/api/github', { ...asFrontDoor, ...UPGRADE }),
      deliver('/computers/build-mac-07', asFrontDoor),
      deliver('/computers/build-mac-07', { [VoidHeader.CallerApp.name]: 'other', ...UPGRADE }),
      deliver('/computers/build-mac-07', { [VoidHeader.CallerApp.name]: 'nobody', ...UPGRADE }),
    ]);
    expect(refused.map((response) => response.status)).toEqual([403, 403, 403, 403, 403]);
    for (const response of refused) {
      expect(response.headers.get(VoidHeader.AppError.name)).toBe('refused');
    }
    expect(await hookRuns()).toEqual([]);
  });
});

/** The room of `computer`, changed or run from outside it. See the fixture's `01.room-control.ts`. */
async function room(computer: string, query: Record<string, string> = {}) {
  const workshop = await platform.getWorker('workshop');
  const search = new URLSearchParams({ computer, ...query });
  const response = await workshop.fetch(`https://workshop.void.app/room-control?${search}`);
  return await response.json<{ open: number; alarm: number | null; closeAt: Array<number> }>();
}

/**
 * The room's object leaves memory with its connections open, as when it hibernates or is deployed.
 * One that nobody used for 10 seconds has already done so by itself, and then can't be evicted.
 */
const sleepRoom = (on: LocalPlatform, className: string, name: string) =>
  on.unsafeEvictDurableObject('workshop', className, { name }).catch((error: unknown) => {
    if (!String(error).includes('it is not currently running')) {
      throw error;
    }
  });

const hibernate = (computer: string) =>
  sleepRoom(platform, 'ComputersComputerWs', `computer=${computer}`);

const MINUTE = 60_000;

/**
 * A computer on a real connection, for the close frame it gets. The local runtime sends the frame
 * and leaves the TCP connection open, which other clients wait for before they report a close.
 */
async function connectOverTcp(
  computer: string,
  { answersClose = true, on = platform, path = '/connect', host = 'front-door', headers = {} } = {},
) {
  const { hostname, port } = await on.ready;
  const closed: { code?: number; reason?: string } = {};
  const tcp = connectTcp(Number(port), hostname);
  opened.push(() => tcp.destroy());
  const sent = {
    Host: `${host}.void.app`,
    'X-Computer-Key': `key-of-${computer}`,
    Upgrade: 'websocket',
    Connection: 'Upgrade',
    'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
    ...headers,
  };
  tcp.write(
    `GET ${path} HTTP/1.1\r\n${Object.entries(sent)
      .map(([name, value]) => `${name}: ${value}\r\n`)
      .join('')}\r\n`,
  );
  const status = await new Promise<string>((resolve, reject) => {
    tcp.once('data', (head: Buffer) => resolve(head.toString('latin1').slice(9, 12)));
    tcp.once('error', reject);
  });
  tcp.on('data', (frame: Buffer) => {
    if ((frame[0] & 0x0f) === 8) {
      const payload = frame.subarray(2, 2 + frame[1]);
      Object.assign(closed, {
        code: payload.readUInt16BE(0),
        reason: payload.subarray(2).toString(),
      });
      if (answersClose) {
        // Completes the handshake, with an all-zero mask.
        const header = Uint8Array.of(0x88, 0x80 | payload.length, 0, 0, 0, 0);
        tcp.end(Uint8Array.of(...header, ...payload));
      }
    }
  });
  /** Sends one text message, with a 64-bit length and an all-zero mask. */
  const send = (text: Uint8Array) => {
    const header = new DataView(new ArrayBuffer(14));
    header.setUint16(0, 0x81_ff);
    header.setBigUint64(2, BigInt(text.length));
    tcp.write(new Uint8Array(header.buffer));
    tcp.write(text);
  };
  return { status, closed, send };
}

describe('a room for people', () => {
  it("opens for a signed-in person as before, and still can't set an alarm", async () => {
    const { response } = await open('https://workshop.void.app/planning/roadmap', await signIn());
    expect(response.status).toBe(101);
    expect(await hookRuns()).toMatchObject([
      {
        hook: 'roadmap onConnect',
        caller: null,
        person: { email: 'alice@company.test' },
        alarm: 'refused',
      },
    ]);
  });
});

describe('what ends a connection', () => {
  it('closes it 45 to 60 minutes after it opened, by an alarm', async () => {
    const before = Date.now();
    const { status, closed } = await connectOverTcp('timed');
    expect(status).toBe('101');
    const { alarm, closeAt } = await room('timed');
    expect(alarm).toBe(closeAt[0]);
    expect(alarm! - before).toBeGreaterThanOrEqual(45 * MINUTE);
    expect(alarm! - Date.now()).toBeLessThanOrEqual(60 * MINUTE);
    // Nothing yet.
    await room('timed', { alarm: '' });
    expect(closed).toEqual({});
    await room('timed', { change: JSON.stringify({ closeAt: Date.now() - 1 }), alarm: '' });
    await expect.poll(() => closed).toEqual({ code: 1012, reason: 'reconnect' });
  });

  it('keeps closing on time when the app deletes its storage or sets an alarm', async () => {
    const { socket, messages, closed } = await connect('cleared');
    const { alarm } = await room('cleared');
    socket!.send('"clear"');
    await expect.poll(() => messages.length).toBe(1);
    expect((await room('cleared')).alarm).toBe(alarm);
    socket!.send('"transaction"');
    await expect.poll(() => messages.length).toBe(2);
    expect((await room('cleared')).alarm).toBe(alarm);
    socket!.send('"alarm"');
    await expect
      .poll(() => messages.at(-1))
      .toEqual({ error: "Error: ws: A WebSocket route with allowApps can't set an alarm." });
    expect((await room('cleared')).alarm).toBe(alarm);
    expect(closed).toEqual({});
  });

  it('counts a computer that reconnects while its last connection is closing for its whole time', async () => {
    // How long the counter holds the room's place.
    const latest = async () => Math.max(...(await places()).map(({ until }) => until));
    const first = await connect('slow-to-close');
    const before = await latest();
    await sleep(300);
    first.socket!.close(1000);
    await sleep(100);
    const again = await connect('slow-to-close');
    expect(again.response.status).toBe(101);
    expect(await latest()).toBeGreaterThanOrEqual(before + 300);
  });

  it('leaves out of the room a connection it has just closed', async () => {
    await connect('listed');
    const { socket, messages } = await connect('listed');
    socket!.send('"close the other"');
    await expect.poll(() => messages).toEqual([{ closed: 1, left: 1, found: 0 }]);
  });

  it('leaves the newer connection open when an older one in the room is up', async () => {
    const older = await connectOverTcp('two');
    await room('two', { change: JSON.stringify({ closeAt: Date.now() - 1 }) });
    const newer = await connect('two');
    await expect.poll(() => older.closed.code).toBe(1012);
    expect(newer.closed).toEqual({});
    newer.socket!.send('1');
    await expect.poll(() => newer.messages).toEqual([{ echo: 1 }]);
  });

  it('keeps the connection and who is calling through hibernation', async () => {
    const { socket, messages } = await connect('sleepy');
    await hookRuns();
    await hibernate('sleepy');
    socket!.send('1');
    await expect.poll(() => messages).toEqual([{ echo: 1 }]);
    expect(await hookRuns()).toMatchObject([{ hook: 'onMessage', caller: { app: 'front-door' } }]);
  });

  it('closes it before the next message is read once the app is no longer allowed', async () => {
    const { socket, messages, closed } = await connect('delisted');
    // As if a deploy removed front-door, or its name in callers now means another project.
    await room('delisted', { change: JSON.stringify({ project: 'someone-else' }) });
    await hookRuns();
    await hibernate('delisted');
    // A busy computer has more on the way.
    for (const message of ['1', '2', '3']) {
      socket!.send(message);
    }
    await expect.poll(() => closed).toEqual({ code: 1008, reason: 'not allowed' });
    expect(messages).toEqual([]);
    expect((await hookRuns()).map(({ hook }) => hook)).not.toContain('onMessage');
    // The app is allowed again.
    const again = await connect('delisted');
    expect(again.response.status).toBe(101);
  });

  it('allows 1,000 open connections, answers the next with 429, and takes one again after a close', async () => {
    const first = await connect('fleet-0');
    // Spread over rooms, as one computer has one room, and more than one at a time.
    const others: Array<Awaited<ReturnType<typeof connect>>> = [];
    for (let batch = 0; batch < 27; batch++) {
      others.push(
        ...(await Promise.all(
          Array.from({ length: 37 }, (_, index) => connect(`fleet-${batch * 37 + index + 1}`)),
        )),
      );
    }
    expect(others.filter(({ response }) => response.status === 101)).toHaveLength(999);
    const refused = await connect('fleet-last');
    expect(refused.response.status).toBe(429);
    expect(refused.response.headers.get('Retry-After')).toBe('60');
    // An onClose that throws gives its place back too.
    first.socket!.close(1000);
    await expect.poll(placesTaken).toBe(999);
    const throwing = await connect('throws-on-close');
    expect(throwing.response.status).toBe(101);
    throwing.socket!.close(1000);
    await expect.poll(placesTaken).toBe(999);
    // One place comes free, and two computers want it. The one that was refused costs nobody theirs.
    const race = await Promise.all([connect('fleet-a'), connect('fleet-b')]);
    expect(new Set(race.map(({ response }) => response.status))).toEqual(new Set([101, 429]));
    // Rooms that restart and take their computers back count them once.
    const restarted = await Promise.all(
      [1, 2, 3, 4, 5].map(async (index) => {
        await hibernate(`fleet-${index}`);
        others[index - 1].socket!.close(1000);
        await expect.poll(() => connections(`fleet-${index}`)).toBe(0);
        return await connect(`fleet-${index}`);
      }),
    );
    expect(restarted.map(({ response }) => response.status)).toEqual([101, 101, 101, 101, 101]);
    expect((await connect('fleet-one-more')).response.status).toBe(429);
  }, 120_000);
});

describe('connections that open at the same time in one room', () => {
  const control = async (query: string) => {
    const workshop = await platform.getWorker('workshop');
    await workshop.fetch(`https://workshop.void.app/room-control?${query}`);
  };
  /** A connection has got as far as `onConnect`, where it stays until the room is released. */
  const heldInOnConnect = () =>
    expect.poll(async () => (await hookRuns()).map(({ hook }) => hook)).toContain('onConnect');

  // Each fails while the first one, which already has its place, is still in onConnect.
  it.each([
    ['onBeforeConnect answers', '/computers/overlap?fail=answer', '', 410],
    ['onBeforeConnect throws', '/computers/overlap?fail=onBeforeConnect', '', 500],
    ['onConnect throws', '/computers/overlap?fail=onConnect', '', 500],
    ['the client leaves while it connects', '/computers/overlap', '&timeout=300', 502],
  ])('gives a place back once when %s', async (_when, path, query, status) => {
    await control('hold=on');
    const opening = connect('overlap');
    try {
      await expect.poll(placesTaken).toBe(1);
      await heldInOnConnect();
      expect((await tryPath(path, query)).response.status).toBe(status);
    } finally {
      await control('hold=off');
    }
    expect((await opening).response.status).toBe(101);
    await expect.poll(placesTaken).toBe(1);
    await sleep(200);
    expect(await placesTaken()).toBe(1);
  });

  it('have their timer before onConnect ends', async () => {
    await control('hold=on');
    const opening = connect('held');
    try {
      await heldInOnConnect();
      const { alarm, closeAt } = await room('held');
      expect(closeAt).toHaveLength(1);
      expect(alarm).toBe(closeAt[0]);
    } finally {
      await control('hold=off');
    }
    expect((await opening).response.status).toBe(101);
  });

  it('take one place each: the 999th and 1,000th open, and the 1,001st gets a 429', async () => {
    await places('&taken=998');
    await control('hold=on');
    const opening: Array<ReturnType<typeof connect>> = [];
    try {
      for (const taken of [999, 1000]) {
        opening.push(connect('overlap'));
        await heldInOnConnect();
        expect(await placesTaken()).toBe(taken);
      }
      expect((await connect('overlap')).response.status).toBe(429);
    } finally {
      await control('hold=off');
      await places('&taken=0');
    }
    const statuses = (await Promise.all(opening)).map(({ response }) => response.status);
    expect(statuses).toEqual([101, 101]);
    expect(await placesTaken()).toBe(2);
  });
});

describe('a connection that ends', () => {
  const control = async (query: string) => {
    const workshop = await platform.getWorker('workshop');
    await workshop.fetch(`https://workshop.void.app/room-control?${query}`);
  };
  /** Its place is free and nothing is left that would wake the room. */
  const leavesNothing = async (computer: string) => {
    await expect.poll(placesTaken).toBe(0);
    await expect.poll(async () => await room(computer)).toMatchObject({ open: 0, alarm: null });
  };

  it('frees its place before onClose, which can take its time', async () => {
    await places('&taken=999');
    const { socket } = await connect('held-on-close');
    expect((await connect('elsewhere')).response.status).toBe(429);
    await control('hold=on');
    try {
      socket!.close(1000);
      await expect.poll(placesTaken).toBe(999);
      expect((await connect('elsewhere')).response.status).toBe(101);
    } finally {
      await control('hold=off');
      await places('&taken=0');
    }
  });

  it('frees both places when two end at once', async () => {
    await control('hold=on');
    try {
      const two = [connect('held-on-close'), connect('held-on-close')];
      await control('hold=off');
      const sockets = (await Promise.all(two)).map(({ socket }) => socket!);
      expect(await placesTaken()).toBe(2);
      await control('hold=on');
      for (const socket of sockets) {
        socket.close(1000);
      }
      await leavesNothing('held-on-close');
    } finally {
      await control('hold=off');
    }
  });

  it('leaves nothing when onClose throws', async () => {
    const { socket } = await connect('throws-on-close');
    socket!.close(1000);
    await leavesNothing('throws-on-close');
  });

  it('leaves nothing when onConnect throws', async () => {
    expect((await tryPath('/computers/broken')).response.status).toBe(500);
    await leavesNothing('broken');
  });

  it('gives up its place after a minute in onBeforeConnect, and is refused when that ends', async () => {
    await control('hold=on');
    const opening = connect('stalled');
    try {
      await expect.poll(placesTaken).toBe(1);
      await expect
        .poll(async () => ((await room('stalled')).alarm ?? Infinity) - Date.now())
        .toBeLessThanOrEqual(60_000);
      await control('clock=61000');
      await room('stalled', { alarm: '' });
      await expect.poll(placesTaken).toBe(0);
    } finally {
      await control('hold=off');
      await control('clock=0');
    }
    const { response } = await opening;
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('60');
    expect((await hookRuns()).map(({ hook }) => hook)).toEqual(['onBeforeConnect']);
    await leavesNothing('stalled');
  });

  it('refuses a late onBeforeConnect even before the alarm runs', async () => {
    await control('hold=on');
    const opening = connect('stalled-late');
    try {
      await expect.poll(placesTaken).toBe(1);
      await control('clock=61000');
      await control('hold=off');
      const { response } = await opening;
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('60');
      expect((await hookRuns()).map(({ hook }) => hook)).toEqual(['onBeforeConnect']);
      await leavesNothing('stalled-late');
    } finally {
      await control('hold=off');
      await control('clock=0');
    }
  });

  it('gives up its place when the room restarted while it was opening', async () => {
    await control('hold=on');
    try {
      const { response } = await tryPath('/computers/stalled-again', '&timeout=300');
      expect(await response.json()).toEqual({ appCallError: 'timeout' });
      expect(await placesTaken()).toBe(1);
      await control('computer=stalled-again&restart=');
      // What its timer does.
      await room('stalled-again', { alarm: '' });
      await leavesNothing('stalled-again');
    } finally {
      await control('hold=off');
    }
  });

  it('leaves nothing when its message is over 32 MiB', async () => {
    const { send } = await connectOverTcp('too-big');
    await expect.poll(placesTaken).toBe(1);
    send(new Uint8Array(33 * 1024 * 1024).fill(120));
    await leavesNothing('too-big');
  });

  it.each([
    ['the app closes it', '"close me"', 4001],
    ['its message is not JSON', 'nonsense', 1007],
  ])('leaves nothing when %s and the client never answers', async (_when, message, code) => {
    const { send, closed } = await connectOverTcp('silent', { answersClose: false });
    send(new TextEncoder().encode(message));
    await expect.poll(() => closed.code).toBe(code);
    await leavesNothing('silent');
  });

  it('leaves nothing when its time is up and the client never answers', async () => {
    const { closed } = await connectOverTcp('silent', { answersClose: false });
    await room('silent', { change: JSON.stringify({ closeAt: Date.now() - 1 }), alarm: '' });
    await expect.poll(() => closed.code).toBe(1012);
    await leavesNothing('silent');
  });

  it('leaves nothing when the room wakes and its app is no longer allowed', async () => {
    const { closed } = await connectOverTcp('silent', { answersClose: false });
    await room('silent', { change: JSON.stringify({ name: 'retired' }) });
    await hibernate('silent');
    await room('silent');
    await expect.poll(() => closed.code).toBe(1008);
    expect((await room('silent')).alarm).toBeNull();
  });

  it('leaves the timer of the one that stays', async () => {
    const first = await connect('pair');
    const second = await connect('pair');
    const { closeAt } = await room('pair');
    first.socket!.close(1000);
    await expect.poll(placesTaken).toBe(1);
    const left = await room('pair');
    expect(left.closeAt).toHaveLength(1);
    expect(closeAt).toContain(left.closeAt[0]);
    await expect.poll(async () => (await room('pair')).alarm).toBe(left.closeAt[0]);
    second.socket!.close(1000);
    await leavesNothing('pair');
  });
});

/**
 * One room under several builds of workshop, as when a deploy or a rollback replaces its code. The
 * Worker below runs the real builds and picks the one that is live.
 */
describe('when a deploy changes who a WebSocket file takes', () => {
  const BUILDS = {
    people: '',
    door: "export const allowApps = ['front-door'];",
    other: "export const allowApps = ['other'];",
    // The files are gone. Built last, as it takes the classes from `door`'s build.
    gone: null,
  };
  type Build = keyof typeof BUILDS;
  const ROOMS = { ComputersComputerWs: 'computers/7', SensorsSensorWs: 'sensors/7' };
  let app: LocalPlatform;

  beforeAll(async () => {
    const names = Object.keys(BUILDS) as Array<Build>;
    const buildVersion = (name: Build) => buildApp('workshop', `versions/${name}`, BUILDS[name]);
    const built = await Promise.all(
      names.filter((name) => name !== 'gone').map((name) => buildVersion(name)),
    );
    built.push(await buildVersion('gone'));
    const contents = `import { DurableObject } from 'cloudflare:workers';
${names
  .map(
    (name, index) =>
      `import * as ${name} from './${name}/${built[index].manifest.workerMain ?? 'index.js'}';`,
  )
  // Every build registers its rooms for getRoom(), and `gone`, which has none, must not be last.
  .reverse()
  .join('\n')}
const builds = { ${names.join(', ')} };
const live = { worker: 'people', room: 'people' };
// Rooms from before WebSocket calls: they take an app's connection for a visitor's.
const before = (Room) => {
  class Before extends Room {
    fetch(request) {
      const headers = new Headers(request.headers);
      for (const name of [...headers.keys()].filter((name) => name.startsWith('void-caller-'))) {
        headers.delete(name);
      }
      return super.fetch(new Request(request, { headers }));
    }
  }
  Before.prototype.__voidTakesApps = undefined;
  return Before;
};
builds.before = Object.fromEntries(${JSON.stringify(Object.keys(ROOMS))}.map((name) => [name, before(people[name])]));
const room = (name) => class extends DurableObject {
  constructor(state, env) { super(state, env); return new builds[live.room][name](state, env); }
};
${Object.keys(ROOMS)
  .map((name) => `export const ${name} = room('${name}');`)
  .join('\n')}
export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/live') {
      Object.assign(live, Object.fromEntries(url.searchParams));
      return new Response();
    }
    return new builds[live.worker].default(ctx, env).fetch(request);
  },
};`;
    const { manifest } = built[0];
    app = await startPlatform([
      {
        name: 'workshop',
        modulesRoot: join(workDir, 'deployed/versions'),
        modules: [
          { type: 'ESModule', path: join(workDir, 'deployed/versions/index.js'), contents },
          ...names.flatMap((name, index) => tenantModules(`versions/${name}`, built[index])),
        ],
        compatibilityDate: manifest.compatibilityDate,
        compatibilityFlags: manifest.compatibilityFlags,
        durableObjects: Object.fromEntries(
          Object.keys(ROOMS).map((className) => [className, { className, useSQLite: true }]),
        ),
        bindings: {
          __PROJECT_ID: projectId('workshop'),
          __VOID_PROXY_TOKEN: 'versions',
          __VOID_ACCESS_IDENTITY: '2',
        },
      },
    ]);
  }, 300_000);

  afterAll(() => app?.dispose());

  const get = (path: string, headers: Record<string, string> = {}) =>
    app.dispatchFetch(`https://workshop.void.app${path}`, { headers });
  /** The Worker and the room run `build` from here on, and the room has woken up in it. */
  const deploy = async (build: Build, className: keyof typeof ROOMS) => {
    await get(`/live?worker=${build}&room=${build}`);
    await sleepRoom(app, className, ROOMS[className].replace('s/', '='));
  };
  /** Opens one as `caller`, whose call dispatch would deliver like this, or as a person. */
  const join7 = (className: keyof typeof ROOMS, caller?: string) =>
    open(
      `https://workshop.void.app/${ROOMS[className]}`,
      caller === undefined
        ? {}
        : {
            [VoidHeader.CallerTarget.name]: projectId('workshop'),
            [VoidHeader.CallerApp.name]: caller,
            [VoidHeader.CallerDepth.name]: '1',
          },
      app,
    );
  const hooks = async () =>
    (await (await get('/log')).json<Array<HookRun>>()).map(({ hook, caller }) => [
      hook,
      caller?.app ?? null,
    ]);
  const NOT_ALLOWED = { code: 1008, reason: 'not allowed' };

  describe.each(Object.keys(ROOMS) as Array<keyof typeof ROOMS>)('%s', (className) => {
    it.each([
      ['a person, when the file gets allowApps', 'people', undefined, 'door'],
      ['an app, when allowApps is removed', 'door', 'front-door', 'people'],
      ['an app, when allowApps names another', 'door', 'front-door', 'other'],
    ] as const)(
      'closes %s, before their next messages are read',
      async (_who, before, caller, after) => {
        await deploy(before, className);
        const { response, socket, messages, closed } = await join7(className, caller);
        expect(response.status).toBe(101);
        socket!.send('1');
        await expect.poll(() => messages).toEqual([{ echo: 1 }]);
        await deploy(after, className);
        await hooks();
        for (const message of ['2', '3', '4']) {
          socket!.send(message);
        }
        await expect.poll(() => closed).toEqual(NOT_ALLOWED);
        expect(messages).toEqual([{ echo: 1 }]);
        await expect.poll(hooks).toEqual([['onClose', caller ?? null]]);
      },
    );

    it('takes who the live code allows through a deploy, a rollback and a redeploy', async () => {
      const kept: Array<Awaited<ReturnType<typeof open>>> = [];
      for (const [build, allowed, refused] of [
        ['people', undefined, 'front-door'],
        ['door', 'front-door', undefined],
        ['people', undefined, 'front-door'],
        ['door', 'front-door', 'other'],
        ['other', 'other', 'front-door'],
      ] as const) {
        await deploy(build, className);
        // Its message wakes the room, and nothing it sends is read.
        kept.at(-1)?.socket!.send('1');
        await expect.poll(() => kept.at(-1)?.closed ?? NOT_ALLOWED).toEqual(NOT_ALLOWED);
        expect(kept.at(-1)?.messages ?? []).toEqual([]);
        expect((await join7(className, refused)).response.status).toBe(403);
        const next = await join7(className, allowed);
        expect(next.response.status).toBe(101);
        kept.push(next);
      }
    });

    it('keeps an app out of a room that still runs a version from before WebSocket calls', async () => {
      await deploy('people', className);
      await get('/live?worker=people&room=before');
      await sleepRoom(app, className, ROOMS[className].replace('s/', '='));
      const person = await join7(className);
      expect(person.response.status).toBe(101);
      await hooks();
      // The new Worker is live, and the person keeps the old room awake.
      await get('/live?worker=door&room=before');
      const early = await join7(className, 'front-door');
      expect(early.response.status).toBe(503);
      expect(early.response.headers.get('Retry-After')).toBe('60');
      await get('/live?worker=people&room=before');
      person.socket!.send('1');
      await expect.poll(() => person.messages).toEqual([{ echo: 1 }]);
      expect(await hooks()).toEqual([['onMessage', null]]);
      // The room restarts in the new code.
      await deploy('door', className);
      expect((await join7(className, 'front-door')).response.status).toBe(101);
      person.socket!.send('2');
      await expect.poll(() => person.closed).toEqual(NOT_ALLOWED);
      expect(person.messages).toEqual([{ echo: 1 }]);
    });

    // For about a minute, the Worker of one version can reach a room that runs the other.
    it.each([
      ['a person from a Worker without allowApps', 'people', 'door', undefined],
      ['an app from a Worker that still lists it', 'door', 'other', 'front-door'],
      ['an app from a Worker with allowApps', 'door', 'people', 'front-door'],
    ] as const)('refuses %s, by the room itself', async (_who, worker, room, caller) => {
      await deploy(room, className);
      await get(`/live?worker=${worker}&room=${room}`);
      expect((await join7(className, caller)).response.status).toBe(403);
    });
  });

  it.each([
    ['the file is removed', 'gone', 1012],
    ['allowApps is removed', 'people', 1008],
  ] as const)(
    'closes a quiet connection on time and leaves nothing when %s',
    async (_when, after, code) => {
      await deploy('door', 'ComputersComputerWs');
      const inspect = async (change = '') =>
        await (
          await get(`/room-control?computer=7${change}`)
        ).json<{ open: number; alarm: number | null }>();
      const quiet = await connectOverTcp('7', {
        on: app,
        host: 'workshop',
        path: '/computers/7',
        headers: {
          [VoidHeader.CallerTarget.name]: projectId('workshop'),
          [VoidHeader.CallerApp.name]: 'front-door',
          [VoidHeader.CallerDepth.name]: '1',
        },
      });
      expect(quiet.status).toBe('101');
      // The next connection sets the timer again, for the one that has 1.5 seconds left.
      const soon = encodeURIComponent(JSON.stringify({ closeAt: Date.now() + 1500 }));
      await inspect(`&change=${soon}`);
      const next = await join7('ComputersComputerWs', 'front-door');
      next.socket!.close(1000);
      await deploy(after, 'ComputersComputerWs');
      // Only the timer wakes the room.
      await expect.poll(() => quiet.closed.code, { timeout: 10_000 }).toBe(code);
      await deploy('door', 'ComputersComputerWs');
      expect(await inspect()).toMatchObject({ open: 0, alarm: null });
    },
    20_000,
  );

  it('sends a person no broadcast from a room that just woke as app-only, and counts them out', async () => {
    await deploy('people', 'ComputersComputerWs');
    const { socket, messages } = await join7('ComputersComputerWs');
    await deploy('door', 'ComputersComputerWs');
    await hooks();
    const woke = await get('/run?computer=7&job=secret');
    expect(await woke.json()).toEqual({ connections: 0 });
    socket!.send('1');
    await sleep(300);
    expect(messages).toEqual([]);
    expect((await hooks()).map(([hook]) => hook)).not.toContain('onMessage');
  });
});

describe('what the outside client and the platform change', () => {
  it('names front-door as the caller whatever the outside client claims', async () => {
    const { response } = await tryPath('/computers/forged', '&pass=1', {
      [VoidHeader.CallerApp.name]: 'other',
      [VoidHeader.CallerTarget.name]: projectId('workshop'),
      [VoidHeader.CallerEmail.name]: 'boss@company.test',
      [VoidHeader.AppError.name]: 'refused',
    });
    expect(response.status).toBe(101);
    expect(await hookRuns()).toMatchObject([
      { hook: 'onBeforeConnect', caller: { app: 'front-door' }, person: null, user: null },
      { hook: 'onConnect', caller: { app: 'front-door' }, person: null, user: null },
    ]);
  });

  it.each([
    [
      'workshop was built before WebSocket calls',
      'workshop',
      { appCallSocketRoutes: undefined },
      'refused',
    ],
    ['workshop no longer lists front-door', 'workshop', { appCallers: {} }, 'refused'],
    ['workshop is suspended', 'workshop', { suspended: 'manual' }, 'unavailable'],
    [
      "workshop's name belongs to another project",
      'workshop',
      { projectId: 'proj_x' },
      'unavailable',
    ],
    ['front-door is suspended', 'front-door', { suspended: 'manual' }, null],
  ] as const)(
    'refuses new connections when %s, and keeps the open one',
    async (_when, slug, change, code) => {
      const { response, socket, messages } = await connect('kept');
      expect(response.status).toBe(101);
      await putRouting(slug, change);
      try {
        const refused = await tryPath('/computers/kept');
        expect(refused.response.webSocket).toBeNull();
        if (code) {
          expect(await refused.response.json()).toEqual({ appCallError: code });
        }
        socket!.send('1');
        await expect.poll(() => messages).toEqual([{ echo: 1 }]);
      } finally {
        await putRouting(slug);
      }
    },
  );
});

describe('when opening goes wrong', () => {
  it("closes the room's end when onConnect throws", async () => {
    // The same answer a plain call gets when its route throws.
    const { response } = await tryPath('/computers/broken');
    expect(response.status).toBe(500);
    expect((await room('broken')).open).toBe(0);
  });

  it('leaves nothing in the room when front-door gives up while workshop is still accepting', async () => {
    const { response } = await tryPath('/computers/slow', '&timeout=300');
    expect(await response.json()).toEqual({ appCallError: 'timeout' });
    await sleep(2000);
    expect(await connections('slow')).toBe(0);
  });

  it('opens nothing for a call that was cancelled before it started', async () => {
    const { response } = await tryPath('/computers/cancelled', '&aborted=1');
    expect(await response.json()).toEqual({ threw: 'AbortError' });
    await sleep(200);
    expect(await hookRuns()).toEqual([]);
  });

  it('keeps an opened WebSocket once the signal for opening it has timed out', async () => {
    const { response, socket, messages, closed } = await tryPath(
      '/computers/build-mac-09',
      '&timeout=500',
    );
    expect(response.status).toBe(101);
    await sleep(1000);
    socket!.send('1');
    await expect.poll(() => messages).toEqual([{ echo: 1 }]);
    expect(closed).toEqual({});
  });
});
