/**
 * Live subscriptions between apps (record 0105), through built Workers. The inbox relays the
 * dashboard's `presence` and `Person:*` topics to its own tabs. Each app runs from its own `vp
 * build` in one test server, and the inbox's `callApp()` binding reaches the dashboard's
 * `VoidAppCall` entrypoint through a router Worker, as a native deploy's service binding would.
 * The router also stands in for dispatch, turning a person grant into the person it names, and
 * lets a test swap in a rebuilt dashboard or a `testLiveApp()` served from this process.
 */
import { once } from 'node:events';
import {
  copyFileSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import {
  getRootConfigPath,
  getWorkerBundleDir,
  getWorkerConfigPath,
  getWorkerDir,
} from '@cloudflare/build-output-utils';
import { createTestServer } from '@cloudflare/test-server';
import { appCallBindingName } from '@void/deploy-core';
import { ACCESS_IDENTITY_BINDING, VoidHeader } from '@void/edge';
import { encodePersonGrant } from '@void/edge/app-call';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { connectLiveStream } from '../../src/runtime/live/client.ts';
import type { LiveClient, LiveSubscriptionStatus } from '../../src/runtime/live/client.ts';
import { fetchEventSource } from '../../src/runtime/live/fetch-event-source.ts';
import type { LiveClientEvent } from '../../src/runtime/live/index.ts';
import { topicDigest, topicInstanceName } from '../../src/runtime/live/names.ts';
import { createTestApp, testLiveApp } from '../../src/testing/index.ts';
import type { TestApp } from '../../src/testing/index.ts';

const packageRoot = join(import.meta.dirname, '../..');
const ALICE = 'alice@example.test';
const BOB = 'bob@example.test';

/** The dashboard's stream. `stats` is what the tests read back through `/api/stats`. */
const dashboardLive = `import { getAccessIdentity, getCaller } from 'void';
import { defineLiveStream } from 'void/live';

export const stats = {
  connects: 0,
  subscribes: [],
  reads: [],
  /** Subscriptions a topic has taken: from then on, a publish reaches them. */
  registered: 0,
  slotsAsked: 0,
  slotsReturned: 0,
};
let held = false;
/** A service that 'onSubscribe' needs is down. */
let unavailable = false;
/** Whether the live object that counts the inbox's connections waits before it answers. */
export let slotsHeld = false;
/** What the middleware answers the inbox on '/live', as { status, method }. */
export let denial = null;
/** Replaces the terms the live objects get for the inbox, so no test waits 15 minutes. */
export const terms = {};

export function control(body) {
  if (body.limits) Object.assign(terms, body.limits);
  if ('deny' in body) denial = body.deny;
  if ('unavailable' in body) unavailable = body.unavailable;
  if (body.hold) held = true;
  if (body.release) held = false;
  if ('holdSlots' in body) slotsHeld = body.holdSlots;
}

export const live = defineLiveStream({
  id: 'app',
  async onConnect() {
    if (getCaller()) {
      stats.connects++;
      // Waits on its own timer: workerd cancels a request that only waits for another one's promise.
      while (held) await scheduler.wait(20);
    }
  },
  async onSubscribe(ctx) {
    const caller = getCaller();
    if (!caller) return;
    const seen = { topic: ctx.topic, caller, user: ctx.user, owner: ctx.owner, person: getAccessIdentity(ctx.request) };
    stats.subscribes.push(seen);
    if (unavailable) return new Response('service detail', { status: 503 });
    // Org-wide presence, and every record of one type, for another app.
    if (ctx.topic === 'presence' || ctx.topic.startsWith('Person:')) return;
    return new Response(JSON.stringify(seen), { status: 403 });
  },
});

export const capped = defineLiveStream({ id: 'capped' });
export const expiring = defineLiveStream({ id: 'expiring' });
`;

const streamRoute = (stream: string, allowApps: boolean) => `import { defineHandler } from 'void';
import { ${stream} } from '../src/live';
${allowApps ? "export const allowApps = ['inbox'];\n" : ''}
export const GET = defineHandler((c) => ${stream}.connect(c));
export const POST = defineHandler((c) => ${stream}.control(c));
export const PUT = defineHandler(async (c) => {
  await ${stream}.publish(c.req.query('topic'), await c.req.json());
  return c.text('published');
});
`;

function dashboardFiles(allowApps: boolean): Record<string, string> {
  return {
    'void.config.ts': `export default {
      cloudflare: { compatibility_date: '2026-03-24' },
      callers: { inbox: 'inbox-prod' },
    };`,
    'src/live.ts': dashboardLive,
    'routes/live.ts': streamRoute('live', allowApps),
    // Runs before any live object exists: the runtime reads an object's 'fetch' when it creates it.
    'middleware/00.app-call-terms.ts': `import { defineMiddleware } from 'void';
import { VoidLiveStreamDurableObject } from 'virtual:void-routes';
import { slotsHeld, stats, terms } from '../src/live';
let ready = false;
export default defineMiddleware(async (c, next) => {
  if (!ready) {
    ready = true;
    const prototype = VoidLiveStreamDurableObject.prototype;
    const fetch = prototype.fetch;
    prototype.fetch = async function (request) {
      const { pathname } = new URL(request.url);
      if (pathname === '/app-connection') {
        stats.slotsAsked++;
        while (slotsHeld) await scheduler.wait(20);
      } else if (pathname === '/app-connection-release') {
        stats.slotsReturned++;
      }
      const body = await request.clone().json().catch(() => null);
      const response = await fetch.call(this, body?.appCall
        ? new Request(request, { body: JSON.stringify({ ...body, appCall: { ...body.appCall, ...terms } }) })
        : request);
      if (pathname === '/register' && response.ok) stats.registered++;
      return response;
    };
  }
  await next();
});
`,
    // The dashboard's own middleware turning the inbox away with a plain-text answer.
    'middleware/01.deny.ts': `import { defineMiddleware, getCaller } from 'void';
import { denial } from '../src/live';
export default defineMiddleware(async (c, next) => {
  if (denial && getCaller() && c.req.path === '/live' && c.req.method === denial.method) {
    return c.text('turned away by middleware', denial.status);
  }
  await next();
});
`,
    'routes/private-live.ts': streamRoute('live', false),
    'routes/capped.ts': streamRoute('capped', true),
    'routes/expiring.ts': streamRoute('expiring', true),
    'routes/api/stats.ts': `import { defineHandler } from 'void';
import { control, stats } from '../../src/live';
export const GET = defineHandler((c) => c.json(stats));
export const POST = defineHandler(async (c) => {
  control(await c.req.json());
  return c.json(stats);
});
`,
    // The inbox asks before it joins a tab to a record's topic, as that tab's person.
    'routes/api/can-read.ts': `import { defineHandler, getAccessIdentity } from 'void';
import { stats } from '../../src/live';
export const allowApps = ['inbox'];
export const GET = defineHandler((c) => {
  const person = getAccessIdentity(c.req.raw);
  stats.reads.push({ topic: c.req.query('topic'), person: person?.email ?? null });
  return person?.email === ${JSON.stringify(ALICE)} ? c.body(null, 204) : c.text('not yours', 403);
});
`,
  };
}

const inboxFiles: Record<string, string> = {
  'void.config.ts': `export default {
    cloudflare: { compatibility_date: '2026-03-24' },
    apps: { dashboard: { project: 'dashboard-prod' } },
  };`,
  'src/live.ts': `import { callApp } from 'void/apps';
import { defineLiveStream } from 'void/live';
export const live = defineLiveStream({
  id: 'app',
  allowAnonymousControl: true,
  relay: { dashboard: { path: '/live', topics: ['presence', 'Person:*'] } },
  async onSubscribe({ topic }) {
    if (topic === 'dashboard:presence') return;
    if (topic.startsWith('dashboard:Person:')) {
      // The relay goes as the app alone, so the record check runs here, for this tab's person.
      const record = topic.slice('dashboard:'.length);
      const response = await callApp('dashboard', '/api/can-read?topic=' + encodeURIComponent(record));
      if (response.ok) return;
      return new Response(await response.text(), { status: 403 });
    }
    return new Response('Forbidden', { status: 403 });
  },
});
`,
  'routes/live.ts': `import { defineHandler } from 'void';
import { live } from '../src/live';
export const GET = defineHandler((c) => live.connect(c));
export const POST = defineHandler((c) => live.control(c));
`,
  // Reaches into a live object through the class the Worker exports, since an alarm handler
  // can't be called over RPC. 'run-alarm' runs its prune alarm as the runtime would when it's
  // due: only if one is scheduled, and clearing it first, so the test sees whether the alarm
  // scheduled another. 'relay' reads its stored relay, and 'age-refusal' moves the relay's
  // refusal back by 'ms', as if that much time had passed. 'fail-checks' makes the next 'ms'
  // connection checks answer 503. The runtime reads an object's
  // 'fetch' when it creates the object, so middleware changes it on the first request, before
  // any live object exists.
  'middleware/01.live-object.ts': `import { defineMiddleware } from 'void';
import { VoidLiveStreamDurableObject } from 'virtual:void-routes';
let ready = false;
let failingChecks = 0;
function reachIntoLiveObjects() {
  const prototype = VoidLiveStreamDurableObject.prototype;
  const fetch = prototype.fetch;
  prototype.fetch = async function (request) {
    const url = new URL(request.url);
    const storage = this.state.storage;
    if (url.pathname === '/__run-alarm') {
      if ((await storage.getAlarm()) === null) return new Response('no alarm');
      await storage.deleteAlarm();
      await this.alarm();
      return new Response('alarm ran');
    }
    if (url.pathname === '/__fail-checks') {
      failingChecks = Number(url.searchParams.get('ms'));
      return new Response('failing');
    }
    if (url.pathname === '/check' && failingChecks > 0) {
      failingChecks--;
      return new Response('busy', { status: 503 });
    }
    if (url.pathname === '/__relay') {
      const [source] = (await storage.list({ prefix: 'relay:' })).values();
      return Response.json(source ?? null);
    }
    if (url.pathname === '/__age-refusal') {
      const ms = Number(url.searchParams.get('ms'));
      for (const [key, source] of await storage.list({ prefix: 'relay:' })) {
        if (source.refusedAt !== undefined) await storage.put(key, { ...source, refusedAt: source.refusedAt - ms });
      }
      return new Response('aged');
    }
    return fetch.call(this, request);
  };
}
export default defineMiddleware(async (c, next) => {
  if (!ready) {
    ready = true;
    reachIntoLiveObjects();
  }
  await next();
});
`,
  'routes/api/live-object.ts': `import { defineHandler } from 'void';
export const POST = defineHandler((c) => {
  const binding = c.env.VOID_LIVE;
  const object = binding.get(binding.idFromName(c.req.query('name')));
  return object.fetch('https://void.live/__' + c.req.query('action') + '?ms=' + (c.req.query('ms') ?? '0'));
});
`,
};

/** The inbox deployed again with another `relay` in its stream, or none. */
function inboxWithRelay(relay: string): Record<string, string> {
  const live = inboxFiles['src/live.ts'];
  const line = "  relay: { dashboard: { path: '/live', topics: ['presence', 'Person:*'] } },\n";
  expect(live).toContain(line);
  return {
    ...inboxFiles,
    'package.json': JSON.stringify({ name: 'inbox', type: 'module' }),
    'src/live.ts': live.replace(line, relay),
  };
}

const roots: Array<string> = [];

async function build(name: string, files: Record<string, string>): Promise<string> {
  const root = await createPackageFixtureDir(packageRoot, `live-app-relay-${name}-`);
  roots.push(root);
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
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
  return root;
}

type WorkerConfig = { name: string; env?: Record<string, unknown> };

/** A copy of a build for the test server, with `env` added to its Worker's bindings. */
function serve(
  root: string,
  env: Record<string, unknown> = {},
): { projectDir: string; name: string } {
  const projectDir = mkdtempSync(join(tmpdir(), 'live-app-relay-'));
  roots.push(projectDir);
  const worker = JSON.parse(readFileSync(getWorkerConfigPath(root), 'utf8')) as WorkerConfig;
  worker.env = { ...worker.env, ...env };
  cpSync(getWorkerDir(root), getWorkerDir(projectDir), { recursive: true });
  copyFileSync(getRootConfigPath(root), getRootConfigPath(projectDir));
  writeFileSync(getWorkerConfigPath(projectDir), JSON.stringify(worker));
  return { projectDir, name: worker.name };
}

const ROUTER = 'dashboard-router';

/** The inbox's `callApp('dashboard')` target: one of two dashboard builds, or a stand-in. */
function routerWorker(targets: Record<string, string>, standIn: string) {
  const entrypoint = (worker: string) => ({
    type: 'worker',
    worker,
    exportName: 'VoidAppCall',
    props: { caller: 'inbox-prod' },
  });
  return {
    name: ROUTER,
    compatibilityDate: '2026-03-24',
    env: {
      ...Object.fromEntries(
        Object.entries(targets).map(([key, worker]) => [key, entrypoint(worker)]),
      ),
      STAND_IN: { type: 'text', value: standIn },
    },
    manifest: {
      mainModule: 'index.js',
      modules: {
        'index.js': {
          type: 'esm',
          contents: `let target = 'current';
let open = 0;
// Every call the inbox makes to the dashboard, refused or not.
let attempts = 0;
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/__target') {
      target = url.searchParams.get('to');
      return new Response(target);
    }
    if (url.pathname === '/__open') {
      return Response.json({ open, attempts });
    }
    attempts++;
    // As dispatch does: a grant becomes the person it names.
    const headers = new Headers(request.headers);
    const grant = headers.get(${JSON.stringify(VoidHeader.PersonAuth.name)});
    headers.delete(${JSON.stringify(VoidHeader.PersonAuth.name)});
    if (grant) {
      const payload = JSON.parse(atob(grant.split('.')[0].replaceAll('-', '+').replaceAll('_', '/')));
      headers.set(${JSON.stringify(VoidHeader.CallerEmail.name)}, payload.email);
    }
    if (target === 'down') {
      // As dispatch answers for a callee that is suspended or has no deployment.
      return new Response(null, {
        status: 503,
        headers: { ${JSON.stringify(VoidHeader.AppError.name)}: 'unavailable' },
      });
    }
    const forwarded = new Request(request, { headers });
    const response =
      target === 'stand-in'
        ? await fetch(new Request(env.STAND_IN + url.pathname + url.search, forwarded))
        : await env[target].fetch(forwarded);
    if (request.method !== 'GET' || !response.ok || !response.body) {
      return response;
    }
    // Counts the streams open now: one ends when either side closes it.
    open++;
    let counted = true;
    const ended = () => {
      if (counted) {
        counted = false;
        open--;
      }
    };
    const reader = response.body.getReader();
    const body = new ReadableStream({
      async pull(controller) {
        try {
          const { value, done } = await reader.read();
          if (done) {
            ended();
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (error) {
          ended();
          controller.error(error);
        }
      },
      cancel(reason) {
        ended();
        return reader.cancel(reason);
      },
    });
    return new Response(body, response);
  },
};`,
        },
      },
    },
  };
}

/** A grant as dispatch would issue it on a request it verified for `email`. */
function grantFor(email: string): string {
  const now = Math.floor(Date.now() / 1000);
  return encodePersonGrant(
    { v: 1, project: 'prj_inbox', email, sub: null, name: null, iat: now, exp: now + 3600 },
    new Uint8Array([1]),
  );
}

async function waitFor<T>(
  read: () => Promise<T> | T,
  done: (value: T) => boolean,
  label: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!done(value)) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}: ${JSON.stringify(value)}`);
    }
    await delay(50);
    value = await read();
  }
  return value;
}

/** What each `live` status of a tab's subscription said about missed events. */
function missedAnswers(tab: { statuses: Array<LiveSubscriptionStatus> }): Array<boolean> {
  return tab.statuses.flatMap((status) => (status.state === 'live' ? [status.missed] : []));
}

/** One tab of the inbox, through the real `void/live` client. */
function openTab(base: string, email?: string) {
  const headers = email ? { [VoidHeader.PersonAuth.name]: grantFor(email) } : {};
  const send = (url: string, init: RequestInit) => {
    const merged = new Headers(init.headers);
    for (const [name, value] of Object.entries(headers)) {
      merged.set(name, value);
    }
    return fetch(url, {
      method: init.method,
      body: init.body,
      signal: init.signal,
      headers: merged,
    });
  };
  const client: LiveClient = connectLiveStream(new URL('/live', base), {
    eventSource: fetchEventSource(send),
    fetch: (input, init) => send(String(input), init ?? {}),
    releaseHiddenAfter: false,
    retryDelay: 100,
  });
  onTestFinished(() => client.close());
  return {
    client,
    async subscribe(topic: string, since?: number) {
      const events: Array<LiveClientEvent> = [];
      const statuses: Array<LiveSubscriptionStatus> = [];
      const unsubscribe = await client.subscribe({
        id: topic,
        topic,
        since,
        onEvent: (event) => events.push(event),
        onStatus: (status) => statuses.push(status),
      });
      return { events, statuses, unsubscribe };
    },
  };
}

describe('live subscriptions between two built apps', () => {
  let server: ReturnType<typeof createTestServer>;
  let inboxUrl: URL;
  let inboxName: string;
  let dashboardName: string;
  let rebuiltName: string;
  const standIn = testLiveApp();
  const standInServer = createServer((incoming, outgoing) => {
    const controller = new AbortController();
    outgoing.on('close', () => controller.abort());
    const request = new Request(new URL(incoming.url ?? '/', 'http://stand-in.test'), {
      method: incoming.method,
      headers: incoming.headers as Record<string, string>,
      body: incoming.method === 'GET' ? undefined : (Readable.toWeb(incoming) as ReadableStream),
      duplex: 'half',
      signal: controller.signal,
    } as RequestInit);
    void standIn(request).then(async (response) => {
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.flushHeaders();
      for await (const chunk of response.body ?? []) {
        outgoing.write(chunk);
      }
      outgoing.end();
    });
  });

  const dashboard = (path: string, init?: { method: string; body: string }) =>
    server.getWorker(dashboardName).fetch(new URL(path, 'http://dashboard.test').href, init);
  const stats = async () =>
    ({
      ...((await (await dashboard('/api/stats')).json()) as object),
      ...((await (
        await server.getWorker(ROUTER).fetch('http://router.test/__open')
      ).json()) as object),
    }) as {
      connects: number;
      open: number;
      attempts: number;
      registered: number;
      slotsAsked: number;
      slotsReturned: number;
      subscribes: Array<{
        topic: string;
        caller: unknown;
        user: unknown;
        owner: unknown;
        person: unknown;
      }>;
      reads: Array<{ topic: string; person: string | null }>;
    };
  const control = (body: Record<string, unknown>) =>
    dashboard('/api/stats', { method: 'POST', body: JSON.stringify(body) }).then((r) => r.text());
  const publish = (topic: string, data: unknown) =>
    dashboard(`/live?topic=${encodeURIComponent(topic)}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }).then((r) => r.text());
  /** Runs the inbox live object `name`'s prune alarm, if it has one scheduled. */
  /** The inbox's live object for `topic`'s root. */
  const topicObject = async (topic: string) =>
    topicInstanceName('app', await topicDigest('app', topic));
  const liveObject = (
    name: string,
    action: 'run-alarm' | 'relay' | 'age-refusal' | 'fail-checks',
    ms = 0,
  ) =>
    server
      .getWorker(inboxName)
      .fetch(
        `http://inbox.test/api/live-object?name=${encodeURIComponent(name)}&action=${action}&ms=${ms}`,
        { method: 'POST' },
      )
      .then((r) => r.text());
  /** Runs the inbox live object `name`'s prune alarm, if it has one scheduled. */
  const runAlarm = (name: string) => liveObject(name, 'run-alarm');
  /** When the relay `name` holds was last refused, if it was. */
  const refusedAt = async (name: string) =>
    (JSON.parse(await liveObject(name, 'relay')) as { refusedAt?: number } | null)?.refusedAt;
  /** Replaces the inbox with a build of it, whose live objects keep their storage. */
  let deployInbox: (root: string) => Promise<void>;
  let inboxRoots: { current: string; local: string; moved: string };
  const route = (to: string) =>
    server
      .getWorker(ROUTER)
      .fetch(`http://router.test/__target?to=${to}`)
      .then((r) => r.text());

  beforeAll(async () => {
    standInServer.listen(0, '127.0.0.1');
    await once(standInServer, 'listening');
    const standInUrl = `http://127.0.0.1:${(standInServer.address() as AddressInfo).port}`;
    const [inboxRoot, local, moved, dashboardRoot, rebuiltRoot] = await Promise.all([
      build('inbox', inboxFiles),
      build('inbox-local', inboxWithRelay('')),
      build(
        'inbox-moved',
        inboxWithRelay("  relay: { dashboard: { path: '/capped', topics: ['presence'] } },\n"),
      ),
      build('dashboard', dashboardFiles(true)),
      // The dashboard rebuilt after the inbox was removed from the stream route's allowApps.
      build('dashboard-rebuilt', dashboardFiles(false)),
    ]);
    const dashboardBuild = serve(dashboardRoot);
    const rebuiltBuild = serve(rebuiltRoot);
    dashboardName = dashboardBuild.name;
    rebuiltName = rebuiltBuild.name;
    inboxRoots = { current: inboxRoot, local, moved };
    const inboxEnv = {
      [appCallBindingName('dashboard')]: { type: 'worker', worker: ROUTER },
      // A platform Worker, whose tabs' requests carry dispatch's person grant.
      [ACCESS_IDENTITY_BINDING]: { type: 'text', value: '2' },
    };
    server = createTestServer();
    deployInbox = async (root) => {
      const inbox = serve(root, inboxEnv);
      inboxName = inbox.name;
      await server.update({
        workers: [
          { projectDir: inbox.projectDir },
          { projectDir: dashboardBuild.projectDir },
          { projectDir: rebuiltBuild.projectDir },
          {
            miniflareConfig: routerWorker(
              { current: dashboardName, rebuilt: rebuiltName },
              standInUrl,
            ) as never,
          },
        ],
      });
      ({ url: inboxUrl } = await server.listen());
    };
    await deployInbox(inboxRoot);
  }, 240_000);

  afterAll(async () => {
    await server?.close();
    standInServer.close();
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  });

  it('delivers a dashboard publish to every subscribed inbox tab over one upstream', async () => {
    const first = await openTab(inboxUrl.href).subscribe('dashboard:presence');
    const second = await openTab(inboxUrl.href).subscribe('dashboard:presence');
    const seen = await waitFor(stats, (s) => s.registered === 1 && s.open === 1, 'one upstream');
    expect(seen.connects).toBe(1);
    expect(seen.subscribes.filter((s) => s.topic === 'presence')).toHaveLength(1);

    expect(await publish('presence', { online: 2 })).toBe('published');
    await waitFor(
      () => [first.events.length, second.events.length],
      ([a, b]) => a === 1 && b === 1,
      'both tabs to receive the event',
    );
    expect(first.events[0]).toMatchObject({ topic: 'dashboard:presence', data: { online: 2 } });
    expect(second.events[0]).toMatchObject({ topic: 'dashboard:presence', data: { online: 2 } });
    expect((await stats()).connects).toBe(1);

    // The upstream stays while one tab remains, and closes when the last one leaves.
    await first.unsubscribe();
    await delay(300);
    expect((await stats()).open).toBe(1);
    await second.unsubscribe();
    await waitFor(stats, (s) => s.open === 0, 'the upstream to close');
  }, 60_000);

  it('subscribes as the inbox alone, so the dashboard sees getCaller() and no person', async () => {
    const before = (await stats()).subscribes.length;
    // Even a tab with a person starts the relay as the app alone.
    const tab = await openTab(inboxUrl.href, ALICE).subscribe('dashboard:Person:team:7');
    const { subscribes } = await waitFor(
      stats,
      (s) => s.subscribes.length > before,
      'the relay to subscribe',
    );
    expect(subscribes.at(-1)).toEqual({
      topic: 'Person:team:7',
      caller: { app: 'inbox' },
      user: null,
      owner: 'app:inbox',
      person: null,
    });
    await tab.unsubscribe();
    await waitFor(stats, (s) => s.open === 0, 'the upstream to close');
  }, 60_000);

  it("checks each tab's record topic in the inbox's onSubscribe, as that tab's person", async () => {
    const { reads, registered } = await stats();
    const tab = await openTab(inboxUrl.href, ALICE).subscribe('dashboard:Person:org:1');
    await waitFor(stats, (s) => s.registered > registered, 'the relay');
    const refused = await openTab(inboxUrl.href, BOB)
      .subscribe('dashboard:Person:org:1')
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(refused).toMatchObject({ code: 'FORBIDDEN', message: 'not yours' });
    const anonymous = await openTab(inboxUrl.href)
      .subscribe('dashboard:Person:org:1')
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(anonymous).toMatchObject({ code: 'FORBIDDEN' });
    expect((await stats()).reads.slice(reads.length)).toEqual([
      { topic: 'Person:org:1', person: ALICE },
      { topic: 'Person:org:1', person: BOB },
      { topic: 'Person:org:1', person: null },
    ]);
    await tab.unsubscribe();
    await waitFor(stats, (s) => s.open === 0, 'the upstream to close');
  }, 60_000);

  it('reconnects transparently after the dashboard closes the app connection on time', async () => {
    await control({ limits: { lifetimeMs: 1000 } });
    onTestFinished(async () => {
      await control({ limits: { lifetimeMs: 15 * 60_000 } });
    });
    const { registered } = await stats();
    const tab = await openTab(inboxUrl.href, ALICE).subscribe('dashboard:Person:org:2');
    await waitFor(stats, (s) => s.registered >= registered + 3, 'two reconnects');
    expect(await publish('Person:org:2', { name: 'Ada' })).toBe('published');
    await waitFor(
      () => tab.events.length,
      (n) => n === 1,
      'the event after reconnecting',
    );
    expect(tab.events[0]).toMatchObject({ topic: 'dashboard:Person:org:2', data: { name: 'Ada' } });
    // The tab heard of one gap, from before the relay opened. Nothing was published while it
    // reconnected, so there was no other.
    expect(tab.statuses.filter((status) => status.state === 'live' && status.missed)).toEqual([
      { state: 'live', missed: true },
    ]);
    await tab.unsubscribe();
    await waitFor(stats, (s) => s.open === 0, 'the upstream to close');
  }, 60_000);

  it('tells the tab it missed events when the dashboard published while the relay reconnected', async () => {
    await control({ limits: { lifetimeMs: 1000 } });
    onTestFinished(async () => {
      await control({ limits: { lifetimeMs: 15 * 60_000 }, release: true });
    });
    const tab = await openTab(inboxUrl.href, ALICE).subscribe('dashboard:Person:org:3');
    const missed = () =>
      tab.statuses.filter((status) => status.state === 'live' && status.missed).length;
    // The relay's first open reports a gap of its own.
    await waitFor(missed, (n) => n === 1, 'the relay to open');
    const { connects } = await control({ hold: true }).then(
      (text) => JSON.parse(text) as { connects: number },
    );
    // The next reconnect waits in onConnect while the dashboard publishes.
    await waitFor(stats, (s) => s.connects > connects, 'the relay to reconnect');
    expect(await publish('Person:org:3', { name: 'unseen' })).toBe('published');
    await control({ limits: { lifetimeMs: 15 * 60_000 }, release: true });
    await waitFor(missed, (n) => n === 2, 'the tab to report missed');
    expect(tab.events).toEqual([]);
    await tab.unsubscribe();
    await waitFor(stats, (s) => s.open === 0, 'the upstream to close');
  }, 60_000);

  it("doesn't silently lose what the dashboard publishes while the first tab's relay opens", async () => {
    const { connects } = JSON.parse(await control({ hold: true })) as { connects: number };
    onTestFinished(async () => {
      await control({ release: true });
    });
    // The tab hears it is live while the relay still waits in the dashboard's onConnect.
    const tab = await openTab(inboxUrl.href, ALICE).subscribe('dashboard:Person:org:first');
    await waitFor(stats, (s) => s.connects > connects, 'the relay to connect');
    expect(await publish('Person:org:first', { name: 'Ada' })).toBe('published');
    await control({ release: true });
    await waitFor(
      () => tab,
      ({ events, statuses }) =>
        events.length === 1 || statuses.some((status) => status.state === 'live' && status.missed),
      'the event, or the tab to report missed',
    );
    await tab.unsubscribe();
    await waitFor(stats, (s) => s.open === 0, 'the upstream to close');
  }, 60_000);

  it('tells every tab that waited for the relay to open once, and a later tab nothing', async () => {
    const { connects } = JSON.parse(await control({ hold: true })) as { connects: number };
    onTestFinished(async () => {
      await control({ release: true });
    });
    const topic = 'dashboard:Person:org:waiting';
    const first = await openTab(inboxUrl.href, ALICE).subscribe(topic);
    await waitFor(stats, (s) => s.connects > connects, 'the relay to connect');
    // The relay is still opening, so this tab has the same gap.
    const second = await openTab(inboxUrl.href, ALICE).subscribe(topic);
    await control({ release: true });
    const missed = (tab: typeof first) =>
      tab.statuses.filter((status) => status.state === 'live' && status.missed).length;
    await waitFor(
      () => [missed(first), missed(second)],
      (counts) => counts.every((n) => n > 0),
      'both tabs to report missed',
    );

    const late = await openTab(inboxUrl.href, ALICE).subscribe(topic);
    expect(await publish('Person:org:waiting', { name: 'Ada' })).toBe('published');
    // A notice would come before this event, on the same stream.
    await waitFor(
      () => [first, second, late].map((tab) => tab.events.length),
      (counts) => counts.every((n) => n === 1),
      'the event in every tab',
    );
    expect([first, second, late].map(missed)).toEqual([1, 1, 0]);
    expect((await stats()).connects).toBe(connects + 1);
    await Promise.all([first, second, late].map((tab) => tab.unsubscribe()));
    await waitFor(stats, (s) => s.open === 0, 'the upstream to close');
  }, 60_000);

  it('answers since on a relayed topic by when its relay opened and what it brought', async () => {
    const topic = 'dashboard:Person:org:since';
    const beforeOpen = Date.now();
    // Its relay is closed, so the tab hears that it may have missed events once the relay is open.
    const first = await openTab(inboxUrl.href, ALICE).subscribe(topic, beforeOpen);
    await waitFor(
      () => missedAnswers(first),
      (answers) => answers.at(-1) === true,
      'the first tab to report missed',
    );
    const early = await openTab(inboxUrl.href, ALICE).subscribe(topic, beforeOpen);
    expect(missedAnswers(early)).toEqual([true]);

    // Past the second that the server takes off `since`.
    await delay(1100);
    const readAt = Date.now();
    const quiet = await openTab(inboxUrl.href, ALICE).subscribe(topic, readAt);
    expect(missedAnswers(quiet)).toEqual([false]);
    expect(await publish('Person:org:since', { name: 'Ada' })).toBe('published');
    await waitFor(
      () => first.events.length,
      (n) => n === 1,
      'the relayed event',
    );
    const late = await openTab(inboxUrl.href, ALICE).subscribe(topic, readAt);
    expect(missedAnswers(late)).toEqual([true]);
    await Promise.all([first, early, quiet, late].map((tab) => tab.unsubscribe()));
    await waitFor(stats, (s) => s.open === 0, 'the upstream to close');
  }, 60_000);

  it('tells a returning tab it missed events when another tab opened the relay meanwhile', async () => {
    const connectionId = crypto.randomUUID();
    const stream = await fetch(new URL(`/live?connectionId=${connectionId}`, inboxUrl));
    onTestFinished(() => stream.body?.cancel());
    const send = async (operation: Record<string, unknown>) => {
      const response = await fetch(new URL('/live', inboxUrl), {
        method: 'POST',
        body: JSON.stringify({ connectionId, operations: [{ id: 'a', ...operation }] }),
      });
      const { results } = await response.json<{
        results: Array<{ ok: boolean; cursor?: string; missed?: boolean }>;
      }>();
      return results[0];
    };
    const topic = 'dashboard:presence';
    const first = await send({ kind: 'subscribe', topic });
    expect(first).toMatchObject({ ok: true, cursor: expect.any(String) });
    await waitFor(stats, (s) => s.open === 1, 'the relay');
    await send({ kind: 'unsubscribe' });
    await waitFor(stats, (s) => s.open === 0, 'the relay to close with its only tab');

    // Nobody relays this one.
    expect(await publish('presence', { online: 7 })).toBe('published');
    const before = (await stats()).subscribes.length;
    const other = await openTab(inboxUrl.href).subscribe(topic);
    await waitFor(stats, (s) => s.subscribes.length > before, 'the relay to open again');
    await delay(500);
    expect(await send({ kind: 'subscribe', topic, resume: first.cursor })).toMatchObject({
      ok: true,
      missed: true,
    });
    await send({ kind: 'unsubscribe' });
    await other.unsubscribe();
    await waitFor(stats, (s) => s.open === 0, 'the upstream to close');
  }, 60_000);

  it('is refused on the next reconnect once the rebuilt dashboard no longer allows the inbox', async () => {
    await control({ limits: { lifetimeMs: 1000 } });
    onTestFinished(async () => {
      await route('current');
      await control({ limits: { lifetimeMs: 15 * 60_000 } });
    });
    const tab = await openTab(inboxUrl.href, ALICE).subscribe('dashboard:Person:org:4');
    await waitFor(stats, (s) => s.open >= 1, 'the upstream');
    // The routing now points at the rebuilt dashboard, as a cutover would.
    expect(await route('rebuilt')).toBe('rebuilt');
    await waitFor(stats, (s) => s.open === 0, 'the old connection to close on time');
    await delay(1500);
    const rebuilt = (await (
      await server.getWorker(rebuiltName).fetch('http://dashboard.test/api/stats')
    ).json()) as { connects: number };
    // The rebuilt dashboard refuses before the stream route runs.
    expect(rebuilt.connects).toBe(0);
    expect(await publish('Person:org:4', { name: 'gone' })).toBe('published');
    await delay(300);
    expect(tab.events).toEqual([]);
  }, 60_000);

  it('stops calling an unavailable dashboard once its only tab closes', async () => {
    expect(await route('down')).toBe('down');
    onTestFinished(() => route('current').then(() => {}));
    const start = (await stats()).attempts;
    const tab = openTab(inboxUrl.href);
    const topic = 'dashboard:presence';
    const name = await topicObject(topic);
    await tab.subscribe(topic);
    await waitFor(stats, (s) => s.attempts > start + 1, 'the relay to back off');
    tab.client.close();
    // The test server may need more than one keep-alive to detect the disconnect.
    // Count retries only once the inbox has dropped the relay.
    await expect
      .poll(() => liveObject(name, 'relay'), { interval: 500, timeout: 45_000 })
      .toBe('null');
    const after = (await stats()).attempts;
    // A relay still backing off would try again within its 30-second cap.
    await delay(31_000);
    expect((await stats()).attempts).toBe(after);
  }, 90_000);

  it('opens no relay for subscribes within 30 seconds of a refusal, and tries again after', async () => {
    expect(await route('rebuilt')).toBe('rebuilt');
    onTestFinished(() => route('current').then(() => {}));
    const topic = 'dashboard:Person:refused';
    const name = await topicObject(topic);
    const start = (await stats()).attempts;
    // Alice's record check is one call, and the refused relay at least one more.
    const first = await openTab(inboxUrl.href, ALICE).subscribe(topic);
    await waitFor(stats, (s) => s.attempts > start + 1, 'the refused relay');
    await delay(500);
    const refused = (await stats()).attempts;
    // The dashboard allows the inbox again, but a burst of page loads right after the refusal
    // makes only their own record checks: none of them opens the relay.
    expect(await route('current')).toBe('current');
    const burst = await Promise.all(
      [1, 2, 3].map(() => openTab(inboxUrl.href, ALICE).subscribe(topic)),
    );
    await delay(1500);
    expect((await stats()).attempts).toBe(refused + burst.length);
    expect((await stats()).open).toBe(0);
    // Once the refusal is 30 seconds old, the next subscribe opens the relay, for the tab that
    // stayed too, which hears that it may have missed events.
    await liveObject(name, 'age-refusal', 30_000);
    const { registered } = await stats();
    const late = await openTab(inboxUrl.href, ALICE).subscribe(topic);
    await waitFor(stats, (s) => s.registered > registered, 'the relay to open again');
    expect(await publish('Person:refused', { name: 'back' })).toBe('published');
    await waitFor(
      () => [first.events.length, late.events.length],
      (counts) => counts.every((n) => n === 1),
      'the event in both tabs',
    );
    expect(first.statuses).toContainEqual({ state: 'live', missed: true });
    await Promise.all([first, late, ...burst].map((tab) => tab.unsubscribe()));
    await waitFor(stats, (s) => s.open === 0, 'the upstream to close');
  }, 60_000);

  it('answers missed: true to since while the relay is refused, since nobody can tell', async () => {
    expect(await route('rebuilt')).toBe('rebuilt');
    onTestFinished(() => route('current').then(() => {}));
    const topic = 'dashboard:Person:refused-since';
    const name = await topicObject(topic);
    const first = await openTab(inboxUrl.href, ALICE).subscribe(topic);
    await waitFor(
      () => refusedAt(name),
      (at) => at !== undefined,
      'the refusal',
    );
    const withSince = await openTab(inboxUrl.href, ALICE).subscribe(topic, Date.now());
    const without = await openTab(inboxUrl.href, ALICE).subscribe(topic);
    expect([withSince, without].map(missedAnswers)).toEqual([[true], [false]]);

    // The topic drops the relay with its last tab, and remembers only the refusal.
    await Promise.all([first, withSince, without].map((tab) => tab.unsubscribe()));
    const returned = await openTab(inboxUrl.href, ALICE).subscribe(topic, Date.now());
    expect(missedAnswers(returned)).toEqual([true]);
    await returned.unsubscribe();
  }, 60_000);

  it('reports missed to a tab joining while a refused relay retries', async () => {
    await control({ deny: { status: 403, method: 'GET' } });
    onTestFinished(async () => {
      await control({ deny: null, release: true });
    });
    const topic = 'dashboard:Person:refused-retry';
    const name = await topicObject(topic);
    const first = await openTab(inboxUrl.href, ALICE).subscribe(topic);
    await waitFor(
      () => refusedAt(name),
      (at) => at !== undefined,
      'the refusal',
    );
    const since = Date.now();
    expect(await publish('Person:refused-retry', { name: 'unseen' })).toBe('published');

    // A tab starts a retry, but the dashboard hasn't accepted the relay yet.
    const { connects } = await stats();
    await control({ deny: null, hold: true });
    await liveObject(name, 'age-refusal', 30_000);
    const retry = await openTab(inboxUrl.href, ALICE).subscribe(topic, since);
    await waitFor(stats, (s) => s.connects > connects, 'the relay to retry');
    const joining = await openTab(inboxUrl.href, ALICE).subscribe(topic, since);
    expect(missedAnswers(retry)).toEqual([true]);
    expect(missedAnswers(joining)).toEqual([true]);

    await control({ release: true });
    await waitFor(
      () => refusedAt(name),
      (at) => at === undefined,
      'the refusal to clear',
    );
    await Promise.all([first, retry, joining].map((tab) => tab.unsubscribe()));
    await waitFor(stats, (s) => s.open === 0, 'the upstream to close');
  }, 60_000);

  it('waits out a refusal after the last tab leaves, then forgets it', async () => {
    expect(await route('rebuilt')).toBe('rebuilt');
    onTestFinished(() => route('current').then(() => {}));
    const topic = 'dashboard:Person:refused-alone';
    const name = await topicObject(topic);
    const first = await openTab(inboxUrl.href, ALICE).subscribe(topic);
    await waitFor(
      () => refusedAt(name),
      (at) => at !== undefined,
      'the refusal',
    );
    await first.unsubscribe();
    const { attempts } = await stats();
    const again = await openTab(inboxUrl.href, ALICE).subscribe(topic);
    await delay(1500);
    // Only the tab's own record check reached the dashboard.
    expect((await stats()).attempts).toBe(attempts + 1);
    await again.unsubscribe();

    // With no tab left and the 30 seconds over, the alarm clears it and schedules no other.
    await liveObject(name, 'age-refusal', 30_000);
    expect(await runAlarm(name)).toBe('alarm ran');
    expect(await liveObject(name, 'relay')).toBe('null');
    expect(await runAlarm(name)).toBe('no alarm');
  }, 60_000);

  it('tries a refused relay again from its prune alarm once the refusal is 15 minutes old', async () => {
    expect(await route('rebuilt')).toBe('rebuilt');
    onTestFinished(() => route('current').then(() => {}));
    const topic = 'dashboard:Person:alarm-retry';
    const name = await topicObject(topic);
    const start = (await stats()).attempts;
    const tab = await openTab(inboxUrl.href, ALICE).subscribe(topic);
    await waitFor(stats, (s) => s.attempts > start + 1, 'the refused relay');
    await delay(500);
    const refused = (await stats()).attempts;
    expect(await route('current')).toBe('current');
    // A minute short of 15, the alarm leaves it stopped.
    await liveObject(name, 'age-refusal', 14 * 60_000);
    expect(await runAlarm(name)).toBe('alarm ran');
    await delay(1500);
    expect((await stats()).attempts).toBe(refused);
    // At 15 minutes it tries again, and the tab, which never subscribed again, hears it may have
    // missed events and gets the next one.
    await liveObject(name, 'age-refusal', 60_000);
    expect(await runAlarm(name)).toBe('alarm ran');
    await waitFor(stats, (s) => s.open === 1, 'the relay to open again');
    await waitFor(
      () => tab.statuses,
      (statuses) => statuses.some((status) => status.state === 'live' && status.missed),
      'the tab to report missed',
    );
    expect(await publish('Person:alarm-retry', { name: 'back' })).toBe('published');
    await waitFor(
      () => tab.events.length,
      (n) => n === 1,
      'the event',
    );
    await tab.unsubscribe();
    await waitFor(stats, (s) => s.open === 0, 'the upstream to close');
  }, 60_000);

  it('recovers a relay that lost its connection slot at the timed close', async () => {
    await control({ limits: { lifetimeMs: 1000 } });
    onTestFinished(async () => {
      await control({ limits: { lifetimeMs: 15 * 60_000, maxConnections: 1000 } });
    });
    const topic = 'dashboard:Person:slot';
    const name = await topicObject(topic);
    const tab = await openTab(inboxUrl.href, ALICE).subscribe(topic);
    await waitFor(stats, (s) => s.open === 1, 'the relay');
    // Its next reconnect finds the inbox holding all the connections the dashboard allows.
    await control({ limits: { maxConnections: 0 } });
    await waitFor(
      () => refusedAt(name),
      (at) => at !== undefined,
      'the refusal at the reconnect',
    );
    await control({ limits: { lifetimeMs: 15 * 60_000, maxConnections: 1000 } });
    await liveObject(name, 'age-refusal', 15 * 60_000);
    const { registered } = await stats();
    expect(await runAlarm(name)).toBe('alarm ran');
    await waitFor(stats, (s) => s.registered > registered, 'the relay to open again');
    expect(await publish('Person:slot', { name: 'back' })).toBe('published');
    await waitFor(
      () => tab.events.length,
      (n) => n === 1,
      'the event',
    );
    expect(tab.statuses).toContainEqual({ state: 'live', missed: true });
    await tab.unsubscribe();
    await waitFor(stats, (s) => s.open === 0, 'the upstream to close');
  }, 60_000);

  it.each([401, 403])(
    "stops a relay at a %i from the dashboard's own middleware on the stream",
    async (status) => {
      await control({ deny: { status, method: 'GET' } });
      onTestFinished(() => control({ deny: null }).then(() => {}));
      const topic = `dashboard:Person:stream-${status}`;
      const tab = await openTab(inboxUrl.href, ALICE).subscribe(topic);
      const name = await topicObject(topic);
      await waitFor(
        () => refusedAt(name),
        (at) => at !== undefined,
        'the refusal',
      );
      await tab.unsubscribe();
    },
    30_000,
  );

  it("stops a relay at a plain-text 403 from the dashboard's own middleware on a subscribe", async () => {
    await control({ deny: { status: 403, method: 'POST' } });
    onTestFinished(() => control({ deny: null }).then(() => {}));
    const topic = 'dashboard:Person:control-403';
    const tab = await openTab(inboxUrl.href, ALICE).subscribe(topic);
    const name = await topicObject(topic);
    await waitFor(
      () => refusedAt(name),
      (at) => at !== undefined,
      'the refusal',
    );
    await tab.unsubscribe();
  }, 30_000);

  it("keeps trying a relay while the dashboard's onSubscribe answers 503", async () => {
    await control({ unavailable: true });
    onTestFinished(() => control({ unavailable: false }).then(() => {}));
    const topic = 'dashboard:Person:unavailable';
    const checks = async () =>
      (await stats()).subscribes.filter((seen) => seen.topic === 'Person:unavailable').length;
    const { connects } = await stats();
    const tab = await openTab(inboxUrl.href, ALICE).subscribe(topic);
    await waitFor(checks, (count) => count >= 2, 'the relay to try again');
    expect(await refusedAt(await topicObject(topic))).toBeUndefined();

    await control({ unavailable: false });
    await waitFor(
      () => tab.statuses.at(-1),
      (status) => status?.state === 'live' && status.missed,
      'the relay to open',
    );
    // It kept its stream: only its subscribe was tried again.
    expect((await stats()).connects).toBe(connects + 1);
    expect(await publish('Person:unavailable', { name: 'back' })).toBe('published');
    await waitFor(
      () => tab.events.length,
      (count) => count === 1,
      'the event',
    );
    await tab.unsubscribe();
    await waitFor(stats, (s) => s.open === 0, 'the upstream to close');
  }, 60_000);

  it('keeps a refused relay stopped after its topic object restarts', async () => {
    expect(await route('rebuilt')).toBe('rebuilt');
    onTestFinished(() => route('current').then(() => {}));
    const topic = 'dashboard:Person:evicted';
    const start = (await stats()).attempts;
    await openTab(inboxUrl.href, ALICE).subscribe(topic);
    await waitFor(stats, (s) => s.attempts > start + 1, 'the refused relay');
    await delay(500);
    const refused = (await stats()).attempts;
    // The topic object loses its memory, as an eviction or a deploy would, and then its prune alarm
    // fires while the tab is still subscribed.
    const name = topicInstanceName('app', await topicDigest('app', topic));
    await server.getWorker(inboxName).evictDurableObject('VoidLiveStreamDurableObject', { name });
    expect(await runAlarm(name)).toBe('alarm ran');
    // A relay the alarm started again would call the dashboard within milliseconds.
    await delay(1500);
    expect((await stats()).attempts).toBe(refused);
  }, 60_000);

  it("stops a relay past the dashboard's connections for the inbox, and opens it on a later subscribe", async () => {
    await control({ limits: { maxConnections: 1 } });
    onTestFinished(() => control({ limits: { maxConnections: 1000 } }).then(() => {}));
    const presence = await openTab(inboxUrl.href).subscribe('dashboard:presence');
    await waitFor(stats, (s) => s.open === 1, 'the first relay');
    const topic = 'dashboard:Person:capped';
    const name = await topicObject(topic);
    const first = await openTab(inboxUrl.href, ALICE).subscribe(topic);
    await waitFor(
      () => refusedAt(name),
      (at) => at !== undefined,
      'the refused relay',
    );
    expect((await stats()).open).toBe(1);
    // The first relay's connection gives its slot back, and a subscribe once the refusal is 30
    // seconds old opens the second relay.
    await presence.unsubscribe();
    await waitFor(stats, (s) => s.open === 0, 'the first upstream to close');
    await liveObject(name, 'age-refusal', 30_000);
    const late = await openTab(inboxUrl.href, ALICE).subscribe(topic);
    await waitFor(stats, (s) => s.open === 1, 'the second relay');
    await Promise.all([first.unsubscribe(), late.unsubscribe()]);
    await waitFor(stats, (s) => s.open === 0, 'the upstream to close');
  }, 60_000);

  it('holds no connection to the dashboard for a relay that closed while it was opening', async () => {
    onTestFinished(async () => {
      await control({
        holdSlots: false,
        limits: { lifetimeMs: 15 * 60_000, maxConnections: 1000 },
      });
    });
    const { slotsAsked, slotsReturned } = await stats();
    await control({ holdSlots: true, limits: { lifetimeMs: 1000 } });
    const leaving = await openTab(inboxUrl.href, ALICE).subscribe('dashboard:Person:left');
    await waitFor(stats, (s) => s.slotsAsked > slotsAsked, 'the dashboard to accept the relay');
    // The inbox drops the relay with its only tab, while the dashboard is still accepting it.
    await leaving.unsubscribe();
    await control({ holdSlots: false });
    // Nobody ever reads the stream, so only the dashboard's timed close can end it.
    await waitFor(stats, (s) => s.slotsReturned > slotsReturned, 'the slot to come back');

    await control({ limits: { lifetimeMs: 15 * 60_000, maxConnections: 1 } });
    const next = await openTab(inboxUrl.href, ALICE).subscribe('dashboard:Person:next');
    await waitFor(stats, (s) => s.open === 1, 'the next relay');
    await next.unsubscribe();
    await waitFor(stats, (s) => s.open === 0, 'the upstream to close');
  }, 60_000);

  it('closes the relay once its last subscriber leaves from a topic part', async () => {
    // The root holds the first 256 subscriptions, so the 257th opens a part.
    const crowd = openTab(inboxUrl.href);
    const crowded = await Promise.all(
      Array.from({ length: 256 }, (_, index) =>
        crowd.client.subscribe({ id: `crowd-${index}`, topic: 'dashboard:presence', onEvent() {} }),
      ),
    );
    const last = await openTab(inboxUrl.href).subscribe('dashboard:presence');
    await waitFor(stats, (s) => s.open === 1, 'the relay');
    // The root's subscribers leave first, so its alarm finds only the part's.
    await Promise.all(crowded.map((unsubscribe) => unsubscribe()));
    const root = topicInstanceName('app', await topicDigest('app', 'dashboard:presence'));
    expect(await runAlarm(root)).toBe('alarm ran');
    expect((await stats()).open).toBe(1);
    // The part's last unsubscribe doesn't reach the root, so the root's next alarm notices.
    await last.unsubscribe();
    expect(await runAlarm(root)).toBe('alarm ran');
    await waitFor(stats, (s) => s.open === 0, 'the relay to close');
  }, 60_000);

  describe('after the inbox is deployed with another relay', () => {
    const topic = 'dashboard:presence';

    /** A tab that relays the topic, closed without unsubscribing, then `root` deployed. */
    async function redeploy(root: string): Promise<string> {
      await deployInbox(inboxRoots.current);
      const tab = openTab(inboxUrl.href);
      await tab.subscribe(topic);
      await waitFor(stats, (s) => s.open === 1, 'the relay');
      tab.client.close();
      await deployInbox(root);
      return await topicObject(topic);
    }

    afterAll(() => deployInbox(inboxRoots.current));

    it('no longer relays a topic whose relay was removed', async () => {
      const name = await redeploy(inboxRoots.local);
      const { connects } = await stats();
      const fresh = await openTab(inboxUrl.href).subscribe(topic);
      expect(await runAlarm(name)).toBe('alarm ran');
      await delay(1000);
      expect(await publish('presence', { online: 9 })).toBe('published');
      await delay(1000);
      expect({ connects: (await stats()).connects, events: fresh.events }).toEqual({
        connects,
        events: [],
      });
      expect(await liveObject(name, 'relay')).toBe('null');
      await fresh.unsubscribe();
    }, 90_000);

    it('opens no removed relay while it cannot tell whether a subscriber is left', async () => {
      const name = await redeploy(inboxRoots.local);
      const { connects } = await stats();
      await liveObject(name, 'fail-checks', 1);
      expect(await runAlarm(name)).toBe('alarm ran');
      await delay(1500);
      expect((await stats()).connects).toBe(connects);
      // The next alarm finds out that the tab is gone.
      expect(await runAlarm(name)).toBe('alarm ran');
      expect(await liveObject(name, 'relay')).toBe('null');
      expect(await runAlarm(name)).toBe('no alarm');
    }, 90_000);

    it('opens no removed relay for the dead subscriptions of a large topic', async () => {
      await deployInbox(inboxRoots.current);
      // The 257th subscription opens a part, which the root asks about its subscribers.
      const crowd = openTab(inboxUrl.href);
      await Promise.all(
        Array.from({ length: 256 }, (_, index) =>
          crowd.client.subscribe({ id: `crowd-${index}`, topic, onEvent() {} }),
        ),
      );
      const last = openTab(inboxUrl.href);
      await last.subscribe(topic);
      await waitFor(stats, (s) => s.open === 1, 'the relay');
      crowd.client.close();
      last.client.close();
      await deployInbox(inboxRoots.local);
      const name = await topicObject(topic);
      const { connects } = await stats();
      // The checks of both connections, one asked by the root and one by the part, fail at first.
      await liveObject(name, 'fail-checks', 2);
      for (let alarm = 0; alarm < 2; alarm++) {
        expect(await runAlarm(name)).toBe('alarm ran');
        await delay(1500);
        expect((await stats()).connects).toBe(connects);
      }
      expect(await liveObject(name, 'relay')).toBe('null');
    }, 90_000);

    it('relays the stream the new definition names', async () => {
      const name = await redeploy(inboxRoots.moved);
      const { connects } = await stats();
      const fresh = await openTab(inboxUrl.href).subscribe(topic);
      await waitFor(stats, (s) => s.open === 1, 'the relay of the other stream');
      // What a restarted topic object would open the relay from.
      expect(JSON.parse(await liveObject(name, 'relay'))).toMatchObject({
        target: { path: '/capped' },
      });
      expect(await runAlarm(name)).toBe('alarm ran');
      await delay(1000);
      expect(await publish('presence', { from: 'live' })).toBe('published');
      await dashboard('/capped?topic=presence', { method: 'PUT', body: '{"from":"capped"}' });
      await waitFor(
        () => fresh.events.length,
        (n) => n > 0,
        'an event',
      );
      await delay(1000);
      expect({
        connects: (await stats()).connects,
        events: fresh.events.map((event) => event.data),
      }).toEqual({ connects, events: [{ from: 'capped' }] });
      await fresh.unsubscribe();
    }, 90_000);
  });

  it('relays a testLiveApp() publish to the tabs', async () => {
    expect(await route('stand-in')).toBe('stand-in');
    onTestFinished(async () => {
      await route('current');
    });
    const tab = await openTab(inboxUrl.href).subscribe('dashboard:presence');
    await waitFor(
      () => standIn.publish('presence', { warmup: true }),
      (n) => n === 1,
      'the relay',
    );
    expect(standIn.publish('presence', { online: 5 })).toBe(1);
    await waitFor(
      () => tab.events.at(-1)?.data,
      (data) => JSON.stringify(data) === '{"online":5}',
      'the stand-in event',
    );
    expect(tab.events.at(-1)).toMatchObject({ topic: 'dashboard:presence' });
  }, 60_000);
});

describe('the dashboard taking app subscriptions', () => {
  let root: string;
  let app: TestApp;

  beforeAll(async () => {
    root = await build('dashboard-callee', dashboardFiles(true));
    app = await createTestApp({ root });
  }, 240_000);

  afterAll(async () => {
    await app?.dispose();
  });

  async function connect(path: string, caller: Parameters<TestApp['fetch']>[1]) {
    const connectionId = crypto.randomUUID();
    const response = await app.fetch(`${path}?connectionId=${connectionId}`, caller);
    return { connectionId, response };
  }

  async function openStream(path: string) {
    const { connectionId, response } = await connect(path, { caller: { app: 'inbox' } });
    expect(response.status, JSON.stringify(app.logs)).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('event: ready')) {
      const { value, done } = await reader.read();
      if (done) {
        throw new Error(`stream ended: ${text}`);
      }
      text += decoder.decode(value);
    }
    onTestFinished(() => reader.cancel().catch(() => {}));
    const ended = (async () => {
      while (!(await reader.read()).done) {
        // Events after ready aren't read here.
      }
    })().catch(() => {});
    const generation = (
      JSON.parse(/event: ready\ndata: (.*)\n/.exec(text)![1]) as { generation: number }
    ).generation;
    return {
      /** Settles once the stream ends, from either side. */
      ended,
      close: () => reader.cancel(),
      async send(operations: Array<Record<string, unknown>>) {
        const answer = await app.fetch(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ connectionId, generation, operations }),
          caller: { app: 'inbox' },
        });
        return await answer.json<{
          accepted: boolean;
          results: Array<{ ok: boolean; error?: { code: string; message: string } }>;
        }>();
      },
    };
  }

  async function expectRefused(response: Response): Promise<void> {
    expect(response.status).toBe(403);
    expect(response.headers.get(VoidHeader.AppError.name)).toBe('refused');
    await response.body?.cancel();
  }

  it('refuses an app subscription to a stream route without allowApps', async () => {
    // The route gate refuses as the entrypoint does, so callApp() throws 'refused'.
    await expectRefused((await connect('/private-live', { caller: { app: 'inbox' } })).response);
  });

  it('refuses an app subscription from a caller not in callers', async () => {
    await expectRefused((await connect('/live', { caller: { app: 'stranger' } })).response);
  });

  it('refuses an app subscription that carries a person', async () => {
    const { response } = await connect('/live', {
      caller: { app: 'inbox', person: { email: ALICE } },
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ accepted: false, error: { code: 'FORBIDDEN' } });
  });

  it('runs onSubscribe with getCaller(), owner app:<name> and no person, and allows by type', async () => {
    const stream = await openStream('/live');
    const { results } = await stream.send([
      { kind: 'subscribe', id: 'a', topic: 'Person:org:1' },
      { kind: 'subscribe', id: 'b', topic: 'Team:1' },
    ]);
    expect(results[0]).toMatchObject({ ok: true });
    expect(results[1]).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    expect(JSON.parse(results[1].error!.message)).toEqual({
      topic: 'Team:1',
      caller: { app: 'inbox' },
      user: null,
      owner: 'app:inbox',
      person: null,
    });
  });

  const setLimits = (limits: Record<string, number>) =>
    app.fetch('/api/stats', { method: 'POST', body: JSON.stringify({ limits }) });

  /** Connects as the inbox until the dashboard has a connection slot for it. */
  async function connectWhenFree(
    path: string,
    timeoutMs: number,
    onFull?: () => Promise<void>,
  ): Promise<Response> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const { response } = await connect(path, { caller: { app: 'inbox' } });
      if (response.status !== 409 || Date.now() > deadline) {
        onTestFinished(() => response.body?.cancel().catch(() => {}));
        return response;
      }
      await response.body?.cancel();
      await onFull?.();
      await delay(100);
    }
  }

  // The replacement connection can outlive this test until the Worker sees the cancellation.
  // Give it its own stream so it can't take the next test's only slot.
  it('refuses past the connections one calling app may hold, until one closes on time', async () => {
    await setLimits({ maxConnections: 1, lifetimeMs: 1000 });
    onTestFinished(async () => {
      await setLimits({ maxConnections: 1000, lifetimeMs: 15 * 60_000 });
    });
    const first = await openStream('/expiring');
    const { response } = await connect('/expiring', { caller: { app: 'inbox' } });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      accepted: false,
      error: {
        code: 'SUBSCRIPTION_LIMIT',
        message:
          'live: app "inbox" already holds 1 open connections to this stream, the most one calling app may hold.',
      },
    });
    // The first stream closes after its lifetime and gives its slot back.
    await first.ended;
    expect((await connectWhenFree('/expiring', 5000)).status).toBe(200);
  }, 30_000);

  // The slot comes back from the closed stream's cleanup or, failing that, from the check at the
  // limit; live-server.test.ts tells the two apart.
  it('connects again once the calling app has closed its stream', async () => {
    await setLimits({ maxConnections: 1 });
    onTestFinished(async () => {
      await setLimits({ maxConnections: 1000 });
    });
    const first = await openStream('/capped');
    const { response } = await connect('/capped', { caller: { app: 'inbox' } });
    expect(response.status).toBe(409);
    await response.body?.cancel();
    const subscription = await first.send([{ kind: 'subscribe', id: '1', topic: 'presence' }]);
    expect(subscription.results).toMatchObject([{ ok: true }]);
    await first.close();
    // Write to the closed connection so the dashboard can see the disconnect without
    // waiting for the next keep-alive to make it through the test server.
    const next = await connectWhenFree('/capped', 20_000, async () => {
      const published = await app.fetch('/capped?topic=presence', { method: 'PUT', body: '{}' });
      expect(await published.text()).toBe('published');
    });
    expect(next.status).toBe(200);
  }, 40_000);

  it('refuses past the open subscriptions one calling app may hold, across connections', async () => {
    await app.fetch('/api/stats', {
      method: 'POST',
      body: JSON.stringify({ limits: { maxSubscriptions: 3 } }),
    });
    onTestFinished(async () => {
      await app.fetch('/api/stats', {
        method: 'POST',
        body: JSON.stringify({ limits: { maxSubscriptions: 1000 } }),
      });
    });
    const first = await openStream('/capped');
    const second = await openStream('/capped');
    const subscribe = (id: string) => ({ kind: 'subscribe', id, topic: `topic-${id}` });
    expect((await first.send([subscribe('1'), subscribe('2')])).results).toMatchObject([
      { ok: true },
      { ok: true },
    ]);
    // Subscribing again with the same id replaces it in its slot.
    expect((await first.send([subscribe('2')])).results).toMatchObject([{ ok: true }]);
    expect((await second.send([subscribe('3'), subscribe('4')])).results).toMatchObject([
      { ok: true },
      {
        ok: false,
        error: {
          code: 'SUBSCRIPTION_LIMIT',
          message:
            'live: app "inbox" already holds 3 open subscriptions to this stream, the most one calling app may hold.',
        },
      },
    ]);
    // An unsubscribe gives its slot back.
    expect((await first.send([{ kind: 'unsubscribe', id: '1' }])).results).toMatchObject([
      { ok: true },
    ]);
    expect((await second.send([subscribe('4')])).results).toMatchObject([{ ok: true }]);
  });
});

describe('a live app without relay', () => {
  it('leaves the relay and the live client out of what its Worker loads at startup', async () => {
    const root = await build('plain-live', {
      'void.config.ts': "export default { cloudflare: { compatibility_date: '2026-03-24' } };",
      'src/live.ts': `import { defineLiveStream } from 'void/live';
export const live = defineLiveStream({ id: 'app', allowAnonymousControl: true });
`,
      'routes/live.ts': inboxFiles['routes/live.ts'],
    });
    // The other describes' cleanup has already run.
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const bundleDir = getWorkerBundleDir(root);
    const { manifest } = JSON.parse(readFileSync(getWorkerConfigPath(root), 'utf8')) as {
      manifest: { mainModule: string };
    };
    // The entry and every module it imports statically. A dynamic import() loads only when run.
    const loaded = new Set<string>();
    const pending = [join(bundleDir, manifest.mainModule)];
    for (let file = pending.pop(); file; file = pending.pop()) {
      if (loaded.has(file)) {
        continue;
      }
      loaded.add(file);
      const code = readFileSync(file, 'utf8');
      for (const [, specifier] of code.matchAll(
        /\b(?:import|export)\s*(?:[\w$*{}\s,]+from\s*)?["']([^"']+)["']/g,
      )) {
        if (specifier.startsWith('.')) {
          pending.push(join(dirname(file), specifier));
        }
      }
    }
    const startup = [...loaded].map((file) => readFileSync(file, 'utf8')).join('\n');
    const emitted = readdirSync(bundleDir, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.js'))
      .map((name) => readFileSync(join(bundleDir, name), 'utf8'))
      .join('\n');
    // The relay, the SSE reader it opens the other app's stream with, and the live client.
    const markers = [
      'tries again on a subscribe after 30 seconds',
      'live: the stream ended.',
      'live: retryDelay must be a non-negative finite number.',
    ];
    for (const marker of markers) {
      expect(emitted.includes(marker), `emitted: ${marker}`).toBe(true);
      expect(startup.includes(marker), `loaded at startup: ${marker}`).toBe(false);
    }
  }, 240_000);
});
