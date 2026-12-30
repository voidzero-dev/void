import { ACCESS_IDENTITY_HEADER_PREFIX, VoidHeader } from '@void/edge';
import { encodePersonGrant } from '@void/edge/app-call';
import { isAssertedVoidHeader, isVoidCredentialHeader } from '@void/edge/void-header-strip';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { ProjectAccessVerifier, projectAccessVerifier } from '../../src/access.ts';
import type { Env } from '../../src/env.ts';
import app, { AppCallDispatcher, PreviewDispatcher } from '../../src/index.ts';

const teamDomain = 'https://company.cloudflareaccess.com';
const protection = {
  teamDomain,
  audiences: [{ hostname: '*.void.app', audience: 'wildcard-audience' }],
};
const GRANT_KEY = 'test-person-grant-key';
let jwk: Record<string, unknown>;
let token: string;

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  jwk = { ...(await exportJWK(publicKey)), alg: 'RS256', kid: 'app-call', use: 'sig' };
  token = await new SignJWT({ type: 'app', email: 'alice@company.com', name: 'Alice' })
    .setSubject('alice-id')
    .setIssuer(teamDomain)
    .setAudience('wildcard-audience')
    .setIssuedAt()
    .setExpirationTime('10m')
    .setProtectedHeader({ alg: 'RS256', kid: 'app-call' })
    .sign(privateKey);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Tenant = 'dashboard' | 'inbox';

/**
 * A dashboard that calls apps and an inbox that lists it as a caller for one route, on one
 * installation. Each tenant Worker records what dispatch sends it.
 */
function createInstallation(overrides: Record<string, unknown> = {}) {
  vi.stubGlobal('caches', { default: { match: async () => undefined, put: async () => {} } });
  const received: Record<string, Array<Request>> = {};
  const analytics: Array<{ blobs: Array<unknown> }> = [];
  let inboxResponse = () => new Response('inbox says hi');
  const kv: Record<string, string> = {
    '__void:person-grant-key:v1': GRANT_KEY,
    '__void:usage-signing-key:v1': 'usage-key',
    dashboard: JSON.stringify({
      workerName: 'worker-dashboard',
      projectId: 'prj_dashboard',
      zeroTrust: protection,
      callsApps: true,
    }),
    inbox: JSON.stringify({
      workerName: 'worker-inbox',
      projectId: 'prj_inbox',
      userId: 'usr_owner',
      zeroTrust: protection,
      appCallers: { prj_dashboard: 'dashboard' },
      // In router order, as the inbox's manifest lists them.
      appCallRoutes: [
        { pattern: '/api/items/secret', methods: ['GET'], apps: [] },
        { pattern: '/api/notifications', methods: ['GET'], apps: ['dashboard'] },
        { pattern: '/api/n/:id/read', apps: ['dashboard'] },
        { pattern: '/api/items/:id', methods: ['GET', 'POST'], apps: ['dashboard'] },
        { pattern: '/files/admin', apps: [] },
        { pattern: '/files/:path{.+}', apps: ['dashboard'] },
      ],
    }),
    ...Object.fromEntries(
      Object.entries(overrides).map(([key, value]) => [
        key,
        typeof value === 'string' ? value : JSON.stringify(value),
      ]),
    ),
  };
  const env = {
    ROUTING: { get: async (key: string) => kv[key] ?? null },
    DISPATCH: {
      get: (workerName: string) => ({
        fetch: async (request: Request) => {
          (received[workerName] ??= []).push(request);
          return workerName === 'worker-inbox' ? inboxResponse() : new Response('ok');
        },
      }),
    },
    ANALYTICS: { writeDataPoint: (point: { blobs: Array<unknown> }) => analytics.push(point) },
    USAGE_QUEUE: { send: async () => {} },
  } as unknown as Env;
  const verifier = new ProjectAccessVerifier(async () => Response.json({ keys: [jwk] }));
  vi.spyOn(projectAccessVerifier, 'verify').mockImplementation(verifier.verify.bind(verifier));
  const ctx = { waitUntil() {} } as unknown as ExecutionContext;
  const visit = (tenant: Tenant, headers: Record<string, string> = {}) =>
    app.fetch(
      new Request(`https://${tenant}.void.app/`, {
        headers: { 'Cf-Access-Jwt-Assertion': token, ...headers },
      }),
      env,
      ctx,
    );
  const call = (
    path: string,
    init: RequestInit = {},
    props = { caller: 'prj_dashboard', target: { projectId: 'prj_inbox', slug: 'inbox' } },
  ) => {
    const entrypoint = new AppCallDispatcher({ waitUntil() {}, props } as never, env);
    return entrypoint.fetch(new Request(`https://inbox.app-call.invalid${path}`, init));
  };
  /** A grant from a real browser request to the dashboard. */
  const grant = async (): Promise<string> => {
    await visit('dashboard');
    const value = received['worker-dashboard']?.at(-1)?.headers.get(VoidHeader.PersonAuth.name);
    if (!value) {
      throw new Error('the dashboard got no grant');
    }
    return value;
  };
  return {
    env,
    kv,
    received,
    analytics,
    visit,
    call,
    grant,
    respond: (fn: () => Response) => {
      inboxResponse = fn;
    },
  };
}

const callerHeaders = (request: Request | undefined) =>
  Object.fromEntries([...(request?.headers ?? [])].filter(([name]) => name.startsWith('void-c')));

describe('person grants', () => {
  it('are added to a verified production request of a project that calls apps', async () => {
    const installation = createInstallation();
    expect(await installation.grant()).toMatch(/^[\w-]+\.[\w-]+$/);
  });

  it('are not added for a project that declares no apps', async () => {
    const { visit, received } = createInstallation({
      dashboard: {
        workerName: 'worker-dashboard',
        projectId: 'prj_dashboard',
        zeroTrust: protection,
      },
    });
    await visit('dashboard');
    expect(received['worker-dashboard'][0].headers.has(VoidHeader.PersonAuth.name)).toBe(false);
  });

  // A public request to a preview route goes to the API, which serves it through PreviewDispatcher.
  it('are not added to a request through PreviewDispatcher', async () => {
    const installation = createInstallation({
      'preview:dashboard': {
        workerName: 'worker-dashboard',
        projectId: 'prj_dashboard',
        zeroTrust: protection,
        callsApps: true,
        privatePreview: true,
      },
    });
    const preview = new PreviewDispatcher(
      { waitUntil() {} } as unknown as ExecutionContext,
      installation.env,
    );
    await preview.fetch(
      new Request('https://dashboard.void.app/', {
        headers: { 'Cf-Access-Jwt-Assertion': token },
      }),
    );
    const request = installation.received['worker-dashboard'][0];
    expect(request.headers.has(VoidHeader.PersonAuth.name)).toBe(false);
  });
});

describe('the strip', () => {
  const forged = {
    [VoidHeader.CallerApp.name]: 'dashboard',
    [VoidHeader.CallerTarget.name]: 'prj_inbox',
    [VoidHeader.CallerEmail.name]: 'mallory@company.com',
    [VoidHeader.AppError.name]: 'refused',
    [VoidHeader.PersonAuth.name]: 'forged',
    'X-Void-Auth-Future': 'secret',
  };
  const leaked = (request: Request) =>
    [...request.headers.keys()].filter(
      (name) =>
        // Dispatch sets the Access identity itself.
        !name.startsWith(ACCESS_IDENTITY_HEADER_PREFIX) &&
        (isAssertedVoidHeader(name, 'request') || isVoidCredentialHeader(name)),
    );

  it('keeps client copies from a project on the public path', async () => {
    const { visit, received } = createInstallation({
      inbox: { workerName: 'worker-inbox', projectId: 'prj_inbox', zeroTrust: protection },
    });
    await visit('inbox', forged);
    expect(leaked(received['worker-inbox'][0])).toEqual([]);
  });

  it('keeps client copies from a project through PreviewDispatcher', async () => {
    const installation = createInstallation({
      'preview:inbox': {
        workerName: 'worker-inbox',
        projectId: 'prj_inbox',
        zeroTrust: protection,
        privatePreview: true,
      },
    });
    const preview = new PreviewDispatcher(
      { waitUntil() {} } as unknown as ExecutionContext,
      installation.env,
    );
    await preview.fetch(
      new Request('https://inbox.void.app/', {
        headers: { 'Cf-Access-Jwt-Assertion': token, ...forged },
      }),
    );
    expect(leaked(installation.received['worker-inbox'][0])).toEqual([]);
  });

  it('replaces a forged grant on a project that calls apps with dispatch’s own', async () => {
    const { visit, received } = createInstallation();
    await visit('dashboard', forged);
    const request = received['worker-dashboard'][0];
    expect(request.headers.get(VoidHeader.PersonAuth.name)).not.toBe('forged');
    expect(request.headers.has(VoidHeader.CallerApp.name)).toBe(false);
  });
});

describe('AppCallDispatcher', () => {
  it('delivers a call for a person with the verified person and the caller', async () => {
    const installation = createInstallation();
    const response = await installation.call('/api/notifications', {
      headers: {
        [VoidHeader.PersonAuth.name]: await installation.grant(),
        Cookie: 'session=dashboard',
        'Cf-Access-Jwt-Assertion': token,
      },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('inbox says hi');
    const delivered = installation.received['worker-inbox'][0];
    expect(delivered.url).toBe('https://inbox.void.app/api/notifications');
    expect(callerHeaders(delivered)).toEqual({
      'void-caller-app': 'dashboard',
      'void-caller-depth': '1',
      'void-caller-email': 'alice@company.com',
      'void-caller-name': 'Alice',
      'void-caller-sub': 'alice-id',
      'void-caller-target': 'prj_inbox',
    });
    expect(delivered.headers.has('Cookie')).toBe(false);
    expect(delivered.headers.has('Cf-Access-Jwt-Assertion')).toBe(false);
    expect(delivered.headers.has(VoidHeader.PersonAuth.name)).toBe(false);
  });

  it('delivers a call for a person who signed in on the caller’s custom domain', async () => {
    const { kv, env, received, call } = createInstallation();
    // Cloudflare Access gives a custom domain an application, and so an audience, of its own.
    for (const slug of ['dashboard', 'inbox']) {
      const zeroTrust = {
        teamDomain,
        audiences: [{ hostname: `${slug}.corp.test`, audience: 'wildcard-audience' }],
      };
      kv[`domain:${slug}.corp.test`] = JSON.stringify({ ...JSON.parse(kv[slug]), zeroTrust });
    }
    await app.fetch(
      new Request('https://dashboard.corp.test/', {
        headers: { 'Cf-Access-Jwt-Assertion': token },
      }),
      env,
      { waitUntil() {} } as unknown as ExecutionContext,
    );
    const grant = received['worker-dashboard'][0].headers.get(VoidHeader.PersonAuth.name)!;
    const response = await call('/api/notifications', {
      headers: { [VoidHeader.PersonAuth.name]: grant },
    });
    expect(await response.text()).toBe('inbox says hi');
    expect(callerHeaders(received['worker-inbox'][0])).toMatchObject({
      [VoidHeader.CallerApp.name.toLowerCase()]: 'dashboard',
      [VoidHeader.CallerEmail.name.toLowerCase()]: 'alice@company.com',
    });
  });

  it('delivers a call as the app alone without a grant', async () => {
    const installation = createInstallation();
    await installation.call('/api/n/42/read', { method: 'POST', body: 'x' });
    const delivered = installation.received['worker-inbox'][0];
    expect(callerHeaders(delivered)).toEqual({
      'void-caller-app': 'dashboard',
      'void-caller-depth': '1',
      'void-caller-target': 'prj_inbox',
    });
    expect(await delivered.text()).toBe('x');
  });

  it('meters the call as an app request to the callee', async () => {
    const installation = createInstallation();
    await installation.call('/api/notifications');
    expect(installation.analytics).toHaveLength(1);
    expect(installation.analytics[0].blobs).toContain('app');
    expect(installation.analytics[0].blobs).toContain('prj_inbox');
  });

  it('drops Void headers and cookies the callee sets', async () => {
    const installation = createInstallation();
    installation.respond(
      () =>
        new Response('hi', {
          headers: {
            // Only 'refused' is a callee's to send: its route gate refuses its own caller with it.
            [VoidHeader.AppError.name]: 'unavailable',
            [VoidHeader.CallerApp.name]: 'x',
            'Set-Cookie': 'inbox_session=secret',
          },
        }),
    );
    const response = await installation.call('/api/notifications');
    expect(response.headers.has(VoidHeader.AppError.name)).toBe(false);
    expect(response.headers.has(VoidHeader.CallerApp.name)).toBe(false);
    expect(response.headers.has('Set-Cookie')).toBe(false);
  });

  it('answers unavailable when the callee throws', async () => {
    const installation = createInstallation();
    installation.respond(() => {
      throw new Error('Worker exceeded CPU time limit.');
    });
    const response = await installation.call('/api/notifications');
    expect(response.headers.get(VoidHeader.AppError.name)).toBe('unavailable');
  });

  const refusals: Array<
    [string, (installation: ReturnType<typeof createInstallation>) => Promise<Response>, string]
  > = [
    [
      'an unlisted project',
      (i) =>
        i.call(
          '/api/notifications',
          {},
          { caller: 'prj_other', target: { projectId: 'prj_inbox', slug: 'inbox' } },
        ),
      'refused',
    ],
    ['an unlisted route', (i) => i.call('/api/admin'), 'refused'],
    [
      'a method the route does not answer',
      (i) => i.call('/api/notifications', { method: 'DELETE' }),
      'refused',
    ],
    // The router runs secret.ts and admin.ts here, and neither lists the dashboard.
    [
      'a static route beside a dynamic route that lists the caller',
      (i) => i.call('/api/items/secret'),
      'refused',
    ],
    [
      'a static route beside a catch-all that lists the caller',
      (i) => i.call('/files/admin'),
      'refused',
    ],
    [
      'a suspended caller owner',
      (i) => {
        i.kv['project-suspended:prj_dashboard'] = '1';
        return i.call('/api/notifications');
      },
      'refused',
    ],
    [
      'a suspended callee',
      (i) => {
        i.kv.inbox = JSON.stringify({ ...JSON.parse(i.kv.inbox), suspended: 'requests_exceeded' });
        return i.call('/api/notifications');
      },
      'unavailable',
    ],
    [
      'a slug taken by another project',
      (i) =>
        i.call(
          '/api/notifications',
          {},
          { caller: 'prj_dashboard', target: { projectId: 'prj_deleted', slug: 'inbox' } },
        ),
      'unavailable',
    ],
    [
      'a missing callee',
      (i) =>
        i.call(
          '/api/notifications',
          {},
          { caller: 'prj_dashboard', target: { projectId: 'prj_x', slug: 'gone' } },
        ),
      'unavailable',
    ],
    [
      'a forged grant',
      (i) =>
        i.call('/api/notifications', {
          headers: {
            [VoidHeader.PersonAuth.name]: encodePersonGrant(
              {
                v: 1,
                project: 'prj_dashboard',
                email: 'mallory@company.com',
                sub: null,
                name: null,
                iat: Math.floor(Date.now() / 1000),
                exp: Math.floor(Date.now() / 1000) + 60,
              },
              new Uint8Array(32),
            ),
          },
        }),
      'refused',
    ],
    [
      'another project’s grant',
      async (i) => {
        const grant = await i.grant();
        return i.call(
          '/api/notifications',
          { headers: { [VoidHeader.PersonAuth.name]: grant } },
          { caller: 'prj_other', target: { projectId: 'prj_inbox', slug: 'inbox' } },
        );
      },
      'refused',
    ],
    [
      'depth past the limit',
      (i) => i.call('/api/notifications', { headers: { [VoidHeader.CallerDepth.name]: '4' } }),
      'refused',
    ],
    [
      'a WebSocket upgrade',
      (i) => i.call('/api/notifications', { headers: { Upgrade: 'websocket' } }),
      'refused',
    ],
  ];

  it.each(refusals)('refuses %s before the callee runs', async (_, send, code) => {
    const installation = createInstallation();
    installation.kv.prj_other = '';
    const response = await send(installation);
    expect(response.headers.get(VoidHeader.AppError.name)).toBe(code);
    expect(installation.received['worker-inbox']).toBeUndefined();
  });

  it('delivers to the dynamic route beside a static one that the router runs instead', async () => {
    const installation = createInstallation();
    for (const [path, init] of [
      ['/api/items/7', {}],
      ['/files/a/b', {}],
      // secret.ts answers GET only, so the router runs [id].ts for a POST.
      ['/api/items/secret', { method: 'POST', body: 'x' }],
    ] as const) {
      const response = await installation.call(path, init);
      expect(response.status, path).toBe(200);
    }
    expect(installation.received['worker-inbox']).toHaveLength(3);
  });

  it('refuses an expired grant', async () => {
    const installation = createInstallation();
    const grant = await installation.grant();
    vi.useFakeTimers({ now: Date.now() + 61_000, toFake: ['Date'] });
    try {
      const response = await installation.call('/api/notifications', {
        headers: { [VoidHeader.PersonAuth.name]: grant },
      });
      expect(response.headers.get(VoidHeader.AppError.name)).toBe('refused');
    } finally {
      vi.useRealTimers();
    }
  });

  it('delivers depth 4 and counts from the caller’s own depth', async () => {
    const installation = createInstallation();
    await installation.call('/api/notifications', {
      headers: { [VoidHeader.CallerDepth.name]: '3' },
    });
    expect(installation.received['worker-inbox'][0].headers.get(VoidHeader.CallerDepth.name)).toBe(
      '4',
    );
  });

  it('answers unavailable in maintenance', async () => {
    const installation = createInstallation();
    const entrypoint = new AppCallDispatcher(
      {
        waitUntil() {},
        props: { caller: 'prj_dashboard', target: { projectId: 'prj_inbox', slug: 'inbox' } },
      } as never,
      { ...installation.env, PLATFORM_TRAFFIC_STATE: 'staging' },
    );
    const response = await entrypoint.fetch(
      new Request('https://inbox.app-call.invalid/api/notifications'),
    );
    expect(response.headers.get(VoidHeader.AppError.name)).toBe('unavailable');
  });
});
