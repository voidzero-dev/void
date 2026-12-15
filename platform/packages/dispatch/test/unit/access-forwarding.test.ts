import { ACCESS_ASSERTION_PLACEHOLDER } from '@void/edge';
import { shouldBypassIsr } from '@void/isr/core';
import { PEOPLE_ROOT_KV_KEY, peopleActor, peopleProjectKey } from '@voidcloud/api/people-actor';
import { previewRouteKey, projectPeopleKey } from '@voidcloud/api/routing-records';
import { USAGE_SIGNING_KEY_KV_KEY, verifyUsageEnvelope } from '@voidcloud/api/usage-auth';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { JWTPayload } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { ProjectAccessVerifier, projectAccessVerifier } from '../../src/access.ts';
import { clearAnalyticsSettingCache } from '../../src/analytics-setting.ts';
import type { Env } from '../../src/env.ts';
import app from '../../src/index.ts';
import { clearPeopleCache, PEOPLE_DEADLINE_MS } from '../../src/people.ts';

const teamDomain = 'https://company.cloudflareaccess.com';
// Every protected project's slug host shares the installation's wildcard Access application.
const protection = {
  teamDomain,
  audiences: [{ hostname: '*.void.app', audience: 'wildcard-audience' }],
};
let jwk: Record<string, unknown>;
let sign: (claims?: JWTPayload, subject?: string) => Promise<string>;
let token: string;

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  jwk = { ...(await exportJWK(publicKey)), alg: 'RS256', kid: 'access-forwarding', use: 'sig' };
  sign = (claims = {}, subject = 'alice-id') =>
    new SignJWT({ type: 'app', email: 'alice@company.com', name: 'Alice Émile', ...claims })
      .setSubject(subject)
      .setIssuer(teamDomain)
      .setAudience('wildcard-audience')
      .setIssuedAt()
      .setExpirationTime('10m')
      .setProtectedHeader({ alg: 'RS256', kid: 'access-forwarding' })
      .sign(privateKey);
  token = await sign();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearPeopleCache();
  clearAnalyticsSettingCache();
});

/** Two projects on one installation. Each tenant Worker records the requests dispatch sends it. */
function createInstallation(options: { protectedProjects: boolean }) {
  vi.stubGlobal('caches', { default: { match: async () => undefined, put: async () => {} } });
  const received: Record<'a' | 'b', Array<Request>> = { a: [], b: [] };
  const routes = {
    a: { workerName: 'worker-a', projectId: 'project-a', version: 'deployment-a' },
    b: { workerName: 'worker-b', projectId: 'project-b', version: 'deployment-b' },
  };
  const env = {
    ROUTING: {
      get: async (key: string) => {
        const route = routes[key as 'a' | 'b'];
        return route
          ? JSON.stringify({
              ...route,
              ...(options.protectedProjects ? { zeroTrust: protection } : {}),
            })
          : null;
      },
    },
    DISPATCH: {
      get: (workerName: string) => ({
        fetch: async (request: Request) => {
          received[workerName === 'worker-a' ? 'a' : 'b'].push(request);
          return new Response('ok');
        },
      }),
    },
    ANALYTICS: { writeDataPoint() {} },
  } as unknown as Env;
  const verifier = new ProjectAccessVerifier(async () => Response.json({ keys: [jwk] }));
  vi.spyOn(projectAccessVerifier, 'verify').mockImplementation(verifier.verify.bind(verifier));
  const send = (project: 'a' | 'b', headers: HeadersInit) =>
    app.fetch(new Request(`https://${project}.void.app/dashboard`, { headers }), env, {
      waitUntil() {},
    } as unknown as ExecutionContext);
  return { received, send };
}

function identityHeaders(request: Request): Record<string, string> {
  return Object.fromEntries(
    [...request.headers].filter(([name]) => name.startsWith('void-access-')),
  );
}

const ALICE = {
  'void-access-audience': 'wildcard-audience',
  'void-access-email': 'alice@company.com',
  'void-access-sub': 'alice-id',
  'void-access-name': encodeURIComponent('Alice Émile'),
};

describe('dispatch passes the verified Access identity to the project', () => {
  it('sets the identity and the project it was verified for', async () => {
    const { received, send } = createInstallation({ protectedProjects: true });

    const response = await send('a', {
      'Cf-Access-Jwt-Assertion': token,
      Cookie: `theme=dark; CF_Authorization=${token}`,
    });

    expect(response.status).toBe(200);
    expect(identityHeaders(received.a[0])).toEqual({
      ...ALICE,
      'void-access-project': 'project-a',
    });
  });

  it('names the project whose hostname was verified', async () => {
    const { received, send } = createInstallation({ protectedProjects: true });

    await send('b', { 'Cf-Access-Jwt-Assertion': token });

    expect(received.b[0].headers.get('Void-Access-Project')).toBe('project-b');
  });

  it('sets the identity for a cloudflared client that sends its token in Cf-Access-Token', async () => {
    const { received, send } = createInstallation({ protectedProjects: true });

    // Access accepts the CLI token and forwards the request with its assertion, without cookies.
    await send('a', { 'Cf-Access-Token': token, 'Cf-Access-Jwt-Assertion': token });

    expect(identityHeaders(received.a[0])).toEqual({
      ...ALICE,
      'void-access-project': 'project-a',
    });
  });

  it('omits the name when the verified token carries none', async () => {
    const { received, send } = createInstallation({ protectedProjects: true });

    await send('a', { 'Cf-Access-Jwt-Assertion': await sign({ name: undefined }) });

    expect(received.a[0].headers.has('Void-Access-Name')).toBe(false);
    expect(received.a[0].headers.get('Void-Access-Email')).toBe('alice@company.com');
  });

  it('replaces identity headers a client sent to a protected project', async () => {
    const { received, send } = createInstallation({ protectedProjects: true });

    await send('a', {
      'Cf-Access-Jwt-Assertion': token,
      'Void-Access-Email': 'mallory@company.com',
      'Void-Access-Name': 'Mallory',
      'Void-Access-Project': 'project-b',
      'Void-Access-Role': 'admin',
    });

    expect(identityHeaders(received.a[0])).toEqual({
      ...ALICE,
      'void-access-project': 'project-a',
    });
  });

  it('deletes every identity header a client sent to an unprotected project', async () => {
    const { received, send } = createInstallation({ protectedProjects: false });

    await send('a', {
      'Void-Access-Email': 'mallory@company.com',
      'Void-Access-Sub': 'mallory-id',
      'Void-Access-Name': 'Mallory',
      'Void-Access-Project': 'project-a',
    });

    expect(received.a).toHaveLength(1);
    expect(identityHeaders(received.a[0])).toEqual({});
  });

  it('sends nothing to the project when the token does not verify', async () => {
    const { received, send } = createInstallation({ protectedProjects: true });

    const response = await send('a', {
      'Cf-Access-Jwt-Assertion': 'not-a-token',
      'Void-Access-Email': 'mallory@company.com',
    });

    expect(response.status).toBe(403);
    expect(received.a).toHaveLength(0);
  });
});

const USAGE_KEY = 'dispatch-usage-test-key';
const ROOT = 'people-root-for-forwarding';
type Project = 'a' | 'b';
const PROJECT_IDS = { a: 'project-a', b: 'project-b' } as const;

/**
 * Two metered projects of one owner. Each answers HTML. Project a declares a
 * page route, so its pages get an area; project b declares none.
 * `markers` holds each project's People marker value; `readMarker` replaces
 * the marker read. Every `waitUntil` promise is kept for `settle`.
 */
function meteredInstallation(
  options: {
    markers?: Partial<Record<Project, string>>;
    protectedProjects?: boolean;
    minimal?: boolean;
    readMarker?: (projectId: string) => Promise<string | null>;
  } = {},
) {
  vi.stubGlobal('caches', { default: { match: async () => undefined, put: async () => {} } });
  const state = { markers: { ...options.markers }, root: ROOT as string | null };
  const protectedProjects = options.protectedProjects ?? true;
  const route = (project: Project, extra: Readonly<{ privatePreview?: boolean }> = {}) =>
    JSON.stringify({
      workerName: `worker-${project}`,
      projectId: PROJECT_IDS[project],
      version: `deployment-${project}`,
      userId: 'owner-1',
      ...(protectedProjects ? { zeroTrust: protection } : {}),
      ...(project === 'a' ? { pages: [{ pattern: '/dashboard/:section' }] } : {}),
      ...extra,
    });
  const sent: Array<unknown> = [];
  const writes: Array<unknown> = [];
  const pending: Array<Promise<unknown>> = [];
  const env = {
    ...(options.minimal ? { PLATFORM_RUNTIME_LOGS: 'minimal' } : {}),
    ROUTING: {
      get: async (key: string) => {
        if (key === 'a' || key === 'b') {
          return route(key);
        }
        if (key === previewRouteKey('a')) {
          return route('a', { privatePreview: true });
        }
        if (key === USAGE_SIGNING_KEY_KV_KEY) {
          return USAGE_KEY;
        }
        if (key === PEOPLE_ROOT_KV_KEY) {
          return state.root;
        }
        for (const project of ['a', 'b'] as const) {
          if (key === projectPeopleKey(PROJECT_IDS[project])) {
            return options.readMarker
              ? options.readMarker(PROJECT_IDS[project])
              : (state.markers[project] ?? null);
          }
        }
        return null;
      },
    },
    DISPATCH: {
      get: () => ({
        fetch: async () =>
          new Response('<p>ok</p>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
      }),
    },
    ANALYTICS: { writeDataPoint: (data: unknown) => writes.push(data) },
    USAGE_QUEUE: { send: async (message: unknown) => sent.push(message) },
  } as unknown as Env;
  const verifier = new ProjectAccessVerifier(async () => Response.json({ keys: [jwk] }));
  vi.spyOn(projectAccessVerifier, 'verify').mockImplementation(verifier.verify.bind(verifier));
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => pending.push(promise),
  } as unknown as ExecutionContext;
  const send = (
    project: Project,
    headers: HeadersInit,
    options: { path?: string; privatePreview?: boolean } = {},
  ) =>
    app.fetch(
      new Request(`https://${project}.void.app${options.path ?? '/dashboard/settings'}`, {
        headers,
      }),
      env,
      ctx,
      options.privatePreview ?? false,
    );
  const settle = async () => {
    await Promise.all(pending.splice(0));
  };
  /** The verified usage events sent so far, in order. */
  const events = async () =>
    Promise.all(
      sent.map(async (message) => {
        const envelope = await verifyUsageEnvelope<Record<string, unknown>>(message, USAGE_KEY);
        expect(envelope).not.toBeNull();
        return envelope!.event;
      }),
    );
  return { state, send, settle, events, sent, writes };
}

async function actorFor(project: Project, generation: number, root = ROOT): Promise<string> {
  return peopleActor(await peopleProjectKey(root, PROJECT_IDS[project], generation), 'alice-id');
}

const PEOPLE_KEYS = ['actor', 'peopleGeneration', 'area'];

function expectNoPeople(event: Record<string, unknown>) {
  expect(event).toMatchObject({ requests: 1, userId: 'owner-1' });
  for (const key of PEOPLE_KEYS) {
    expect(Object.hasOwn(event, key)).toBe(false);
  }
}

describe('dispatch adds People fields to the usage message', () => {
  it('gives the same person a different actor in each project', async () => {
    const { send, settle, events } = meteredInstallation({ markers: { a: '1', b: '1' } });

    expect((await send('a', { 'Cf-Access-Jwt-Assertion': token })).status).toBe(200);
    expect((await send('b', { 'Cf-Access-Jwt-Assertion': token })).status).toBe(200);
    await settle();

    const [a, b] = await events();
    expect(a).toMatchObject({
      projectId: 'project-a',
      requests: 1,
      actor: await actorFor('a', 1),
      peopleGeneration: 1,
      area: '/dashboard/:section',
    });
    expect(b).toMatchObject({ projectId: 'project-b', actor: await actorFor('b', 1) });
    // No declared route matches in project b, so the path is not stored as an area.
    expect(Object.hasOwn(b, 'area')).toBe(false);
    expect(a.actor).not.toBe(b.actor);
    expect(a.actor).toHaveLength(22);
  });

  it('sends an actor without an area for a request that is not a page', async () => {
    const { send, settle, events } = meteredInstallation({ markers: { a: '1' } });

    await send('a', { 'Cf-Access-Jwt-Assertion': token }, { path: '/assets/app.js' });
    await settle();

    const [event] = await events();
    expect(event.actor).toBe(await actorFor('a', 1));
    expect(Object.hasOwn(event, 'area')).toBe(false);
  });

  it('sends no People fields for a project without a marker', async () => {
    const { send, settle, events } = meteredInstallation({ markers: { a: '1' } });

    await send('b', { 'Cf-Access-Jwt-Assertion': token });
    await settle();

    expectNoPeople((await events())[0]);
  });

  it('sends no People fields for a service token, whose sub is empty', async () => {
    const { send, settle, events } = meteredInstallation({ markers: { a: '1' } });

    const response = await send('a', { 'Cf-Access-Jwt-Assertion': await sign({}, '') });
    await settle();

    expect(response.status).toBe(200);
    expectNoPeople((await events())[0]);
  });

  it('sends no People fields for a private preview', async () => {
    const { send, settle, events } = meteredInstallation({ markers: { a: '1' } });

    const response = await send(
      'a',
      { 'Cf-Access-Jwt-Assertion': token },
      { privatePreview: true },
    );
    await settle();

    expect(response.status).toBe(200);
    expectNoPeople((await events())[0]);
  });

  it('sends no People fields with minimal runtime logs', async () => {
    const { send, settle, events } = meteredInstallation({ markers: { a: '1' }, minimal: true });

    await send('a', { 'Cf-Access-Jwt-Assertion': token });
    await settle();

    expectNoPeople((await events())[0]);
  });

  it('sends no People fields for a project that is not behind Access', async () => {
    const { send, settle, events } = meteredInstallation({
      markers: { a: '1' },
      protectedProjects: false,
    });

    await send('a', { 'Cf-Access-Jwt-Assertion': token });
    await settle();

    expectNoPeople((await events())[0]);
  });

  it('changes the actor after a generation bump and after a new root', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now());
    const { state, send, settle, events } = meteredInstallation({ markers: { a: '1' } });
    const headers = { 'Cf-Access-Jwt-Assertion': token };

    await send('a', headers);
    await settle();
    state.markers.a = '2';
    // The marker is cached for 60 seconds per isolate.
    vi.setSystemTime(Date.now() + 61_000);
    await send('a', headers);
    await settle();
    state.root = 'people-root-repaired';
    // The root is cached for 60 seconds per isolate too.
    vi.setSystemTime(Date.now() + 61_000);
    await send('a', headers);
    await settle();

    const [first, bumped, rerooted] = await events();
    expect(first).toMatchObject({ actor: await actorFor('a', 1), peopleGeneration: 1 });
    expect(bumped).toMatchObject({ actor: await actorFor('a', 2), peopleGeneration: 2 });
    expect(rerooted).toMatchObject({
      actor: await actorFor('a', 2, 'people-root-repaired'),
      peopleGeneration: 2,
    });
    expect(new Set([first.actor, bumped.actor, rerooted.actor]).size).toBe(3);
  });

  it('still sends billing when the marker read fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { send, settle, events } = meteredInstallation({
      readMarker: async () => {
        throw new Error('KV unavailable');
      },
    });

    expect((await send('a', { 'Cf-Access-Jwt-Assertion': token })).status).toBe(200);
    await settle();

    expectNoPeople((await events())[0]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('project="project-a"'));
  });

  it('still sends billing, one second later, when the marker read hangs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { send, settle, events, sent } = meteredInstallation({
      readMarker: () => new Promise<string | null>(() => {}),
    });

    expect((await send('a', { 'Cf-Access-Jwt-Assertion': token })).status).toBe(200);
    const done = settle();
    await vi.advanceTimersByTimeAsync(PEOPLE_DEADLINE_MS - 1);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await done;

    expect(sent).toHaveLength(1);
    expectNoPeople((await events())[0]);
  });

  it('puts no actor or sub in the Analytics Engine row or a log line', async () => {
    const lines: Array<unknown> = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: Array<unknown>) => {
        lines.push(args);
      });
    }
    const { send, settle, events, writes } = meteredInstallation({
      readMarker: async (projectId) => {
        if (projectId === 'project-b') {
          throw new Error('KV unavailable');
        }
        return '1';
      },
    });

    await send('a', { 'Cf-Access-Jwt-Assertion': token });
    await send('b', { 'Cf-Access-Jwt-Assertion': token });
    await settle();

    const sentEvents = await events();
    const actor = sentEvents.find((event) => event.projectId === 'project-a')?.actor as string;
    expect(sentEvents).toHaveLength(2);
    expect(actor).toHaveLength(22);
    expect(writes).toHaveLength(2);
    const stored = JSON.stringify(writes);
    const logged = JSON.stringify(lines);
    for (const secret of [actor, 'alice-id', ROOT]) {
      expect(stored).not.toContain(secret);
      expect(logged).not.toContain(secret);
    }
    // The row keeps its fixed shape: no slot was added for People.
    for (const write of writes as Array<{ blobs: Array<string>; doubles: Array<number> }>) {
      expect(write.blobs).toHaveLength(19);
      expect(write.doubles).toHaveLength(10);
    }
  });
});

/** What Access in front of dispatch adds to a browser request on a protected project. */
function accessHeaders(): Record<string, string> {
  return {
    'Cf-Access-Jwt-Assertion': token,
    Cookie: `theme=dark; CF_Authorization=${token}; cart=3`,
  };
}

describe('dispatch keeps the Access token from tenant Workers', () => {
  it('replaces the token and drops the Access cookie, keeping other cookies', async () => {
    const { received, send } = createInstallation({ protectedProjects: true });

    const response = await send('a', { ...accessHeaders(), 'Cf-Access-Token': token });

    expect(response.status).toBe(200);
    const [request] = received.a;
    expect(request.headers.get('Cf-Access-Jwt-Assertion')).toBe(ACCESS_ASSERTION_PLACEHOLDER);
    expect(request.headers.has('Cf-Access-Token')).toBe(false);
    expect(request.headers.get('Cookie')).toBe('theme=dark; cart=3');
    for (const [name, value] of request.headers) {
      expect(value, name).not.toContain(token);
    }
  });

  it('removes a Cookie header that held only the Access cookie', async () => {
    const { received, send } = createInstallation({ protectedProjects: true });

    await send('a', { ...accessHeaders(), Cookie: `CF_Authorization=${token}` });

    expect(received.a[0].headers.has('Cookie')).toBe(false);
  });

  it('leaves a public project its cookies and headers', async () => {
    const { received, send } = createInstallation({ protectedProjects: false });

    await send('a', { Cookie: 'theme=dark; CF_Authorization=other', 'Cf-Access-Token': 'other' });

    expect(received.a[0].headers.get('Cookie')).toBe('theme=dark; CF_Authorization=other');
    expect(received.a[0].headers.get('Cf-Access-Token')).toBe('other');
  });

  it('gives another project nothing it accepts when one project replays what it received', async () => {
    const { received, send } = createInstallation({ protectedProjects: true });
    await send('a', accessHeaders());
    const captured = received.a[0];

    // Project A's owner sends everything their Worker saw to project B, as a server-side client
    // holding a token would.
    const replay = await send('b', Object.fromEntries(captured.headers));

    expect(replay.status).toBe(403);
    expect(received.b).toHaveLength(0);
  });

  it('keeps Workers built before the identity headers out of the shared ISR cache', async () => {
    const { received, send } = createInstallation({ protectedProjects: true });

    await send('a', accessHeaders());

    const request = received.a[0];
    // Those SDKs bypassed their ISR cache only when this header was present.
    expect(request.headers.has('Cf-Access-Jwt-Assertion')).toBe(true);
    // The current SDK keys the bypass off the identity headers.
    const withoutPlaceholder = new Request(request);
    withoutPlaceholder.headers.delete('Cf-Access-Jwt-Assertion');
    withoutPlaceholder.headers.delete('Cookie');
    expect(shouldBypassIsr(withoutPlaceholder)).toBe(true);
  });
});
